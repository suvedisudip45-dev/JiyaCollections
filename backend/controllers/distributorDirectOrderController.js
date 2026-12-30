import { prisma } from "../config/db.js";
import { recordSystemAudit } from "../services/auditService.js";
import { ensureInventoryLocation, normalizeSkuOption } from "../services/inventoryLedgerService.js";
import { accrueCollaborationSalesForOrder } from "../services/collaborationSalesService.js";
import {
  postDeliveredOrderAccounting,
} from "../services/accountingPostingEngine.js";
import { consumeDistributorOrderInventory } from "../services/distributorOrderInventoryService.js";
import {
  accrueDistributorCounterSaleEarning,
  accrueDistributorDeliveryEarning,
  accrueDistributorStockTransferEarning,
} from "../services/distributorServiceEarningService.js";
import {
  assertLoyaltyRewardStillAvailable,
  calculateUserLoyalty,
} from "./loyaltyController.js";
import {
  preparePurchaseRewardOutcomesForCheckout,
  resolvePurchaseRewardOutcomesForOrder,
} from "../services/purchaseRewardService.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { createOrderIdentity } from "../utils/orderReference.js";
import { directOrderReceiptRequiredError } from "../utils/directOrderReceiptPolicy.js";
import { createCustomerOrderNotification } from "../services/portalNotificationService.js";
import { invalidateCustomerStatusCaches } from "../services/storefrontRedisCache.js";
import { logger } from "../utils/logger.js";
import {
  addDecimals,

  quantizeCurrencyAmount,
  serializeAccountingDecimal,
  subtractDecimals,
} from "../services/accountingDecimal.js";
import {
  calculatePricedLine,
  createOrderPricingSnapshotV3,
  decimalFromStoredFloat,
  exactPricingApiFields,
  hasNoOverDiscount,
  requirePricingDecimal,
  toLegacyFloatMirror,
  withOrderPricingSnapshot,
} from "../services/checkoutPricingService.js";
import { resolveDistributorDirectSalePrice } from "../services/distributorDirectOrderPricingService.js";
import {
  getDistributorHubSaleDailySummary,
  getKathmanduDateKey,
  HUB_SALE_TENDER_EVENT_TYPE,
  normalizeDistributorDirectTender,
  recordDistributorHubSaleTender,
} from "../services/distributorHubSaleTenderService.js";
import { prepareDistributorDirectSalePaperBillChoice } from "../services/paperBillService.js";

const distributorSalesInvoiceSelect = {
  id: true,
  documentNumber: true,
  invoiceNumber: true,
  documentType: true,
  issueChannel: true,
  status: true,
  taxStatus: true,
  billMedium: true,
  vatRate: true,
  taxableAmount: true,
  vatAmount: true,
  totalAmount: true,
  issueDate: true,
  providerStatus: true,
  externalProvider: true,
  externalReference: true,
  adjustments: {
    orderBy: { occurredAt: "desc" },
    select: {
      id: true,
      adjustmentType: true,
      status: true,
      amount: true,
      vatAmount: true,
      internalReference: true,
      externalDocumentNumber: true,
      occurredAt: true,
    },
  },
};

const parseJSON = (value, fallback = {}) => {
  if (!value) return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const errorResponse = (req, res, error, action, phase = null, context = {}) => {
  const exception = error instanceof Error ? error : new Error(String(error));
  let validationDetail = "";
  if (exception.name === "PrismaClientValidationError") {
    const diagnosticPattern =
      /(?:Unknown (?:argument|arg|field)\b|Invalid value\b|Argument\s+`?[^`\r\n]+?`?\s*(?:is|must|cannot|should|:)|Expected\b[^\r\n]*\bprovided\b|Provided\b[^\r\n]*\bexpected\b)[^\r\n]*/i;
    validationDetail = exception.message
      .split(/\r?\n/)
      .map((line) => line.match(diagnosticPattern)?.[0])
      .filter(Boolean)
      .slice(-5)
      .join("\n")
      .slice(0, 800);
    if (!validationDetail) {
      const finalInputObjectEnd = exception.message.lastIndexOf("\n}");
      if (finalInputObjectEnd >= 0) {
        validationDetail = exception.message
          .slice(finalInputObjectEnd + 2)
          .trim()
          .slice(0, 800);
      }
    }
  }
  const exceptionMessage = validationDetail
    ? validationDetail
    : exception.name === "PrismaClientValidationError"
      ? "Prisma rejected the query input; validation detail omitted to avoid logging echoed order data."
      : exception.message.slice(0, 500);
  const exceptionStack = typeof exception.stack === "string"
    ? exception.stack.split("\n").filter((line) => /^\s+at\s/.test(line)).slice(0, 8).join("\n").slice(0, 2000)
    : null;
  const allowedOrderTypes = new Set(["HUB_VISIT", "PHONE_ORDER"]);
  const allowedBillMedia = new Set(["PHYSICAL", "ELECTRONIC", "NONE"]);
  const requestedOrderType = String(context.directOrderType || req.body?.directOrderType || "").trim().toUpperCase();
  const requestedBillMedium = String(req.body?.billMedium || "").trim().toUpperCase();
  const requestedStatus = String(req.body?.status || "").trim().toLowerCase();
  const statusByInput = new Map([
    ["order placed", "Order Placed"],
    ["dispatched", "Dispatched"],
    ["on the way", "On the Way"],
    ["delivered", "Delivered"],
    ["cancelled", "Cancelled"],
  ]);
  const requestedOrderId = String(context.orderId || req.body?.orderId || "").trim();
  const rawAccountingDiagnostic = error?.accountingDiagnostic;
  const accountingDiagnostic = rawAccountingDiagnostic && typeof rawAccountingDiagnostic === "object"
    ? {
      operation: typeof rawAccountingDiagnostic.operation === "string"
        ? rawAccountingDiagnostic.operation.slice(0, 100)
        : null,
      model: typeof rawAccountingDiagnostic.model === "string"
        ? rawAccountingDiagnostic.model.slice(0, 80)
        : null,
      createFields: Array.isArray(rawAccountingDiagnostic.createFields)
        ? rawAccountingDiagnostic.createFields
          .filter((field) => typeof field === "string")
          .slice(0, 40)
        : [],
      unknownCreateFields: Array.isArray(rawAccountingDiagnostic.unknownCreateFields)
        ? rawAccountingDiagnostic.unknownCreateFields
          .filter((field) => typeof field === "string")
          .slice(0, 20)
        : [],
      generatedModelFields: Array.isArray(rawAccountingDiagnostic.generatedModelFields)
        ? rawAccountingDiagnostic.generatedModelFields
          .filter((field) => typeof field === "string")
          .slice(0, 60)
        : [],
      relationConnects: rawAccountingDiagnostic.relationConnects &&
        typeof rawAccountingDiagnostic.relationConnects === "object"
        ? {
          order: rawAccountingDiagnostic.relationConnects.order === true,
          fulfillmentAttempt: rawAccountingDiagnostic.relationConnects.fulfillmentAttempt === true,
        }
        : null,
      idempotencyKeyKind: ["ORDER", "FULFILLMENT_ATTEMPT"].includes(
        rawAccountingDiagnostic.idempotencyKeyKind,
      )
        ? rawAccountingDiagnostic.idempotencyKeyKind
        : null,
      documentType: typeof rawAccountingDiagnostic.documentType === "string"
        ? rawAccountingDiagnostic.documentType.slice(0, 60)
        : null,
      billMedium: allowedBillMedia.has(String(rawAccountingDiagnostic.billMedium || "").toUpperCase())
        ? String(rawAccountingDiagnostic.billMedium).toUpperCase()
        : null,
      clientVersion: typeof rawAccountingDiagnostic.clientVersion === "string"
        ? rawAccountingDiagnostic.clientVersion.slice(0, 40)
        : null,
    }
    : null;
  logger.error(`${action} failed`, {
    correlationId: req.correlationId || null,
    distributorId: req.distributorId || null,
    accountId: req.auth?.accountId || null,
    orderId: requestedOrderId ? requestedOrderId.slice(0, 191) : null,
    directOrderType: allowedOrderTypes.has(requestedOrderType) ? requestedOrderType : null,
    requestedStatus: statusByInput.get(requestedStatus) || null,
    billMedium: allowedBillMedia.has(requestedBillMedium) ? requestedBillMedium : null,
    prismaCode: error?.code || null,
    prismaModel: error?.meta?.modelName || null,
    databaseConstraint: error?.meta?.field_name || null,
    databaseTarget: error?.meta?.target || null,
    phase,
    exceptionClass: exception.name,
    exceptionMessage,
    exceptionStack,
    accountingDiagnostic,
  });
  const statusCode = error?.statusCode || exception.statusCode;
  return res.status(statusCode || 500).json({
    success: false,
    message: statusCode ? exception.message : "The distributor direct order could not be completed.",
    ...(error?.code ? { code: error.code } : {}),
  });
};

const normalizeOrderLines = (items) => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    throw Object.assign(new Error("Please select between 1 and 100 items."), { statusCode: 400 });
  }
  const lines = items.map((item) => {
    const productId = String(item?.productId || item?._id || "").trim();
    const size = normalizeSkuOption(item?.size);
    const color = normalizeSkuOption(item?.color);
    const quantity = Number(item?.quantity);
    const inventoryUnitIds = item?.inventoryUnitIds === undefined ? [] : item.inventoryUnitIds;
    const inventoryUnitCodes = item?.inventoryUnitCodes === undefined ? [] : item.inventoryUnitCodes;
    const applyProductDiscount = item?.applyProductDiscount ?? false;
    if (!productId || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647) {
      throw Object.assign(new Error("Each order line needs a valid product and positive whole-number quantity."), { statusCode: 400 });
    }
    if (typeof applyProductDiscount !== "boolean") {
      throw Object.assign(new Error("Product discount selection must be true or false."), {
        statusCode: 400,
        code: "INVALID_PRODUCT_DISCOUNT_SELECTION",
      });
    }
    if (
      !Array.isArray(inventoryUnitIds) ||
      inventoryUnitIds.length > quantity ||
      inventoryUnitIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 191) ||
      new Set(inventoryUnitIds).size !== inventoryUnitIds.length
    ) {
      throw Object.assign(new Error("Serialized inventory unit IDs must be unique text values and cannot exceed the line quantity."), {
        statusCode: 400,
        code: "INVALID_SERIALIZED_UNIT_IDS",
      });
    }
    if (
      !Array.isArray(inventoryUnitCodes) ||
      inventoryUnitCodes.length > quantity ||
      inventoryUnitCodes.some((code) => typeof code !== "string" || !code.trim() || code.length > 191) ||
      new Set(inventoryUnitCodes.map((code) => code.trim().toUpperCase())).size !== inventoryUnitCodes.length ||
      (inventoryUnitIds.length > 0 && inventoryUnitCodes.length !== inventoryUnitIds.length)
    ) {
      throw Object.assign(new Error("Scanned unit codes must match the serialized unit IDs in the order line."), {
        statusCode: 400,
        code: "INVALID_SERIALIZED_UNIT_CODES",
      });
    }
    return {
      productId,
      size: size.label,
      sizeKey: size.key,
      color: color.label,
      colorKey: color.key,
      quantity,
      applyProductDiscount,
      inventoryUnitIds: inventoryUnitIds.map((id) => id.trim()),
      inventoryUnitCodes: inventoryUnitCodes.map((code) => code.trim()),
    };
  });
  const allUnitIds = lines.flatMap((line) => line.inventoryUnitIds);
  if (new Set(allUnitIds).size !== allUnitIds.length) {
    throw Object.assign(new Error("A serialized product unit cannot appear more than once in an order."), {
      statusCode: 400,
      code: "DUPLICATE_SERIALIZED_UNIT",
    });
  }
  return lines;
};

export const getDistributorDirectSaleDailySummary = async (req, res) => {
  try {
    const date = String(req.query.date || getKathmanduDateKey()).trim();
    const summary = await getDistributorHubSaleDailySummary({
      client: prisma,
      distributorId: req.distributorId,
      date,
    });
    return res.json({
      success: true,
      ...summary,
    });
  } catch (error) {
    return errorResponse(req, res, error, "getDistributorDirectSaleDailySummary");
  }
};

export const getDistributorDirectOrders = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const where = { distributorId: req.distributorId, orderType: "DIRECT_DISTRIBUTOR" };
    const [orders, total] = await prisma.$transaction([
      prisma.order.findMany({
        where,
        orderBy: { date: "desc" },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          salesInvoices: {
            orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
            take: 1,
            select: distributorSalesInvoiceSelect,
          },
          distributorCashEvents: {
            where: { eventType: HUB_SALE_TENDER_EVENT_TYPE },
            orderBy: { occurredAt: "desc" },
            take: 1,
            select: {
              id: true,
              amount: true,
              status: true,
              paymentMethod: true,
              externalReference: true,
              occurredAt: true,
            },
          },
        },
      }),
      prisma.order.count({ where }),
    ]);
    const formatted = orders.map((order) => {
      const { distributorCashEvents, ...orderFields } = order;
      return {
        ...orderFields,
        customerTender: distributorCashEvents?.[0] || null,
        items: parseJSON(order.items, []),
        address: parseJSON(order.address, {}),
        rewardApplied: parseJSON(order.rewardApplied, null),
        date: Number(order.date),
        ...exactPricingApiFields(order),
      };
    });
    return res.json(paginatedResponse("orders", formatted, pagination, total));
  } catch (error) {
    return errorResponse(req, res, error, "getDistributorDirectOrders");
  }
};

export const createDistributorDirectOrder = async (req, res) => {
  let phase = "validate_request";
  let diagnosticOrderId = null;
  let diagnosticDirectOrderType = null;
  try {
    const distributorId = req.distributorId;
    const {
      items,
      directOrderType = "HUB_VISIT",
      customerName,
      customerPhone,
      customerEmail,
      street,
      city,
      paymentMethod = "CASH",
      tenderReference,
      isPaid = false,
      discountAmount = "0",
      notes = "",
      billingMode = "RETAIL",
      applyLoyaltyDiscount = false,
      billMedium,
      paperBillRequested,
      paperBillNumber,
    } = req.body || {};
    if (String(billingMode).toUpperCase() !== "RETAIL") {
      return res.status(400).json({
        success: false,
        message: "Only retail billing is supported for direct hub orders.",
        code: "INVALID_BILLING_MODE",
      });
    }
    const receiptDeclarationError = directOrderReceiptRequiredError(isPaid);
    if (receiptDeclarationError) {
      return res.status(receiptDeclarationError.statusCode).json({
        success: false,
        message: receiptDeclarationError.message,
        code: receiptDeclarationError.code,
      });
    }
    if (!["HUB_VISIT", "PHONE_ORDER"].includes(directOrderType)) {
      return res.status(400).json({ success: false, message: "directOrderType must be HUB_VISIT or PHONE_ORDER." });
    }
    diagnosticDirectOrderType = directOrderType;
    const isWalkIn = directOrderType === "HUB_VISIT";
    const normalizedBillMedium = String(billMedium || "").trim().toUpperCase();
    if (billMedium && !["PHYSICAL", "ELECTRONIC", "NONE"].includes(normalizedBillMedium)) {
      return res.status(400).json({
        success: false,
        message: "Bill medium must be PHYSICAL, ELECTRONIC, or NONE.",
        code: "INVALID_BILL_MEDIUM",
      });
    }
    if (
      isWalkIn &&
      !["PHYSICAL", "ELECTRONIC", "NONE"].includes(normalizedBillMedium) &&
      typeof paperBillRequested !== "boolean"
    ) {
      return res.status(400).json({
        success: false,
        message: "Choose a physical bill, electronic e-bill, or no statutory bill.",
        code: "BILL_MEDIUM_REQUIRED",
      });
    }
    const tender = normalizeDistributorDirectTender({ directOrderType, paymentMethod, tenderReference });
    const normalizedPaymentMethod = tender.paymentMethod;
    if (!String(customerName || "").trim() || !String(customerPhone || "").trim()) {
      return res.status(400).json({ success: false, message: "Customer name and phone are required." });
    }
    if (typeof discountAmount !== "string") {
      return res.status(400).json({ success: false, message: "Discount must be provided as a decimal string.", code: "INVALID_DECIMAL_INPUT" });
    }
    const lines = normalizeOrderLines(items);
    if (!isWalkIn && lines.some((line) => line.applyProductDiscount)) {
      return res.status(400).json({
        success: false,
        message: "Product discounts can only be selected for in-person hub sales.",
        code: "PRODUCT_DISCOUNT_HUB_VISIT_ONLY",
      });
    }
    const productIds = [...new Set(lines.map((line) => line.productId))];
    phase = "load_products";
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, published: true, collaborationLink: null },
      select: {
        id: true,
        name: true,
        image: true,
        category: true,
        subCategory: true,
        price: true,
        discount: true,
        costPrice: true,
        returnExchangeWindowDays: true,
      },
    });
    if (products.length !== productIds.length) {
      return res.status(404).json({ success: false, message: "One or more products are unavailable for sale." });
    }

    const productsById = new Map(products.map((product) => [product.id, product]));
    const skuCriteria = lines.map(({ productId, sizeKey, colorKey }) => ({ productId, sizeKey, colorKey }));
    phase = "load_inventory_skus";
    const skus = await prisma.inventorySku.findMany({
      where: { isActive: true, OR: skuCriteria },
      select: { id: true, productId: true, size: true, color: true, sizeKey: true, colorKey: true },
    });
    const skusByVariant = new Map(skus.map((sku) => [
      JSON.stringify([sku.productId, sku.sizeKey, sku.colorKey]),
      sku,
    ]));
    const resolvedLines = lines.map((line) => {
      const sku = skusByVariant.get(JSON.stringify([line.productId, line.sizeKey, line.colorKey]));
      if (!sku) {
        throw Object.assign(
          new Error(`Inventory SKU not found for ${productsById.get(line.productId).name} (${line.size} / ${line.color}).`),
          { statusCode: 409, code: "SKU_NOT_FOUND" },
        );
      }
      return { ...line, sku, product: productsById.get(line.productId) };
    });

    let subtotal = decimalFromStoredFloat("0");
    const frozenItems = resolvedLines.map(({
      product,
      sku,
      quantity,
      inventoryUnitIds,
      inventoryUnitCodes,
      applyProductDiscount,
    }) => {
      let images = [];
      if (Array.isArray(product.image)) images = product.image;
      else if (typeof product.image === "string") {
        try {
          images = JSON.parse(product.image);
        } catch {
          images = [product.image];
        }
      }
      const pricing = resolveDistributorDirectSalePrice({
        price: product.price,
        productDiscount: product.discount,
        applyProductDiscount,
      });
      const line = calculatePricedLine({
        unitPrice: pricing.effectiveUnitPrice,
        quantity: String(quantity),
      });
      subtotal = addDecimals(subtotal, line.lineTotal);
      const unitPrice = toLegacyFloatMirror(line.unitPrice, "Legacy direct-order unit price");
      const catalogUnitPrice = toLegacyFloatMirror(pricing.catalogUnitPrice, "Legacy direct-order catalog unit price");
      return {
        _id: product.id,
        productId: product.id,
        inventorySkuId: sku.id,
        name: product.name,
        image: images,
        category: product.category || "",
        subCategory: product.subCategory || "",
        returnExchangeWindowDays: Number(product.returnExchangeWindowDays ?? 7),
        size: sku.size,
        color: sku.color,
        quantity,
        ...(inventoryUnitIds.length ? { inventoryUnitIds } : {}),
        ...(inventoryUnitCodes.length ? { inventoryUnitCodes } : {}),
        price: unitPrice,
        purchasedUnitPrice: unitPrice,
        originalUnitPrice: catalogUnitPrice,
        discountPercentage: Number(pricing.appliedDiscountPercentage),
        globalProductDiscountPercentage: Number(pricing.productDiscountPercentage),
        discountSource: pricing.discountSource,
        costPrice: toLegacyFloatMirror(decimalFromStoredFloat(product.costPrice, "Product cost price"), "Legacy cost-price snapshot"),
        lineTotal: toLegacyFloatMirror(line.lineTotal, "Legacy direct-order line total"),
        _pricingDecimal: {
          unitPrice: serializeAccountingDecimal(line.unitPrice),
          catalogUnitPrice: pricing.catalogUnitPrice,
          catalogPriceSource: "PRODUCT_FLOAT_COMPATIBILITY",
          quantity: serializeAccountingDecimal(line.quantity),
          lineTotal: serializeAccountingDecimal(line.lineTotal),
          discountPercentage: pricing.appliedDiscountPercentage,
          discountSource: pricing.discountSource,
          discountSourceId: product.id,
        },
      };
    });
    const requestedDiscount = requirePricingDecimal(discountAmount, "Direct-order discount");
    hasNoOverDiscount(requestedDiscount, subtotal, "Direct-order discount");
    if (requestedDiscount.greaterThan(0)) {
      return res.status(403).json({
        success: false,
        message: "Manual distributor discounts are disabled. Only Admin-configured product discounts and eligible customer rewards may be selected.",
        code: "DISTRIBUTOR_DISCOUNT_NOT_ALLOWED",
      });
    }

    let linkedUser = null;
    let linkedCustomerTierName = "";
    let loyaltyRewardApplied = null;
    let loyaltyDiscount = decimalFromStoredFloat("0");
    phase = "load_customer";
    linkedUser = await prisma.user.findFirst({ where: { phone: String(customerPhone).trim() } });
    if (linkedUser) {
      const loyaltyStatus = await calculateUserLoyalty(linkedUser.id);
      linkedCustomerTierName = loyaltyStatus?.currentLevel?.name || "";
      if (loyaltyStatus) {
        const reward = loyaltyStatus.activeReward;
        if (reward?.isEligible && applyLoyaltyDiscount) {
          loyaltyDiscount = decimalFromStoredFloat(reward.discountAmount || 0, "Loyalty discount");
          loyaltyRewardApplied = {
            applied: true,
            adminCreated: false,
            source: `Distributor Direct (${directOrderType})`,
            levelNumber: loyaltyStatus.currentLevel.levelNumber,
            levelName: loyaltyStatus.currentLevel.name,
            levelIcon: loyaltyStatus.currentLevel.badgeIcon,
            discountAmount: Number(loyaltyDiscount.toString()),
            freeShipping: reward.freeShipping || false,
            giftAmount: reward.giftAmount || 0,
            giftDescription: reward.giftDescription || "",
            letterIncluded: reward.letterIncluded || false,
            customPerk: reward.customPerk || "",
            perkTags: reward.perkTags || [],
            userId: linkedUser.id,
            usageBadge: reward.usageBadge,
          };
        } else {
          loyaltyRewardApplied = {
            applied: false,
            levelName: loyaltyStatus.currentLevel.name,
            levelIcon: loyaltyStatus.currentLevel.badgeIcon,
            userId: linkedUser.id,
            isEligible: reward?.isEligible || false,
          };
        }
      }
    }

    const totalDiscount = addDecimals(requestedDiscount, loyaltyDiscount);
    hasNoOverDiscount(totalDiscount, subtotal, "Combined direct-order discount");
    const netBeforeRounding = subtractDecimals(subtotal, totalDiscount);
    const amount = quantizeCurrencyAmount(netBeforeRounding, "NPR");
    if (!amount.greaterThan(0)) {
      return res.status(400).json({
        success: false,
        message: "The direct-sale total must remain greater than zero after discounts.",
        code: "DIRECT_ORDER_TOTAL_MUST_BE_POSITIVE",
      });
    }
    const acceptedAt = new Date();
    const pricingSnapshot = createOrderPricingSnapshotV3({
      lines: frozenItems.map((item) => ({
        productId: item.productId,
        size: item.size,
        color: item.color,
        unitPrice: item._pricingDecimal.unitPrice,
        quantity: item._pricingDecimal.quantity,
        lineTotal: item._pricingDecimal.lineTotal,
        catalogUnitPrice: item._pricingDecimal.catalogUnitPrice,
        catalogPriceSource: item._pricingDecimal.catalogPriceSource,
        discountPercentage: item._pricingDecimal.discountPercentage,
        discountSource: item._pricingDecimal.discountSource,
        discountSourceId: item._pricingDecimal.discountSourceId,
      })),
      subtotal: subtotal.toString(),
      discountTotal: totalDiscount.toString(),
      preCommercialRoundingTotal: netBeforeRounding.toString(),
      finalPayableTotal: amount.toString(),
      source: "DISTRIBUTOR_DIRECT",
      orderDiscountComponents: [
        ...(requestedDiscount.greaterThan(0) ? [{
          source: "DISTRIBUTOR_MANUAL",
          amount: requestedDiscount.toString(),
        }] : []),
        ...(loyaltyDiscount.greaterThan(0) ? [{
          source: "LOYALTY",
          amount: loyaltyDiscount.toString(),
        }] : []),
      ],
      calculatedAt: acceptedAt,
    });
    phase = "load_distributor";
    const distributor = await prisma.distributor.findFirst({
      where: { id: distributorId, status: "ACTIVE", isActive: true },
      select: { id: true, name: true, city: true, hubSaleReturnWindowDays: true },
    });
    if (!distributor) {
      return res.status(403).json({ success: false, message: "An active distributor profile is required." });
    }

    const order = await prisma.$transaction(async (tx) => {
      if (loyaltyRewardApplied?.applied && linkedUser?.id) {
        const currentReward = await assertLoyaltyRewardStillAvailable({
          client: tx,
          userId: linkedUser.id,
          rewardApplied: loyaltyRewardApplied,
        });
        loyaltyRewardApplied.usageBadge = currentReward.usageBadge;
      }
      phase = "ensure_inventory_location";
      await ensureInventoryLocation(tx, {
        kind: "DISTRIBUTOR",
        distributorId,
        name: `Distributor ${distributor.name}`,
      });
      let paperBillChoice = null;
      if (isWalkIn) {
        phase = "prepare_paper_bill";
        paperBillChoice = await prepareDistributorDirectSalePaperBillChoice({
          client: tx,
          distributorId,
          billMedium: normalizedBillMedium,
          requested: paperBillRequested,
          billNumber: paperBillNumber,
          issuedBy: req.auth?.accountId,
          taxPoint: acceptedAt,
        });
      }
      phase = "create_order";
      const created = await tx.order.create({
        data: {
          ...createOrderIdentity(),
          userId: linkedUser?.id || (isWalkIn ? "GUEST_WALK_IN" : "GUEST_PHONE_ORDER"),
          items: frozenItems,
            amount: toLegacyFloatMirror(amount, "Legacy order amount mirror"),
            locationPricingSnapshot: withOrderPricingSnapshot(null, pricingSnapshot),
          address: {
            firstName: String(customerName).trim().split(/\s+/)[0],
            lastName: String(customerName).trim().split(/\s+/).slice(1).join(" "),
            phone: String(customerPhone).trim(),
            email: String(customerEmail || "").trim(),
            street: String(street || "").trim(),
            city: String(city || distributor.city || "").trim(),
            province: "",
            district: "",
          },
          status: isWalkIn ? "Delivered" : "Order Placed",
          paymentMethod: normalizedPaymentMethod,
          payment: false,
          date: BigInt(acceptedAt.getTime()),
          fulfillmentStatus: isWalkIn ? "delivered" : "accepted",
          orderType: "DIRECT_DISTRIBUTOR",
          directOrderType,
          hubSaleReturnWindowDaysSnapshot: isWalkIn ? distributor.hubSaleReturnWindowDays : null,
          distributorId,
          loyaltyDiscount: toLegacyFloatMirror(loyaltyDiscount, "Legacy loyalty discount mirror"),
          rewardApplied: loyaltyRewardApplied,
          directNotes: String(notes || "").trim() || (
            isWalkIn
              ? "In-person distributor hub counter sale."
              : "Direct phone order for distributor hub fulfillment."
          ),
        },
      });
      diagnosticOrderId = created.id;

      phase = "create_assignment";
      const assignment = await tx.orderAssignment.create({
        data: {
          orderId: created.id,
          distributorId,
          status: isWalkIn ? "DELIVERED" : "ACCEPTED",
          acceptedAt,
          packedAt: isWalkIn ? acceptedAt : null,
          readyAt: isWalkIn ? acceptedAt : null,
          pickedUpAt: isWalkIn ? acceptedAt : null,
          deliveredAt: isWalkIn ? acceptedAt : null,
          notes: isWalkIn
            ? "Distributor hub walk-in sale completed at counter."
            : "Distributor direct phone order; fulfill directly to the customer.",
          ...(paperBillChoice || {}),
        },
      });
      phase = "consume_inventory";
      const inventoryConsumption = await consumeDistributorOrderInventory({
        tx,
        orderId: created.id,
        distributorId,
        assignmentId: assignment.id,
        items: frozenItems,
        directSale: true,
        actorId: req.auth.accountId,
      });
      const accountingItems = inventoryConsumption.accountingItems;
      const finalized = { ...created, items: accountingItems, assignmentId: assignment.id };
      phase = "update_order";
      await tx.order.update({
        where: { id: created.id },
        data: { assignmentId: assignment.id, items: accountingItems },
      });
      let customerTender = null;
      if (isWalkIn) {
        phase = "record_tender";
        customerTender = await recordDistributorHubSaleTender({
          client: tx,
          distributorId,
          orderId: created.id,
          amount,
          paymentMethod: normalizedPaymentMethod,
          externalReference: tender.externalReference,
          recordedByAccountId: req.auth.accountId,
          occurredAt: acceptedAt,
        });
      }
      if (isWalkIn) {
        phase = "post_accounting";
        await postDeliveredOrderAccounting({ order: finalized }, { client: tx });
        phase = "accrue_collaboration_sales";
        await accrueCollaborationSalesForOrder({ orderId: created.id, deliveredAt: acceptedAt, client: tx });
        phase = "accrue_counter_sale_earning";
        await accrueDistributorCounterSaleEarning({
          distributorId,
          distributorName: distributor.name,
          assignmentId: assignment.id,
          orderId: created.id,
          saleBaseAmount: subtotal.toString(),
          inventoryItems: accountingItems,
          effectiveAt: acceptedAt,
          client: tx,
        });
        phase = "accrue_stock_transfer_earning";
        await accrueDistributorStockTransferEarning({
          distributorId,
          distributorName: distributor.name,
          assignmentId: assignment.id,
          orderId: created.id,
          items: frozenItems,
          effectiveAt: acceptedAt,
          client: tx,
        });
        if (req.auth?.role === "ADMIN") {
          phase = "record_admin_audit";
          await recordSystemAudit({
            actorId: req.auth.accountId,
            actorRole: "ADMIN",
            portalSource: "ADMIN",
            ipAddress: req.ip || null,
            userAgent: req.get("user-agent") || null,
            correlationId: req.requestId || req.correlationId || null,
          }, {
            action: "ADMIN_DISTRIBUTOR_HUB_SALE_CREATED",
            entityType: "Order",
            entityId: created.id,
            afterState: {
              distributorId,
              orderReference: created.orderReference,
              amount: amount.toString(),
              itemCount: accountingItems.length,
            },
          }, { client: tx });
        }
      }
      if (linkedUser?.id) {
        await preparePurchaseRewardOutcomesForCheckout({
          client: tx,
          orders: [finalized],
          customerTierName: linkedCustomerTierName,
        });
        await resolvePurchaseRewardOutcomesForOrder(tx, created.id);
      }
      if (!isWalkIn && linkedUser?.id) {
        phase = "create_customer_notification";
        await createCustomerOrderNotification(tx, {
          customerProfileId: linkedUser.id,
          category: "ORDER_PLACED",
          title: "Order placed",
          message: `Your order ${created.orderReference || created.id} was placed by the distributor.`,
          href: "/orders",
          entityType: "Order",
          entityId: created.id,
          dedupeKey: `DISTRIBUTOR_DIRECT_ORDER_PLACED:${created.id}`,
        });
      }
      phase = "load_sales_invoice";
      const salesInvoices = await tx.salesInvoice.findMany({
        where: { orderId: created.id },
        orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
        take: 1,
        select: distributorSalesInvoiceSelect,
      });
      return { ...finalized, customerTender, salesInvoices };
    }, { isolationLevel: "Serializable" });
    if (loyaltyRewardApplied?.applied) await invalidateCustomerStatusCaches();

    return res.status(201).json({
      success: true,
      message: isWalkIn
        ? "Distributor hub walk-in sale completed and inventory updated."
        : "Distributor direct phone order created.",
      order: {
        ...order,
        date: Number(order.date),
        address: parseJSON(order.address),
        items: order.items,
        ...exactPricingApiFields(order),
      },
      loyaltyApplied: loyaltyRewardApplied,
      loyaltyDiscountAmt: Number(loyaltyDiscount.toString()),
    });
  } catch (error) {
    return errorResponse(req, res, error, "createDistributorDirectOrder", phase, {
      orderId: diagnosticOrderId,
      directOrderType: diagnosticDirectOrderType,
    });
  }
};

export const createAdminDistributorHubSale = async (req, res) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can create a distributor store sale.",
    });
  }
  req.distributorId = String(req.params.id || "").trim();
  req.body = {
    ...req.body,
    directOrderType: "HUB_VISIT",
    isPaid: false,
  };
  return createDistributorDirectOrder(req, res);
};

export const updateDistributorDirectOrderStatus = async (req, res) => {
  let phase = "validate_request";
  let diagnosticDirectOrderType = null;
  try {
    const { orderId, status, payment, billMedium, paperBillNumber } = req.body || {};
    const receiptDeclarationError = directOrderReceiptRequiredError(payment);
    if (receiptDeclarationError) {
      return res.status(receiptDeclarationError.statusCode).json({
        success: false,
        message: receiptDeclarationError.message,
        code: receiptDeclarationError.code,
      });
    }
    const nextStatus = String(status || "").trim();
    const allowedStatuses = new Map([
      ["order placed", "Order Placed"],
      ["dispatched", "Dispatched"],
      ["on the way", "On the Way"],
      ["delivered", "Delivered"],
      ["cancelled", "Cancelled"],
    ]);
    const normalizedStatus = nextStatus ? allowedStatuses.get(nextStatus.toLowerCase()) : null;
    if (status && !normalizedStatus) {
      return res.status(400).json({ success: false, message: "Select a valid direct order status." });
    }
    const updated = await prisma.$transaction(async (tx) => {
      phase = "load_order";
      const order = await tx.order.findFirst({
        where: { id: orderId, distributorId: req.distributorId, orderType: "DIRECT_DISTRIBUTOR" },
      });
      if (!order) throw Object.assign(new Error("Order not found or unauthorized."), { statusCode: 404 });
      diagnosticDirectOrderType = order.directOrderType;
      const deliveredAt = normalizedStatus === "Delivered" && order.status !== "Delivered"
        ? new Date()
        : null;
      if (normalizedStatus === "Delivered" && order.status !== "Delivered") {
        phase = "load_assignment";
        const assignment = await tx.orderAssignment.findFirst({
          where: { orderId: order.id, distributorId: req.distributorId },
        });
        if (!assignment) {
          throw Object.assign(new Error("The direct order has no distributor assignment."), {
            statusCode: 409,
            code: "DIRECT_ORDER_ASSIGNMENT_REQUIRED",
          });
        }
        const billChoiceNotRecorded =
          String(assignment.paperBillStatus || "NOT_SELECTED").toUpperCase() === "NOT_SELECTED";
        if (billChoiceNotRecorded) {
          phase = "persist_bill_choice";
          const paperBillChoice = await prepareDistributorDirectSalePaperBillChoice({
            client: tx,
            distributorId: req.distributorId,
            billMedium,
            billNumber: paperBillNumber,
            issuedBy: req.auth?.accountId,
          });
          await tx.orderAssignment.update({
            where: { id: assignment.id },
            data: paperBillChoice,
          });
        }
      }
      phase = "update_order";
      const updateData = {};
      if (normalizedStatus) {
        updateData.status = normalizedStatus;
        updateData.fulfillmentStatus = normalizedStatus.toLowerCase().replaceAll(" ", "_");
      }
      const updatedOrder = await tx.order.update({ where: { id: order.id }, data: updateData });
      if (normalizedStatus && order.status !== normalizedStatus && order.userId &&
          !String(order.userId).startsWith("GUEST_")) {
        phase = "notify_customer_status";
        await createCustomerOrderNotification(tx, {
          customerProfileId: order.userId,
          category: "ORDER_STATUS",
          title: "Order delivery update",
          message: `Your order ${order.orderReference || order.id} is now ${normalizedStatus.toLowerCase()}.`,
          href: "/orders",
          entityType: "Order",
          entityId: order.id,
          dedupeKey: `DIRECT_DISTRIBUTOR_ORDER_STATUS:${order.id}:${normalizedStatus}`,
        });
      }
      phase = "update_assignment_status";
      await tx.orderAssignment.updateMany({
        where: { orderId: order.id, distributorId: req.distributorId },
        data: {
          status: updateData.fulfillmentStatus || order.fulfillmentStatus,
          ...(deliveredAt ? { deliveredAt } : {}),
        },
      });
      if (normalizedStatus === "Delivered" && order.status !== "Delivered") {
        phase = "post_delivered_accounting";
        await postDeliveredOrderAccounting({ order: updatedOrder }, { client: tx });
        phase = "accrue_collaboration_sales";
        await accrueCollaborationSalesForOrder({ orderId: order.id, deliveredAt, client: tx });
        if (order.directOrderType === "PHONE_ORDER") {
          phase = "load_delivery_earning_context";
          const [assignment, distributor] = await Promise.all([
            tx.orderAssignment.findFirst({
              where: { orderId: order.id, distributorId: req.distributorId },
            }),
            tx.distributor.findUnique({
              where: { id: req.distributorId },
              select: { name: true },
            }),
          ]);
          if (assignment && distributor) {
            phase = "accrue_delivery_earning";
            await accrueDistributorDeliveryEarning({
              distributorId: req.distributorId,
              distributorName: distributor.name,
              assignmentId: assignment.id,
              orderId: order.id,
              inventoryItems: Array.isArray(updatedOrder.items) ? updatedOrder.items : [],
              effectiveAt: deliveredAt,
              client: tx,
            });
            phase = "accrue_stock_transfer_earning";
            await accrueDistributorStockTransferEarning({
              distributorId: req.distributorId,
              distributorName: distributor.name,
              assignmentId: assignment.id,
              orderId: order.id,
              items: updatedOrder.items,
              effectiveAt: deliveredAt,
              client: tx,
            });
          }
        }
      }
      return updatedOrder;
    }, { isolationLevel: "Serializable" });
    phase = "respond";
    return res.json({
      success: true,
      message: "Direct distributor order updated.",
      order: { ...updated, ...exactPricingApiFields(updated) },
    });
  } catch (error) {
    return errorResponse(req, res, error, "updateDistributorDirectOrderStatus", phase, {
      directOrderType: diagnosticDirectOrderType,
    });
  }
};
