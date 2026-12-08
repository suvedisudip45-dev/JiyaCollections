import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { createExchangeOrder, createOrderComment, extractNcmDeliveryCharge, getNcmErrorMessage, getNcmResponseRejection, getOrder, getOrderStatus } from "./ncmClient.js";
import { syncProductStock } from "./stockSyncService.js";
import { getOriginalDeliveryDistributorId, resolveReturnExchangeRoute } from "./returnExchangeRouting.js";
import {
  getMarketingCardRewardSnapshot,
  releaseMarketingCardExchangeLock,
} from "./marketingCardRewardSuspensionService.js";
import {
  buildNcmDistributorPickupRedirectPayload,
  ensureNcmExchangeReplacementCod,
  NCM_DISTRIBUTOR_PICKUP_SELECT,
  redirectNcmReturnPickup,
} from "./ncmReturnPickupService.js";
import {
  postNcmExchangeCodReceivable,
  postOrderExchangeAccounting,
} from "./accountingPostingEngine.js";
import {
  createReturnExchangeSettlementPayable,
  postReturnExchangeSettlementAccounting,
  resolveReturnExchangeSettlementRate,
} from "./returnExchangeSettlementService.js";
import {
  createAdminPortalNotifications,
  createCustomerOrderNotification,
  createPortalNotificationForProfile,
} from "./portalNotificationService.js";
import {
  ACTIVE_EXCHANGE_CLAIM_STATES,
  lockAndGetOrderReturnExchangeClaims,
} from "./returnExchangeClaims.js";
import {
  canAutomaticallyCreateNcmExchange,
  compareNcmReplacementItems,
} from "./ncmExchangeReplacementVerification.js";

const ACTIVE_STATUSES = ACTIVE_EXCHANGE_CLAIM_STATES;
const REASONS = new Set(["SIZE_OR_FIT", "DEFECTIVE", "WRONG_ITEM", "DAMAGED_IN_TRANSIT", "STITCHING_DEFECT", "THREADING_ISSUE", "OTHER"]);
const WARRANTY_REASONS = new Set(["STITCHING_DEFECT", "THREADING_ISSUE"]);

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const resolveNcmExchangeReplacementCodAmount = async (tx, request) => {
  const difference = new Prisma.Decimal(String(request.priceDifference || 0)).toDecimalPlaces(2);
  if (request.deliveryRoute !== "NCM" || !difference.isPositive()) return 0;
  const legacyDistributorCollection = await tx.distributorCashEvent.findFirst({
    where: {
      orderExchangeRequestId: request.id,
      eventType: "EXCHANGE_UPGRADE_COLLECTION",
      status: { in: ["VERIFIED", "POSTED"] },
    },
    select: { id: true },
  });
  if (legacyDistributorCollection) return 0;
  return Number(new Prisma.Decimal(String(request.priceDifferenceCodAmount ?? difference)).toFixed(2));
};

const getNcmCustomerRecipient = (order) => {
  let address = order?.address;
  if (typeof address === "string") {
    try {
      address = JSON.parse(address);
    } catch {
      address = null;
    }
  }
  const name = String(address?.name || `${address?.firstName || ""} ${address?.lastName || ""}`).trim();
  const phone = String(address?.phone || "").trim();
  const recipientAddress = [
    address?.ncmCoveredArea,
    address?.street || address?.address,
  ].map((part) => String(part || "").trim()).filter(Boolean).join(", ");
  if (!name || !phone || !recipientAddress) {
    throw fail(
      "The original customer delivery recipient is incomplete and the NCM replacement label cannot be verified.",
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE",
      502,
    );
  }
  return { name, phone, address: recipientAddress };
};

const normalizeNcmExchangeWaybills = async ({
  returnOrderId,
  replacementOrderId,
  replacementCodAmount = 0,
  vendorReference,
  distributor,
  replacementRecipient,
  allowReturnRedirect = true,
  allowReplacementRedirect = true,
  redirect,
  fetchLabel,
  fetchOrder,
  initialReturnDetailResult,
  initialReplacementDetailResult,
}) => {
  const returnPickup = await redirectNcmReturnPickup({
    ncmOrderId: returnOrderId,
    vendorReference,
    distributor,
    codCharge: 0,
    useBusinessContact: true,
    allowRedirect: allowReturnRedirect,
    ...(redirect ? { redirect } : {}),
    ...(fetchLabel ? { fetchLabel } : {}),
  });
  let replacementCod;
  try {
    replacementCod = await ensureNcmExchangeReplacementCod({
      ncmOrderId: replacementOrderId,
      expectedCod: replacementCodAmount,
      expectedRecipient: replacementRecipient,
      allowRedirect: allowReplacementRedirect,
      ...(redirect ? { redirect } : {}),
      ...(fetchLabel ? { fetchLabel } : {}),
    });
  } catch (error) {
    error.priorWaybillStates = [{ waybillRole: "RETURN", redirectOutcome: "VERIFIED" }];
    throw error;
  }
  const [latestReturnDetail, latestReplacementDetail] = await Promise.allSettled([
    (fetchOrder || getOrder)(returnOrderId),
    (fetchOrder || getOrder)(replacementOrderId),
  ]);
  const returnDetail = latestReturnDetail.status === "fulfilled" ? latestReturnDetail : initialReturnDetailResult || latestReturnDetail;
  const replacementDetail = latestReplacementDetail.status === "fulfilled" ? latestReplacementDetail : initialReplacementDetailResult || latestReplacementDetail;
  const returnData = returnDetail.status === "fulfilled" ? returnDetail.value.data : null;
  const replacementData = replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null;
  const returnCharge = extractNcmDeliveryCharge(returnData);
  const replacementCharge = extractNcmDeliveryCharge(replacementData);
  const totalCharge = returnCharge !== null && replacementCharge !== null
    ? Number((returnCharge + replacementCharge).toFixed(2))
    : null;

  return {
    returnPickup,
    replacementCod,
    returnDetail,
    replacementDetail,
    returnCharge,
    replacementCharge,
    totalCharge,
  };
};

const normalized = (value) => String(value || "").trim().toLowerCase();
const itemKey = (item) => [item.productId, normalized(item.size), normalized(item.color)].join("|");
const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });

export const normalizeNcmExchangeCodAmount = (value, maximumAmount) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value));
  } catch {
    throw fail("Enter a valid replacement COD amount.", "NCM_EXCHANGE_COD_AMOUNT_INVALID");
  }
  const maximum = new Prisma.Decimal(String(maximumAmount || 0)).toDecimalPlaces(2);
  const normalizedAmount = amount.toDecimalPlaces(2);
  if (
    !amount.isFinite() ||
    amount.isNegative() ||
    !amount.equals(normalizedAmount) ||
    normalizedAmount.greaterThan(maximum)
  ) {
    throw fail(
      `Replacement COD must be between 0 and ${maximum.toFixed(2)}.`,
      "NCM_EXCHANGE_COD_AMOUNT_INVALID",
    );
  }
  return normalizedAmount;
};

const addEvent = (tx, {
  exchangeRequestId,
  eventType,
  fromStatus = null,
  toStatus = null,
  actorId = null,
  actorRole = "SYSTEM",
  reason = null,
  metadata = undefined,
  idempotencyKey,
}) => tx.orderExchangeEvent.create({
  data: {
    exchangeRequestId,
    eventType,
    fromStatus,
    toStatus,
    actorId,
    actorRole,
    reason,
    ...(metadata === undefined ? {} : { metadata }),
    idempotencyKey,
  },
});

export const requestHashFor = ({ orderId, reasonCode, reasonDetails, items, replacementItems }) => createHash("sha256")
  .update(JSON.stringify({
    orderId,
    reasonCode,
    reasonDetails: String(reasonDetails || "").trim(),
    items: (Array.isArray(items) ? items : [])
      .map((item) => ({
        productId: String(item.productId || ""),
        size: String(item.size || "").trim(),
        color: String(item.color || "").trim(),
        quantity: Number(item.quantity || 0),
      }))
      .sort((left, right) => itemKey(left).localeCompare(itemKey(right))),
    replacementItems: (Array.isArray(replacementItems) ? replacementItems : [])
      .map((item) => ({
        productId: String(item.productId || ""),
        size: String(item.size || "").trim(),
        color: String(item.color || "").trim(),
        quantity: Number(item.quantity || 0),
      }))
      .sort((left, right) => itemKey(left).localeCompare(itemKey(right))),
  }))
  .digest("hex");

export const buildExchangeNcmReturnComment = (request) => {
  const returnItems = parseArray(request.items)
    .map((item) => `${item.name || item.productId} ${item.size || ""} ${item.color || ""} x${item.quantity}`.trim())
    .join(", ");
  const replacementItems = parseArray(request.replacementItems)
    .map((item) => `${item.name || item.productId} ${item.size || ""} ${item.color || ""} x${item.quantity}`.trim())
    .join(", ");
  return [
    `Exchange return cause: ${request.reasonDetails || request.reasonCode || "Not provided"}`,
    returnItems ? `Returning: ${returnItems}` : "",
    replacementItems ? `Replacement requested: ${replacementItems}` : "",
  ].filter(Boolean).join(" | ").slice(0, 1000);
};

const findRequestDuplicate = async (requestKey, customerId, orderId, requestHash) => {
  const existing = await prisma.orderExchangeRequest.findUnique({ where: { requestKey } });
  if (!existing) return null;
  if (existing.customerId !== customerId || existing.orderId !== orderId) {
    throw fail("This request key was already used for a different order.", "IDEMPOTENCY_KEY_CONFLICT", 409);
  }
  if (existing.requestHash !== requestHash) {
    throw fail("This request key was already used with different exchange details.", "IDEMPOTENCY_KEY_CONFLICT", 409);
  }
  return existing;
};

export const snapshotRequestedItems = (orderItems, requestedItems, priorExchanges) => {
  const purchased = new Map();
  for (const item of parseArray(orderItems)) {
    const productId = String(item.productId || item._id || item.id || "");
    if (!productId) continue;
    const snapshot = {
      productId,
      name: String(item.name || "Product"),
      size: String(item.size || ""),
      color: String(item.color || ""),
      quantity: Math.max(0, Number(item.quantity || 0)),
      unitPrice: Number(item.purchasedUnitPrice ?? item.price ?? 0),
      unitCostPrice: item.unitCostPrice ?? item.agreedUnitCogsVatInclusiveAtAcceptance ?? item.costPrice ?? null,
    };
    const key = itemKey(snapshot);
    const current = purchased.get(key);
    if (current) current.quantity += snapshot.quantity;
    else purchased.set(key, snapshot);
  }

  const alreadyRequested = new Map();
  for (const exchange of priorExchanges) {
    for (const item of parseArray(exchange.items)) {
      const key = itemKey(item);
      alreadyRequested.set(key, (alreadyRequested.get(key) || 0) + Number(item.quantity || 0));
    }
  }

  const requested = new Map();
  for (const item of requestedItems) {
    const productId = String(item.productId || "");
    const key = itemKey({ productId, size: item.size, color: item.color });
    const quantity = Number(item.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw fail("Choose a product and a positive whole-number quantity for each exchange item.", "INVALID_EXCHANGE_ITEMS");
    }
    requested.set(key, (requested.get(key) || 0) + quantity);
  }

  if (!requested.size) throw fail("Select at least one item to exchange.", "INVALID_EXCHANGE_ITEMS");

  return [...requested.entries()].map(([key, quantity]) => {
    const purchase = purchased.get(key);
    if (!purchase || quantity + (alreadyRequested.get(key) || 0) > purchase.quantity) {
      throw fail("The requested exchange quantity exceeds the quantity purchased or already requested.", "EXCHANGE_QUANTITY_EXCEEDED", 409);
    }
    return { ...purchase, quantity };
  });
};

export const snapshotReplacementItems = ({ orderItems, requestedItems, replacementItems, catalogProducts }) => {
  const replacements = Array.isArray(replacementItems) && replacementItems.length
    ? replacementItems
    : requestedItems.map((item) => ({ productId: item.productId, size: item.size, color: item.color, quantity: item.quantity }));
  const requestedQuantity = requestedItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const snapshots = replacements.map((item) => {
    const productId = String(item.productId || "");
    const quantity = Number(item.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw fail("Choose a replacement product and a positive whole-number quantity.", "INVALID_EXCHANGE_REPLACEMENT");
    }
    const purchased = parseArray(orderItems).find((orderItem) => String(orderItem.productId || orderItem._id || orderItem.id || "") === productId);
    const catalogProduct = catalogProducts?.get(productId);
    if (!purchased && !catalogProduct) throw fail("Replacement items must use an active catalog product.", "INVALID_EXCHANGE_REPLACEMENT");
    if (catalogProduct && (catalogProduct.costPrice === null || catalogProduct.costPrice === undefined)) {
      throw fail(`The replacement catalog cost is unavailable for ${catalogProduct.name || productId}.`, "EXCHANGE_COST_SNAPSHOT_MISSING", 409);
    }
    return {
      productId,
      name: String(catalogProduct?.name || purchased?.name || "Product"),
      size: String(item.size || ""),
      color: String(item.color || ""),
      quantity,
      unitPrice: Number(catalogProduct?.price ?? purchased?.purchasedUnitPrice ?? purchased?.price ?? 0),
      unitCostPrice: catalogProduct?.costPrice ?? purchased?.unitCostPrice ?? purchased?.agreedUnitCogsVatInclusiveAtAcceptance ?? purchased?.costPrice ?? null,
    };
  });
  const replacementQuantity = snapshots.reduce((sum, item) => sum + item.quantity, 0);
  if (requestedQuantity !== replacementQuantity) {
    throw fail("Replacement quantities must match the total returned quantity.", "EXCHANGE_REPLACEMENT_QUANTITY_MISMATCH");
  }
  return snapshots;
};

const adjustReplacementInventory = async ({ tx, manufacturerId, items, direction }) => {
  if (!manufacturerId) throw fail("The order has no manufacturer inventory owner for replacement reservation.", "EXCHANGE_MANUFACTURER_MISSING", 409);
  for (const item of items) {
    const inventory = await tx.manufacturerInventory.findUnique({
      where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
    });
    if (!inventory) throw fail(`Replacement inventory is missing for ${item.name || item.productId}.`, "EXCHANGE_REPLACEMENT_STOCK_MISSING", 409);
    const variants = parseArray(inventory.variantsStock);
    const hasVariants = variants.length > 0;
    const matches = (variant) => normalized(variant.size || "Standard") === normalized(item.size || "Standard") && normalized(variant.color || "Standard") === normalized(item.color || "Standard");
    if (hasVariants) {
      const selected = variants.find(matches);
      if (!selected) throw fail(`The replacement size/color is unavailable for ${item.name}.`, "EXCHANGE_REPLACEMENT_VARIANT_MISSING", 409);
      const available = Number(selected.quantity || 0) - Number(selected.reservedQty || 0);
      if (direction === "reserve" && available < item.quantity) throw fail(`Insufficient replacement stock for ${item.name} (${item.size || "One size"} / ${item.color || "Standard"}).`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE", 409);
      if (direction === "validate") continue;
      const updatedVariants = variants.map((variant) => matches(variant)
        ? { ...variant, reservedQty: Math.max(0, Number(variant.reservedQty || 0) + (direction === "reserve" ? item.quantity : -item.quantity)), ...(direction === "consume" ? { quantity: Math.max(0, Number(variant.quantity || 0) - item.quantity) } : {}) }
        : variant);
      await tx.manufacturerInventory.update({
        where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
        data: {
          ...(direction === "consume" ? { quantity: { decrement: item.quantity } } : {}),
          reservedQty: Math.max(0, inventory.reservedQty + (direction === "reserve" ? item.quantity : -item.quantity)),
          variantsStock: updatedVariants,
        },
      });
    } else {
      const available = inventory.quantity - inventory.reservedQty;
      if (direction === "reserve" && available < item.quantity) throw fail(`Insufficient replacement stock for ${item.name}.`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE", 409);
      if (direction === "validate") continue;
      await tx.manufacturerInventory.update({
        where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
        data: {
          ...(direction === "consume" ? { quantity: { decrement: item.quantity } } : {}),
          reservedQty: Math.max(0, inventory.reservedQty + (direction === "reserve" ? item.quantity : -item.quantity)),
        },
      });
    }
  }
};

const reserveDistributorReplacementInventory = async ({ tx, distributorId, items }) => {
  if (!distributorId) throw fail("The exchange has no distributor stock owner.", "EXCHANGE_DISTRIBUTOR_MISSING", 409);
  const quantities = new Map();
  for (const item of items) {
    const sizeKey = normalized(item.size || "Standard").replace(/\s+/g, " ");
    const colorKey = normalized(item.color || "Standard").replace(/\s+/g, " ");
    const key = JSON.stringify([item.productId, sizeKey, colorKey]);
    const existing = quantities.get(key);
    if (existing) existing.quantity += Number(item.quantity || 0);
    else quantities.set(key, { productId: item.productId, sizeKey, colorKey, quantity: Number(item.quantity || 0) });
  }

  const reservations = [];
  for (const item of quantities.values()) {
    const sku = await tx.inventorySku.findUnique({
      where: { productId_sizeKey_colorKey: { productId: item.productId, sizeKey: item.sizeKey, colorKey: item.colorKey } },
      select: { id: true, isActive: true },
    });
    if (!sku?.isActive) {
      throw fail(`Replacement SKU is missing or inactive for product ${item.productId}.`, "EXCHANGE_REPLACEMENT_SKU_MISSING", 409);
    }
    const balances = await tx.inventoryBalance.findMany({
      where: {
        inventorySkuId: sku.id,
        location: { distributorId, kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", isActive: true },
      },
      orderBy: { locationId: "asc" },
    });
    let remaining = item.quantity;
    for (const balance of balances) {
      const available = balance.quantityOnHand - balance.reservedQuantity;
      const reserveQuantity = Math.min(remaining, available);
      if (reserveQuantity <= 0) continue;
      const updated = await tx.inventoryBalance.updateMany({
        where: {
          id: balance.id,
          quantityOnHand: balance.quantityOnHand,
          reservedQuantity: balance.reservedQuantity,
        },
        data: { reservedQuantity: { increment: reserveQuantity } },
      });
      if (updated.count !== 1) throw fail("Distributor stock changed while approving the exchange. Retry the review.", "EXCHANGE_STOCK_CONFLICT", 409);
      reservations.push({ productId: item.productId, inventorySkuId: sku.id, locationId: balance.locationId, quantity: reserveQuantity });
      remaining -= reserveQuantity;
      if (remaining === 0) break;
    }
    if (remaining > 0) {
      throw fail(`Insufficient distributor replacement stock for product ${item.productId}.`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE", 409);
    }
  }
  return reservations;
};

export const createCustomerExchangeRequest = async ({ customerId, orderId, requestKey, reasonCode, reasonDetails, items, replacementItems, actorRole = "CUSTOMER", actorId }) => {
  const code = String(reasonCode || "").trim().toUpperCase();
  const details = String(reasonDetails || "").trim();
  const key = String(requestKey || randomUUID()).trim();
  const requestHash = requestHashFor({ orderId, reasonCode: code, reasonDetails: details, items, replacementItems });
  if (!customerId || !orderId || key.length > 128 || !REASONS.has(code)) {
    throw fail("Order and a valid exchange reason are required.", "INVALID_EXCHANGE_REQUEST");
  }
  if (details.length > 1000 || !Array.isArray(items) || items.length === 0 || items.length > 100) {
    throw fail("Exchange details or item selection is invalid.", "INVALID_EXCHANGE_REQUEST");
  }
  if (code === "OTHER" && details.length < 5) {
    throw fail("Please explain the reason when selecting Other.", "EXCHANGE_REASON_REQUIRED");
  }

  const previous = await findRequestDuplicate(key, customerId, orderId, requestHash);
  if (previous) return { request: previous, duplicate: true };

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, userId: customerId },
      include: { deliveryOrder: true, marketingCardOrder: { include: { card: true } } },
    });
    if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
    const delivered = normalized(order.status) === "delivered" || order.deliveryOrder?.state === "DELIVERED";
    if (!delivered) throw fail("Exchanges can only be requested for delivered orders.", "ORDER_NOT_DELIVERED", 409);
    const warrantyClaim = WARRANTY_REASONS.has(code);
    const deliveryDate = order.deliveryOrder?.deliveredAt || Number(order.date);
    const deliveredAt = new Date(deliveryDate);
    if (Number.isNaN(deliveredAt.getTime())) {
      throw fail("The delivered order has no valid delivery date for exchange eligibility.", "EXCHANGE_DELIVERY_DATE_MISSING", 409);
    }
    const orderAgeDays = (Date.now() - deliveredAt.getTime()) / (1000 * 60 * 60 * 24);
    const maxAllowedDays = warrantyClaim ? 90 : 7;
    if (orderAgeDays < 0 || orderAgeDays > maxAllowedDays) {
      throw fail(
        `Exchange window expired (${Math.max(0, Math.floor(orderAgeDays))} days elapsed; policy allows ${maxAllowedDays} days).`,
        "EXCHANGE_WINDOW_EXPIRED",
        409,
      );
    }
    const assignment = await tx.orderAssignment.findUnique({ where: { orderId } });
    const delivery = resolveReturnExchangeRoute({ assignment, deliveryOrder: order.deliveryOrder });
    if (!delivery) throw fail("The delivered order has no supported exchange route.", "EXCHANGE_ROUTE_UNAVAILABLE", 409);
    if (delivery.route === "NCM" && (!Number.isInteger(Number(order.deliveryOrder?.ncmOrderId)) || Number(order.deliveryOrder.ncmOrderId) <= 0)) {
      throw fail("The original delivery has no NCM order ID, so a carrier exchange cannot be created.", "NCM_ORDER_ID_MISSING", 409);
    }
    const originalDistributorId = delivery.route === "NCM"
      ? getOriginalDeliveryDistributorId({ deliveryOrder: order.deliveryOrder, assignment })
      : delivery.distributorId;
    if (delivery.route === "NCM" && !originalDistributorId) {
      throw fail("The original NCM delivery has no assigned distributor for the return leg.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }

    const cardId = order.marketingCardOrder?.cardId || null;
    if (cardId) {
      if (order.marketingCardOrder.card.exchangeLockRequestId) {
        const lockedRequest = await tx.orderExchangeRequest.findUnique({ where: { id: order.marketingCardOrder.card.exchangeLockRequestId } });
        if (lockedRequest?.customerId === customerId && lockedRequest.orderId === orderId && lockedRequest.requestHash === requestHash) {
          return { request: lockedRequest, duplicate: true };
        }
        throw fail("An exchange request is already open for this marketing card.", "EXCHANGE_ALREADY_OPEN", 409);
      }
    }

    const previousClaims = await lockAndGetOrderReturnExchangeClaims(tx, orderId);
    const requestedItems = snapshotRequestedItems(order.items, items || [], previousClaims);
    const requestedProductsMissingCost = [...new Set(
      requestedItems.filter((item) => item.unitCostPrice === null || item.unitCostPrice === undefined)
        .map((item) => item.productId),
    )];
    if (requestedProductsMissingCost.length) {
      const costProducts = await tx.product.findMany({
        where: { id: { in: requestedProductsMissingCost } },
        select: { id: true, costPrice: true },
      });
      const catalogCosts = new Map(costProducts.map((product) => [product.id, product.costPrice]));
      for (const item of requestedItems) {
        if (item.unitCostPrice !== null && item.unitCostPrice !== undefined) continue;
        const catalogCost = catalogCosts.get(item.productId);
        if (catalogCost === null || catalogCost === undefined) {
          throw fail(`The original cost snapshot is unavailable for ${item.name || item.productId}.`, "EXCHANGE_COST_SNAPSHOT_MISSING", 409);
        }
        item.unitCostPrice = catalogCost;
      }
    }
    const replacementInputs = Array.isArray(replacementItems) && replacementItems.length
      ? replacementItems
      : requestedItems.map((item) => ({ productId: item.productId, size: item.size, color: item.color, quantity: item.quantity }));
    const replacementProductIds = [...new Set(replacementInputs.map((item) => String(item.productId || "")).filter(Boolean))];
    const activeProducts = await tx.product.findMany({
      where: {
        id: { in: replacementProductIds },
        published: true,
        deletedAt: null,
        collaborationLink: null,
      },
      select: { id: true, name: true, price: true, costPrice: true },
    });
    if (activeProducts.length !== replacementProductIds.length) {
      throw fail("Choose active catalog products for all replacement items.", "INVALID_EXCHANGE_REPLACEMENT");
    }
    const requestedReplacements = snapshotReplacementItems({
      orderItems: order.items,
      requestedItems,
      replacementItems,
      catalogProducts: new Map(activeProducts.map((product) => [product.id, product])),
    });
    if (delivery.route === "NCM" && order.manufacturerId) {
      await adjustReplacementInventory({ tx, manufacturerId: order.manufacturerId, items: requestedReplacements, direction: "validate" });
    }
    const originalTotalValue = requestedItems.reduce(
      (total, item) => total.plus(new Prisma.Decimal(String(item.unitPrice)).mul(item.quantity)),
      new Prisma.Decimal(0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const replacementTotalValue = requestedReplacements.reduce(
      (total, item) => total.plus(new Prisma.Decimal(String(item.unitPrice)).mul(item.quantity)),
      new Prisma.Decimal(0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const priceDifference = replacementTotalValue.minus(originalTotalValue)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const settlementDistributorId = delivery.route === "NCM"
      ? originalDistributorId
      : delivery.distributorId;
    if (delivery.route === "NCM" && priceDifference.isNegative() && !settlementDistributorId) {
      throw fail("An assigned distributor is required to refund an NCM exchange price difference.", "EXCHANGE_SETTLEMENT_DISTRIBUTOR_MISSING", 409);
    }
    const requestedQuantitiesByProduct = new Map();
    const replacementQuantitiesByProduct = new Map();
    for (const item of requestedItems) {
      requestedQuantitiesByProduct.set(item.productId, (requestedQuantitiesByProduct.get(item.productId) || 0) + item.quantity);
    }
    for (const item of requestedReplacements) {
      replacementQuantitiesByProduct.set(item.productId, (replacementQuantitiesByProduct.get(item.productId) || 0) + item.quantity);
    }
    const variantOnly = requestedQuantitiesByProduct.size === replacementQuantitiesByProduct.size
      && [...requestedQuantitiesByProduct].every(([productId, quantity]) => replacementQuantitiesByProduct.get(productId) === quantity);
    const [customer, manufacturer] = await Promise.all([
      tx.user.findUnique({ where: { id: customerId }, select: { name: true, phone: true } }),
      order.manufacturerId ? tx.manufacturer.findUnique({ where: { id: order.manufacturerId }, select: { name: true } }) : null,
    ]);

    const created = await tx.orderExchangeRequest.create({
      data: {
        requestKey: key,
        requestHash,
        orderId,
        customerId,
        customerName: customer?.name || "Customer",
        customerPhone: customer?.phone || "",
        manufacturerId: order.manufacturerId || null,
        distributorId: originalDistributorId,
        settlementDistributorId,
        deliveryRoute: delivery.route,
        manufacturerName: manufacturer?.name || null,
        cardId,
        reasonCode: code,
        reasonDetails: details || null,
        items: requestedItems,
        replacementItems: requestedReplacements,
        exchangeType: warrantyClaim
          ? "WARRANTY_REPAIR_SWAP"
          : variantOnly
            ? "VARIANT_SWAP"
            : "DIFFERENT_PRODUCT",
        warrantyClaim,
        warrantyReason: warrantyClaim ? code : null,
        originalTotalValue,
        replacementTotalValue,
        priceDifference,
        priceDifferenceSettlement: priceDifference.greaterThan(0)
          ? delivery.route === "NCM" ? "NCM_COD_COLLECTION" : "DISTRIBUTOR_COD"
          : priceDifference.lessThan(0)
            ? "DISTRIBUTOR_PAYABLE"
            : "NOT_APPLICABLE",
        priceDifferenceCodAmount: priceDifference.greaterThan(0) ? priceDifference : new Prisma.Decimal(0),
        status: "REQUESTED",
      },
    });

    if (cardId) {
      const locked = await tx.marketingCard.updateMany({
        where: { id: cardId, exchangeLockRequestId: null },
        data: { exchangeLockRequestId: created.id },
      });
      if (locked.count !== 1) {
        throw fail("The marketing card changed while the exchange request was being submitted. Refresh and try again.", "CARD_EXCHANGE_LOCK_CONFLICT", 409);
      }
    }
    const marketingCardReward = cardId
      ? await getMarketingCardRewardSnapshot({ client: tx, cardId })
      : null;

    await addEvent(tx, {
      exchangeRequestId: created.id,
      eventType: "REQUESTED",
      toStatus: "REQUESTED",
      actorId: actorId || customerId,
      actorRole,
      reason: details || code,
      metadata: {
        reasonCode: code,
        items: requestedItems,
        replacementItems: requestedReplacements,
        priceDifference: Number(priceDifference.toFixed(2)),
        deliveryRoute: delivery.route,
        distributorId: originalDistributorId,
        marketingCardReward,
      },
      idempotencyKey: `EXCHANGE:${created.id}:REQUESTED`,
    });
    if (actorRole === "CUSTOMER") {
      await createCustomerOrderNotification(tx, {
        customerProfileId: customerId,
        category: "CUSTOMER_EXCHANGE",
        title: "Exchange request received",
        message: `Your exchange request for order ${orderId} was received.`,
        href: "/orders",
        entityType: "OrderExchangeRequest",
        entityId: created.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REQUESTED:${created.id}`,
      });
      await createAdminPortalNotifications(tx, {
        category: "CUSTOMER_EXCHANGE",
        title: "New customer exchange request",
        message: `A customer submitted an exchange request for order ${orderId}.`,
        href: "/returns",
        entityType: "OrderExchangeRequest",
        entityId: created.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REQUESTED:${created.id}`,
      });
      if (delivery.route === "DISTRIBUTOR" && delivery.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: delivery.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_EXCHANGE",
          title: "New customer exchange request",
          message: `A customer submitted an exchange request for order ${orderId}.`,
          href: "/distributor/operations",
          entityType: "OrderExchangeRequest",
          entityId: created.id,
          dedupeKey: `CUSTOMER_EXCHANGE_REQUESTED:${created.id}:${delivery.distributorId}`,
        });
      }
    }
    return { request: created, duplicate: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2002") {
      const duplicate = await findRequestDuplicate(key, customerId, orderId, requestHash);
      if (duplicate) return { request: duplicate, duplicate: true };
    }
    if (error.code === "P2034") {
      throw fail("The exchange request changed concurrently. Refresh and submit again.", "EXCHANGE_REQUEST_CONFLICT", 409);
    }
    throw error;
  }

  return result;
};

export const createAdminExchangeRequest = async ({ adminId, orderId, ...details }) => {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { userId: true } });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  return createCustomerExchangeRequest({
    ...details,
    orderId,
    customerId: order.userId,
    actorRole: "ADMIN",
    actorId: adminId,
  });
};

export const listCustomerExchangeRequests = ({ customerId, orderId }) => prisma.orderExchangeRequest.findMany({
  where: { customerId, ...(orderId ? { orderId } : {}) },
  select: {
    id: true,
    orderId: true,
    reasonCode: true,
    reasonDetails: true,
    items: true,
    replacementItems: true,
    priceDifference: true,
    exchangeType: true,
    warrantyClaim: true,
    warrantyReason: true,
    originalTotalValue: true,
    replacementTotalValue: true,
    priceDifferenceSettlement: true,
    priceDifferenceCodAmount: true,
    exchangeJournalEntryId: true,
    scrapJournalEntryId: true,
    taxCreditNoteNumber: true,
    status: true,
    decisionReason: true,
    decidedAt: true,
    ncmReplacementVerificationStatus: true,
    returnPickupStatus: true,
    returnPickupCompletedAt: true,
    replacementStatus: true,
    replacementDeliveredAt: true,
    manufacturerReceivedAt: true,
    inspectionResult: true,
    inspectedAt: true,
    completedAt: true,
    createdAt: true,
    ncmSubmissionError: true,
    ncmReturnCharge: true,
    ncmReplacementCharge: true,
    ncmTotalCharge: true,
    ncmChargePayer: true,
    replacementStockReservedAt: true,
    replacementStockReleasedAt: true,
    replacementStockConsumedAt: true,
    events: { select: { eventType: true, fromStatus: true, toStatus: true, reason: true, occurredAt: true }, orderBy: { occurredAt: "asc" } },
    ncmAttempts: { select: { operation: true, attemptNumber: true, requestJson: true, responseJson: true, httpStatus: true, result: true, errorCode: true, errorMessage: true, startedAt: true, finishedAt: true }, orderBy: { attemptNumber: "asc" } },
  },
  orderBy: { createdAt: "desc" },
});

export const toAdminExchangeRequestDto = (request, lifetimeReturnedUnits = 0) => ({
  ...request,
  order: request.order
    ? { ...request.order, date: request.order.date == null ? request.order.date : String(request.order.date) }
    : request.order,
  lifetimeReturnedUnits,
});

export const listAdminExchangeRequests = async ({ status, skip = 0, take = 30, orderId }) => {
  const where = {
    ...(status ? { status } : {}),
    ...(orderId ? { orderId } : {}),
  };
  const [requests, total] = await prisma.$transaction([
    prisma.orderExchangeRequest.findMany({
      where,
      include: {
        order: { select: { id: true, status: true, amount: true, date: true, items: true, deliveryOrder: { select: { ncmOrderId: true, state: true } } } },
        customer: { select: { id: true, name: true, phone: true, email: true } },
        events: { orderBy: { occurredAt: "asc" } },
        ncmAttempts: { orderBy: { attemptNumber: "asc" } },
        distributorCashEvents: {
          where: { eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND"] } },
          orderBy: { occurredAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    prisma.orderExchangeRequest.count({ where }),
  ]);

  const customerIds = [...new Set(requests.map((request) => request.customerId))];
  const assignments = requests.length ? await prisma.orderAssignment.findMany({
    where: { orderId: { in: requests.map(({ orderId }) => orderId) } },
    select: {
      orderId: true,
      paperBillRequested: true,
      paperBillNumber: true,
      paperBillDocumentType: true,
    },
  }) : [];
  const assignmentsByOrder = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  const history = customerIds.length ? await prisma.orderExchangeRequest.findMany({
    where: { customerId: { in: customerIds }, status: { in: ["RETURN_RECEIVED", "INSPECTED", "COMPLETED"] } },
    select: { customerId: true, items: true },
  }) : [];
  const returnedUnitsByCustomer = new Map();
  for (const exchange of history) {
    const returnedUnits = parseArray(exchange.items).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    returnedUnitsByCustomer.set(exchange.customerId, (returnedUnitsByCustomer.get(exchange.customerId) || 0) + returnedUnits);
  }
  if (customerIds.length) {
    const legacyReturns = await prisma.customerReturn.findMany({
      where: { userId: { in: customerIds }, refundStatus: "COMPLETED" },
      select: { userId: true, items: true },
    });
    for (const legacyReturn of legacyReturns) {
      const returnedUnits = parseArray(legacyReturn.items).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      returnedUnitsByCustomer.set(legacyReturn.userId, (returnedUnitsByCustomer.get(legacyReturn.userId) || 0) + returnedUnits);
    }
  }
  const journalIds = [...new Set(requests.map((request) => request.exchangeJournalEntryId).filter(Boolean))];
  const journals = journalIds.length ? await prisma.journalEntry.findMany({
    where: { id: { in: journalIds } },
    select: {
      id: true,
      journalNumber: true,
      transactionDate: true,
      accountingPeriodId: true,
      fiscalYearId: true,
    },
  }) : [];
  const accountingPeriodIds = [...new Set(journals.map((journal) => journal.accountingPeriodId).filter(Boolean))];
  const fiscalYearIds = [...new Set(journals.map((journal) => journal.fiscalYearId).filter(Boolean))];
  const [accountingPeriods, fiscalYears] = await Promise.all([
    accountingPeriodIds.length
      ? prisma.accountingPeriod.findMany({
          where: { id: { in: accountingPeriodIds } },
          select: { id: true, periodName: true },
        })
      : [],
    fiscalYearIds.length
      ? prisma.fiscalYear.findMany({
          where: { id: { in: fiscalYearIds } },
          select: { id: true, name: true },
        })
      : [],
  ]);
  const accountingPeriodsById = new Map(accountingPeriods.map((period) => [period.id, period]));
  const fiscalYearsById = new Map(fiscalYears.map((year) => [year.id, year]));
  const journalsById = new Map(journals.map((journal) => [journal.id, {
    ...journal,
    accountingPeriod: accountingPeriodsById.get(journal.accountingPeriodId) || null,
    fiscalYear: fiscalYearsById.get(journal.fiscalYearId) || null,
  }]));

  return {
    total,
    requests: requests.map((request) => toAdminExchangeRequestDto(
      {
        ...request,
        originalPaperBillRequested: Boolean(assignmentsByOrder.get(request.orderId)?.paperBillRequested),
        originalPaperBillNumber: assignmentsByOrder.get(request.orderId)?.paperBillNumber || null,
        originalPaperBillDocumentType: assignmentsByOrder.get(request.orderId)?.paperBillDocumentType || null,
        journalEntry: journalsById.get(request.exchangeJournalEntryId) || null,
      },
      returnedUnitsByCustomer.get(request.customerId) || 0,
    )),
  };
};

export const listDistributorExchangeRequests = async ({ distributorId }) => {
  if (!distributorId) throw fail("An approved distributor profile is required.", "DISTRIBUTOR_REQUIRED", 403);
  const requests = await prisma.orderExchangeRequest.findMany({
    where: {
      OR: [
        { distributorId, deliveryRoute: "DISTRIBUTOR", status: { in: ["APPROVED_FOR_DISTRIBUTOR", "IN_PROGRESS", "COMPLETED"] } },
        {
          settlementDistributorId: distributorId,
          deliveryRoute: "NCM",
          priceDifference: { lt: 0 },
          status: { in: ["APPROVED", "NCM_CREATED", "IN_PROGRESS", "RETURN_PICKUP_COMPLETE", "RETURN_RECEIVED", "INSPECTED", "COMPLETED"] },
        },
      ],
    },
    include: {
      order: { select: { id: true, address: true } },
      events: { orderBy: { occurredAt: "asc" } },
      distributorCashEvents: {
        where: { eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND"] } },
        orderBy: { occurredAt: "desc" },
      },
    },
    orderBy: { decidedAt: "asc" },
  });
  if (!requests.length) return [];
  const assignments = await prisma.orderAssignment.findMany({
    where: {
      orderId: { in: requests.map(({ orderId }) => orderId) },
      distributorId: { not: null },
    },
    select: {
      orderId: true,
      distributorId: true,
      paperBillRequested: true,
      paperBillNumber: true,
      paperBillDocumentType: true,
    },
  });
  const assignmentsByOrder = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  return requests.map((request) => {
    const assignment = assignmentsByOrder.get(request.orderId);
    return {
      ...request,
      originalPaperBillRequested: Boolean(assignment?.paperBillRequested),
      originalPaperBillNumber: assignment?.paperBillNumber || null,
      originalPaperBillDocumentType: assignment?.paperBillDocumentType || null,
    };
  });
};

export const decideCustomerExchangeRequest = async ({
  requestId,
  adminId,
  decision,
  reason,
  replacementCodAmount,
}) => {
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  const decisionReason = String(reason || "").trim();
  if (!requestId || !["APPROVE", "REJECT"].includes(normalizedDecision) || decisionReason.length < 3) {
    throw fail("Choose approve or reject and provide a decision reason.", "INVALID_EXCHANGE_DECISION");
  }

  const request = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    const canRejectNcmRejection = normalizedDecision === "REJECT" && current.status === "NCM_REJECTED";
    if (current.status !== "REQUESTED" && !canRejectNcmRejection) throw fail("This exchange request has already been reviewed.", "EXCHANGE_ALREADY_REVIEWED", 409);
    if (normalizedDecision === "APPROVE") {
      const delivered = normalized(current.order.status) === "delivered" || current.order.deliveryOrder?.state === "DELIVERED";
      if (!delivered) throw fail("The original order is no longer eligible for exchange.", "ORDER_NOT_DELIVERED", 409);
    }

    const assignment = await tx.orderAssignment.findUnique({ where: { orderId: current.orderId } });
    const route = normalizedDecision === "APPROVE"
      ? resolveReturnExchangeRoute({ assignment, deliveryOrder: current.order.deliveryOrder })
      : null;
    const originalDistributorId = route?.route === "NCM"
      ? getOriginalDeliveryDistributorId({
        deliveryOrder: current.order.deliveryOrder,
        storedDistributorId: current.distributorId || current.settlementDistributorId,
        assignment,
      })
      : route?.distributorId || null;
    const settlementDistributorId = route?.route === "NCM"
      ? originalDistributorId
      : route?.distributorId || null;
    const priceDifference = new Prisma.Decimal(String(current.priceDifference || 0)).toDecimalPlaces(2);
    const approvedNcmCodAmount = normalizedDecision === "APPROVE" && route?.route === "NCM"
      ? normalizeNcmExchangeCodAmount(
        replacementCodAmount ?? current.priceDifferenceCodAmount ?? (priceDifference.isPositive() ? priceDifference : 0),
        priceDifference.isPositive() ? priceDifference : 0,
      )
      : null;
    const requiresDistributorSettlement = priceDifference.isNegative();
    if (normalizedDecision === "APPROVE" && (
      !route ||
      (current.deliveryRoute && current.deliveryRoute !== route.route) ||
      (route.route === "DISTRIBUTOR" && current.distributorId !== route.distributorId) ||
      (route.route === "NCM" && !originalDistributorId) ||
      (route.route === "NCM" && requiresDistributorSettlement && !settlementDistributorId) ||
      (route.route === "NCM" && current.settlementDistributorId && current.settlementDistributorId !== settlementDistributorId)
    )) {
      throw fail("The original delivery route has changed or is unavailable. Review the order before approving this exchange.", "EXCHANGE_ROUTE_CHANGED", 409);
    }
    if (normalizedDecision === "APPROVE" && route.route === "NCM") {
      const distributor = await tx.distributor.findUnique({
        where: { id: originalDistributorId },
        select: NCM_DISTRIBUTOR_PICKUP_SELECT,
      });
      buildNcmDistributorPickupRedirectPayload({
        ncmOrderId: current.order.deliveryOrder?.ncmOrderId,
        vendorReference: current.order.deliveryOrder?.vendorReference,
        distributor,
      });
    }
    const requiresManualNcmExchange = normalizedDecision === "APPROVE" &&
      route.route === "NCM" &&
      !canAutomaticallyCreateNcmExchange({
        orderItems: current.order.items,
        requestedItems: parseArray(current.items),
        replacementItems: parseArray(current.replacementItems),
      });
    const nextStatus = normalizedDecision === "APPROVE"
      ? route.route === "DISTRIBUTOR"
        ? "APPROVED_FOR_DISTRIBUTOR"
        : requiresManualNcmExchange ? "NCM_MANUAL_REQUIRED" : "APPROVED"
      : "REJECTED";
    const shippingConfig = normalizedDecision === "APPROVE" ? await tx.shippingConfig.findFirst() : null;
    const now = new Date();
    let distributorReplacementReservations = [];
    if (normalizedDecision === "APPROVE" && route.route === "DISTRIBUTOR" && !current.replacementStockReservedAt) {
      distributorReplacementReservations = await reserveDistributorReplacementInventory({
        tx,
        distributorId: route.distributorId,
        items: parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items),
      });
    }
    if (normalizedDecision === "APPROVE" && route.route === "NCM" && current.manufacturerId && !current.replacementStockReservedAt) {
      await adjustReplacementInventory({
        tx,
        manufacturerId: current.manufacturerId,
        items: parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items),
        direction: "reserve",
      });
    }
    if (normalizedDecision === "REJECT" && current.replacementStockReservedAt && !current.replacementStockReleasedAt) {
      await adjustReplacementInventory({
        tx,
        manufacturerId: current.manufacturerId,
        items: parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items),
        direction: "release",
      });
    }
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: current.id, status: current.status },
      data: {
        status: nextStatus,
        decisionActorId: adminId,
        decisionReason,
        decidedAt: now,
        ...(normalizedDecision === "APPROVE" && ((route.route === "NCM" && current.manufacturerId) || route.route === "DISTRIBUTOR") && !current.replacementStockReservedAt ? { replacementStockReservedAt: now } : {}),
        ...(normalizedDecision === "REJECT" && current.replacementStockReservedAt && !current.replacementStockReleasedAt ? { replacementStockReleasedAt: now } : {}),
        ...(normalizedDecision === "APPROVE" && route.route === "NCM" ? { ncmChargePayer: "MERCHANT" } : {}),
        ...(normalizedDecision === "APPROVE" && route.route === "NCM" ? {
          ncmReplacementVerificationStatus: "PENDING",
          ...(requiresManualNcmExchange
            ? { ncmSubmissionError: "NCM exchange-create cannot apply the selected items or replacement variant. Create the exchange manually in NCM and register both verified waybills." }
            : {}),
        } : {}),
        ...(approvedNcmCodAmount ? { priceDifferenceCodAmount: approvedNcmCodAmount } : {}),
        ...(normalizedDecision === "APPROVE" ? {
          logisticsSettlementAmount: resolveReturnExchangeSettlementRate(shippingConfig, route.route, "EXCHANGE"),
        } : {}),
        ...(normalizedDecision === "APPROVE" ? {
          deliveryRoute: route.route,
          distributorId: originalDistributorId,
          ...(route.route === "NCM" ? { ncmChargePayer: "MERCHANT" } : {}),
          settlementDistributorId,
        } : {}),
      },
    });
    if (claimed.count !== 1) throw fail("This exchange request was reviewed by another admin.", "EXCHANGE_ALREADY_REVIEWED", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: current.id } });
    if (normalizedDecision === "REJECT" && current.cardId) {
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: current.cardId,
        exchangeRequestId: current.id,
        reason: "EXCHANGE_REJECTED",
      });
    }
    await addEvent(tx, {
      exchangeRequestId: current.id,
      eventType: normalizedDecision,
      fromStatus: current.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: decisionReason,
      metadata: normalizedDecision === "APPROVE" ? {
        deliveryRoute: route.route,
        distributorId: originalDistributorId,
        ...(approvedNcmCodAmount && priceDifference.isPositive() ? {
          replacementCodAmount: approvedNcmCodAmount.toFixed(2),
          waivedUpgradeAmount: priceDifference.minus(approvedNcmCodAmount).toFixed(2),
        } : {}),
        ...(requiresManualNcmExchange ? { requiresManualNcmExchange: true } : {}),
        ...(distributorReplacementReservations.length ? { replacementReservations: distributorReplacementReservations } : {}),
      } : undefined,
      idempotencyKey: `EXCHANGE:${current.id}:${nextStatus}`,
    });
    if (current.deliveryRoute === "DISTRIBUTOR" && current.distributorId) {
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: current.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "CUSTOMER_EXCHANGE",
        title: normalizedDecision === "APPROVE" ? "Exchange request approved" : "Exchange request declined",
        message: `The exchange request for order ${current.orderId} was ${normalizedDecision === "APPROVE" ? "approved" : "declined"} by Admin.`,
        href: "/distributor/operations",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REVIEWED:${current.id}:${nextStatus}`,
      });
    }
    if (current.customerId) {
      await createCustomerOrderNotification(tx, {
        customerProfileId: current.customerId,
        category: "CUSTOMER_EXCHANGE",
        title: normalizedDecision === "APPROVE" ? "Exchange request approved" : "Exchange request declined",
        message: `Your exchange request for order ${current.orderId} was ${normalizedDecision === "APPROVE" ? "approved" : "declined"} by Admin.`,
        href: "/orders",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REVIEWED:${current.id}:${nextStatus}`,
      });
    }
    return updated;
  }, { isolationLevel: "Serializable" });

  if (request.status === "NCM_MANUAL_REQUIRED") {
    return { request, ncmSubmission: "MANUAL_NCM_REQUIRED" };
  }
  if (request.status === "APPROVED") {
    const priceDifference = new Prisma.Decimal(String(request.priceDifference || 0)).toDecimalPlaces(2);
    if (request.deliveryRoute === "NCM" && priceDifference.isNegative()) {
      return { request, ncmSubmission: "AWAITING_DISTRIBUTOR_SETTLEMENT" };
    }
    const submitted = await submitApprovedExchange(request.id);
    return { request: submitted, ncmSubmission: submitted.status };
  }
  return { request, ncmSubmission: null };
};

export const submitApprovedExchange = async (requestId) => {
  const submission = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (request.status === "APPROVED") {
      const priorAttempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: { exchangeRequestId: request.id, operation: "CREATE_EXCHANGE" },
        select: { id: true },
      });
      if (
        request.ncmReturnOrderId ||
        request.ncmReplacementOrderId ||
        request.ncmSubmissionAttemptedAt ||
        priorAttempt
      ) {
        throw fail(
          "This approved exchange has prior NCM submission history. Reconcile its outcome before retrying.",
          "EXCHANGE_NCM_OUTCOME_REQUIRES_RECONCILIATION",
          409,
        );
      }
    }
    const priceDifference = new Prisma.Decimal(String(request.priceDifference || 0)).toDecimalPlaces(2);
    if (request.deliveryRoute === "NCM" && priceDifference.isNegative()) {
      if (!request.settlementDistributorId) {
        throw fail(
          "Assign a distributor to refund the exchange price difference before submitting it to NCM.",
          "EXCHANGE_SETTLEMENT_DISTRIBUTOR_MISSING",
          409,
        );
      }
      const eventType = "EXCHANGE_DOWNGRADE_REFUND";
      const verifiedEvidence = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType,
          status: "VERIFIED",
          amount: priceDifference.abs(),
        },
        select: { id: true },
      });
      if (!verifiedEvidence) {
        throw fail(
          "The distributor's exact-amount exchange payment or refund must be verified before NCM submission.",
          "EXCHANGE_PAYMENT_NOT_VERIFIED",
          409,
        );
      }
    }
    const normalizationFailure = [
      "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED:",
      "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED:",
      "NCM_EXCHANGE_COD_AMOUNT_UNAVAILABLE:",
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE:",
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH:",
      "NCM_WAYBILL_LABEL_LOOKUP_FAILED:",
      "NCM_WAYBILL_LABEL_INVALID:",
    ].some((prefix) => String(request.ncmSubmissionError || "").startsWith(prefix));
    if (request.status === "NCM_CREATED" && normalizationFailure) {
      const assignment = await tx.orderAssignment.findUnique({
        where: { orderId: request.orderId },
        select: { distributorId: true },
      });
      const distributorId = getOriginalDeliveryDistributorId({
        deliveryOrder: request.order.deliveryOrder,
        storedDistributorId: request.distributorId || request.settlementDistributorId,
        assignment,
      });
      if (!distributorId) {
        throw fail("An assigned distributor is required for the NCM exchange return pickup.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
      }
      const distributor = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: NCM_DISTRIBUTOR_PICKUP_SELECT,
      });
      const previousAttempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: {
          exchangeRequestId: request.id,
          operation: { in: ["CREATE_EXCHANGE", "NORMALIZE_EXCHANGE_WAYBILLS"] },
        },
        orderBy: { startedAt: "desc" },
        select: { responseJson: true },
      });
      const previousNormalizationError = previousAttempt?.responseJson?.normalizationError;
      const previousWaybillStates = previousAttempt?.responseJson?.priorWaybillStates || [];
      const doNotRepeatRedirect = (role) => (
        previousWaybillStates.some((state) => state.waybillRole === role) ||
        (
          previousNormalizationError?.waybillRole === role &&
          ["UNKNOWN", "ACCEPTED", "UNRESOLVED"].includes(previousNormalizationError.redirectOutcome)
        )
      );
      const legacyReturnRedirectUncertain =
        String(request.ncmSubmissionError || "").startsWith("NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED:") &&
        !previousNormalizationError;
      const redirectPayload = buildNcmDistributorPickupRedirectPayload({
        ncmOrderId: request.ncmReturnOrderId,
        vendorReference: request.order.deliveryOrder?.vendorReference,
        distributor,
        codCharge: 0,
      });
      const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(tx, request);
      const attemptNumber = await tx.returnExchangeNcmAttempt.count({
        where: { exchangeRequestId: request.id, operation: "NORMALIZE_EXCHANGE_WAYBILLS" },
      }) + 1;
      const attempt = await tx.returnExchangeNcmAttempt.create({
        data: {
          exchangeRequestId: request.id,
          operation: "NORMALIZE_EXCHANGE_WAYBILLS",
          idempotencyKey: `EXCHANGE:${request.id}:NORMALIZE_EXCHANGE_WAYBILLS:${attemptNumber}`,
          attemptNumber,
          requestUrl: "/api/v2/vendor/order/label -> /api/v2/vendor/order/redirect",
          requestJson: {
            returnWaybill: redirectPayload,
            replacementWaybill: {
              pk: request.ncmReplacementOrderId,
              cod_charge: replacementCodAmount,
            },
          },
          result: "STARTED",
        },
      });
      await addEvent(tx, {
        exchangeRequestId: request.id,
        eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_STARTED",
        fromStatus: "NCM_CREATED",
        toStatus: "NCM_CREATED",
        actorRole: "SYSTEM",
        metadata: {
          returnOrderId: request.ncmReturnOrderId,
          replacementOrderId: request.ncmReplacementOrderId,
          replacementCodAmount,
          attemptNumber,
        },
        idempotencyKey: `${attempt.id}:STARTED`,
      });
      return {
        retryWaybillNormalization: true,
        request,
        attempt,
        redirectPayload,
        distributor,
        replacementCodAmount,
        allowReturnRedirect: !legacyReturnRedirectUncertain && !doNotRepeatRedirect("RETURN"),
        allowReplacementRedirect: !doNotRepeatRedirect("REPLACEMENT"),
      };
    }
    if (!["APPROVED", "NCM_REJECTED"].includes(request.status)) {
      throw fail("Only approved exchanges with a confirmed NCM rejection can be submitted.", "EXCHANGE_NOT_SUBMITTABLE", 409);
    }
    const ncmOrderId = Number(request.order.deliveryOrder?.ncmOrderId);
    if (!Number.isInteger(ncmOrderId) || ncmOrderId <= 0) {
      throw fail("The original delivery does not have a valid NCM order ID.", "NCM_ORDER_ID_MISSING", 409);
    }
    const assignment = await tx.orderAssignment.findUnique({
      where: { orderId: request.orderId },
      select: { distributorId: true },
    });
    const distributorId = getOriginalDeliveryDistributorId({
      deliveryOrder: request.order.deliveryOrder,
      storedDistributorId: request.distributorId || request.settlementDistributorId,
      assignment,
    });
    if (!distributorId) {
      throw fail("An assigned distributor is required for the NCM exchange return pickup.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const distributor = await tx.distributor.findUnique({
      where: { id: distributorId },
      select: NCM_DISTRIBUTOR_PICKUP_SELECT,
    });
    const pickupRedirectPayload = buildNcmDistributorPickupRedirectPayload({
      ncmOrderId,
      vendorReference: request.order.deliveryOrder?.vendorReference,
      distributor,
      codCharge: 0,
      useBusinessContact: true,
    });
    const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(tx, request);
    const previousStatus = request.status;
    const attemptedAt = new Date();
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, status: previousStatus },
      data: {
        status: "SUBMITTING",
        ncmSubmissionAttemptedAt: attemptedAt,
        ncmSubmissionError: null,
      },
    });
    if (claimed.count !== 1) throw fail("Another NCM submission is already in progress.", "EXCHANGE_SUBMISSION_CONFLICT", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: { exchangeRequestId: request.id, operation: "CREATE_EXCHANGE" },
    }) + 1;
    const requestJson = {
      createExchange: { pk: ncmOrderId },
      returnPickupRedirect: {
        name: pickupRedirectPayload.name,
        phone: pickupRedirectPayload.phone,
        address: pickupRedirectPayload.address,
        vendorOrderid: pickupRedirectPayload.vendorOrderid,
        cod_charge: 0,
      },
      replacementCodCharge: replacementCodAmount,
    };
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        exchangeRequestId: request.id,
        operation: "CREATE_EXCHANGE",
        idempotencyKey: `EXCHANGE:${request.id}:CREATE_EXCHANGE:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v2/vendor/order/exchange-create -> /api/v2/vendor/order/redirect",
        requestJson,
        result: "STARTED",
      },
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_SUBMISSION_STARTED",
      fromStatus: previousStatus,
      toStatus: "SUBMITTING",
      actorRole: "SYSTEM",
      metadata: {
        attemptNumber,
        ncmOrderId,
        distributorId,
        returnPickupAddressRedirectRequested: true,
      },
      idempotencyKey: `EXCHANGE:${request.id}:SUBMISSION:${attemptNumber}`,
    });
    return { request: updated, ncmOrderId, attempt, pickupRedirectPayload, distributor, distributorId, replacementCodAmount };
  }, { isolationLevel: "Serializable" });

  if (submission.retryWaybillNormalization) {
    try {
      const normalizedWaybills = await normalizeNcmExchangeWaybills({
        returnOrderId: submission.request.ncmReturnOrderId,
        replacementOrderId: submission.request.ncmReplacementOrderId,
        vendorReference: submission.redirectPayload.vendorOrderid,
        distributor: submission.distributor,
        replacementRecipient: getNcmCustomerRecipient(submission.request.order),
        allowReturnRedirect: submission.allowReturnRedirect,
        allowReplacementRedirect: submission.allowReplacementRedirect,
      });
      return await prisma.$transaction(async (tx) => {
        const updated = await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: {
            ncmSubmissionError: null,
            ncmChargePayer: "MERCHANT",
            ncmReturnCharge: normalizedWaybills.returnCharge,
            ncmReplacementCharge: normalizedWaybills.replacementCharge,
            ncmTotalCharge: normalizedWaybills.totalCharge,
          },
        });
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "SUCCESS",
            httpStatus: normalizedWaybills.returnPickup.httpStatus || normalizedWaybills.replacementCod.httpStatus || null,
            responseJson: {
              returnPickupAddressRedirect: normalizedWaybills.returnPickup.data,
              returnPickupLabel: normalizedWaybills.returnPickup.verifiedLabel,
              replacementCodNormalization: normalizedWaybills.replacementCod.data,
              replacementLabel: normalizedWaybills.replacementCod.verifiedLabel,
              returnOrderDetail: normalizedWaybills.returnDetail.status === "fulfilled" ? normalizedWaybills.returnDetail.value.data : null,
              replacementOrderDetail: normalizedWaybills.replacementDetail.status === "fulfilled" ? normalizedWaybills.replacementDetail.value.data : null,
              returnOrderDetailError: normalizedWaybills.returnDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.returnDetail.reason) : null,
              replacementOrderDetailError: normalizedWaybills.replacementDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.replacementDetail.reason) : null,
            },
            finishedAt: new Date(),
          },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILLS_NORMALIZED",
          fromStatus: "NCM_CREATED",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          metadata: {
            returnOrderId: updated.ncmReturnOrderId,
            replacementOrderId: updated.ncmReplacementOrderId,
            returnCharge: updated.ncmReturnCharge,
            replacementCharge: updated.ncmReplacementCharge,
            totalCharge: updated.ncmTotalCharge,
          },
          idempotencyKey: `${submission.attempt.id}:SUCCESS`,
        });
        return updated;
      });
    } catch (error) {
      const errorPrefix = `${error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED"}:`;
      const errorMessage = `${errorPrefix} ${getNcmErrorMessage(error)}`;
      await prisma.$transaction(async (tx) => {
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "FAILED",
            httpStatus: error.httpStatus || null,
            responseJson: {
              response: error.response || null,
              attemptHistory: error.attemptHistory || [],
              normalizationError: {
                code: error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
                redirectAttempted: Boolean(error.redirectAttempted),
                redirectOutcome: error.redirectOutcome || null,
                waybillRole: error.waybillRole || null,
              },
              priorWaybillStates: error.priorWaybillStates || [],
            },
            errorCode: error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
            errorMessage,
            finishedAt: new Date(),
          },
        });
        await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: { ncmSubmissionError: errorMessage },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
          fromStatus: "NCM_CREATED",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          reason: errorMessage.slice(0, 2000),
          metadata: {
            returnOrderId: submission.request.ncmReturnOrderId,
            replacementOrderId: submission.request.ncmReplacementOrderId,
            errorCode: error.code || null,
          },
          idempotencyKey: `${submission.attempt.id}:FAILED`,
        });
      });
      throw error;
    }
  }

  let createdExchange = null;
  try {
    const response = await createExchangeOrder({
      pk: submission.ncmOrderId,
    });
    const rejection = getNcmResponseRejection(response.data);
    if (rejection) {
      throw Object.assign(new Error(rejection), {
        code: "NCM_RESPONSE_REJECTED",
        httpStatus: response.httpStatus,
        response: response.data,
      });
    }
    const returnOrderId = Number(response.data?.ven_order);
    const replacementOrderId = Number(response.data?.cust_order);
    if (!Number.isInteger(returnOrderId) || returnOrderId <= 0 || !Number.isInteger(replacementOrderId) || replacementOrderId <= 0) {
      throw Object.assign(new Error("NCM returned an invalid exchange response; verify the exchange in the NCM portal before retrying."), {
        code: "NCM_EXCHANGE_RESPONSE_UNKNOWN",
        httpStatus: response.httpStatus,
        response: response.data,
      });
    }
    createdExchange = { response, returnOrderId, replacementOrderId };

    const [returnDetailResult, replacementDetailResult] = await Promise.allSettled([
      getOrder(returnOrderId),
      getOrder(replacementOrderId),
    ]);
    const returnComment = buildExchangeNcmReturnComment(submission.request);
    const commentResult = await createOrderComment({ orderid: returnOrderId, comments: returnComment }).then(
      (result) => ({ status: "fulfilled", data: result.data, attemptHistory: result.attemptHistory || [] }),
      (error) => ({ status: "rejected", error: getNcmErrorMessage(error), response: error.response || null, attemptHistory: error.attemptHistory || [] }),
    );
    const returnDetail = returnDetailResult.status === "fulfilled" ? returnDetailResult.value.data : null;
    const replacementDetail = replacementDetailResult.status === "fulfilled" ? replacementDetailResult.value.data : null;
    const returnCharge = extractNcmDeliveryCharge(returnDetail);
    const replacementCharge = extractNcmDeliveryCharge(replacementDetail);
    const totalCharge = (
      returnCharge !== null && replacementCharge !== null
        ? Number((returnCharge + replacementCharge).toFixed(2))
        : null
    );
    const auditResponse = {
      exchangeCreate: response.data,
      attemptHistory: response.attemptHistory || [],
      returnOrderDetail: returnDetail,
      replacementOrderDetail: replacementDetail,
      returnOrderComment: returnComment,
      returnOrderCommentResponse: commentResult.status === "fulfilled" ? commentResult.data : null,
      returnOrderCommentError: commentResult.status === "rejected" ? commentResult.error : null,
      returnOrderCommentAttemptHistory: commentResult.attemptHistory,
      returnOrderDetailError: returnDetailResult.status === "rejected" ? getNcmErrorMessage(returnDetailResult.reason) : null,
      replacementOrderDetailError: replacementDetailResult.status === "rejected" ? getNcmErrorMessage(replacementDetailResult.reason) : null,
    };
    createdExchange = {
      ...createdExchange,
      returnCharge,
      replacementCharge,
      totalCharge,
      auditResponse,
    };
    const normalizedWaybills = await normalizeNcmExchangeWaybills({
      returnOrderId,
      replacementOrderId,
      replacementCodAmount: submission.replacementCodAmount,
      vendorReference: submission.pickupRedirectPayload.vendorOrderid,
      distributor: submission.distributor,
      replacementRecipient: getNcmCustomerRecipient(submission.request.order),
      initialReturnDetailResult: returnDetailResult,
      initialReplacementDetailResult: replacementDetailResult,
    });
    const replacementVerification = compareNcmReplacementItems(
      submission.request.replacementItems,
      normalizedWaybills.replacementDetail.status === "fulfilled"
        ? normalizedWaybills.replacementDetail.value.data
        : null,
    );
    const verificationStatus = replacementVerification.result === "MATCH"
      ? "VERIFIED"
      : replacementVerification.result === "MISMATCH"
        ? "MISMATCH"
        : "NEEDS_ADMIN_REVIEW";
    const verificationMessage = verificationStatus === "MISMATCH"
      ? "NCM replacement items differ from the approved replacement plan. Hold fulfillment and resolve with NCM."
      : "NCM replacement item details were unavailable. Admin verification is required before fulfillment can be recorded.";
    const completedAuditResponse = {
      ...auditResponse,
      returnPickupAddressRedirect: normalizedWaybills.returnPickup.data,
      returnPickupLabel: normalizedWaybills.returnPickup.verifiedLabel,
      replacementCodNormalization: normalizedWaybills.replacementCod.data,
      replacementLabel: normalizedWaybills.replacementCod.verifiedLabel,
      returnOrderDetailAfterNormalization: normalizedWaybills.returnDetail.status === "fulfilled" ? normalizedWaybills.returnDetail.value.data : null,
      replacementOrderDetailAfterNormalization: normalizedWaybills.replacementDetail.status === "fulfilled" ? normalizedWaybills.replacementDetail.value.data : null,
      returnOrderDetailAfterNormalizationError: normalizedWaybills.returnDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.returnDetail.reason) : null,
      replacementOrderDetailAfterNormalizationError: normalizedWaybills.replacementDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.replacementDetail.reason) : null,
      replacementItemVerification: replacementVerification,
    };
    createdExchange = {
      ...createdExchange,
      returnCharge: normalizedWaybills.returnCharge,
      replacementCharge: normalizedWaybills.replacementCharge,
      totalCharge: normalizedWaybills.totalCharge,
      replacementVerificationStatus: verificationStatus,
      auditResponse: completedAuditResponse,
    };
    return await prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "SUBMITTING") return current;
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: {
          status: "NCM_CREATED",
          ncmReturnOrderId: returnOrderId,
          ncmReplacementOrderId: replacementOrderId,
          returnPickupStatus: "AWAITING_PICKUP",
          replacementStatus: "CREATED",
          ncmReplacementVerificationStatus: verificationStatus,
          ncmReturnCharge: normalizedWaybills.returnCharge,
          ncmReplacementCharge: normalizedWaybills.replacementCharge,
          ncmTotalCharge: normalizedWaybills.totalCharge,
          ncmChargePayer: "MERCHANT",
          ncmSubmissionError: verificationStatus === "VERIFIED"
            ? null
            : verificationMessage,
        },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: submission.attempt.id },
        data: { result: "SUCCESS", httpStatus: response.httpStatus, responseJson: completedAuditResponse, finishedAt: new Date() },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_CREATED",
        fromStatus: "SUBMITTING",
        toStatus: "NCM_CREATED",
        metadata: { returnOrderId, replacementOrderId, returnCharge: updated.ncmReturnCharge, replacementCharge: updated.ncmReplacementCharge, totalCharge: updated.ncmTotalCharge, ncmResponse: response.data },
        idempotencyKey: `EXCHANGE:${requestId}:NCM_CREATED`,
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: verificationStatus === "VERIFIED"
          ? "NCM_REPLACEMENT_VARIANT_VERIFIED"
          : "NCM_REPLACEMENT_VARIANT_REVIEW_REQUIRED",
        fromStatus: "NCM_CREATED",
        toStatus: "NCM_CREATED",
        actorRole: "SYSTEM",
        reason: verificationMessage,
        metadata: replacementVerification,
        idempotencyKey: `EXCHANGE:${requestId}:NCM_REPLACEMENT_VARIANT:${verificationStatus}`,
      });
      return updated;
    });
  } catch (error) {
    if (createdExchange) {
      const normalizationErrorCode = String(error.code || "").startsWith("NCM_")
        ? error.code
        : "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED";
      const errorMessage = `${normalizationErrorCode}: ${getNcmErrorMessage(error)}`;
      const updated = await prisma.$transaction(async (tx) => {
        const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
        if (!current || current.status !== "SUBMITTING") return current;
        const saved = await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: {
            status: "NCM_CREATED",
            ncmReturnOrderId: createdExchange.returnOrderId,
            ncmReplacementOrderId: createdExchange.replacementOrderId,
            returnPickupStatus: "AWAITING_PICKUP",
            replacementStatus: "CREATED",
            ncmReturnCharge: createdExchange.returnCharge,
            ncmReplacementCharge: createdExchange.replacementCharge,
            ncmTotalCharge: createdExchange.totalCharge,
            ncmChargePayer: "MERCHANT",
            ncmSubmissionError: errorMessage,
          },
        });
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "NORMALIZATION_FAILED",
            httpStatus: error.httpStatus || null,
            responseJson: {
              ...createdExchange.auditResponse,
              normalizationErrorResponse: error.response || null,
              normalizationAttemptHistory: error.attemptHistory || [],
              normalizationError: {
                code: normalizationErrorCode,
                redirectAttempted: Boolean(error.redirectAttempted),
                redirectOutcome: error.redirectOutcome || null,
                waybillRole: error.waybillRole || null,
              },
              priorWaybillStates: error.priorWaybillStates || [],
            },
            errorCode: normalizationErrorCode,
            errorMessage,
            finishedAt: new Date(),
          },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
          fromStatus: "SUBMITTING",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          reason: errorMessage.slice(0, 2000),
          metadata: {
            returnOrderId: createdExchange.returnOrderId,
            replacementOrderId: createdExchange.replacementOrderId,
            errorCode: normalizationErrorCode,
          },
          idempotencyKey: `${submission.attempt.id}:WAYBILL_NORMALIZATION_FAILED`,
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_CREATED",
          fromStatus: "SUBMITTING",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          metadata: {
            returnOrderId: createdExchange.returnOrderId,
            replacementOrderId: createdExchange.replacementOrderId,
            waybillNormalizationPending: true,
          },
          idempotencyKey: `EXCHANGE:${requestId}:NCM_CREATED`,
        });
        return saved;
      }, { isolationLevel: "Serializable" });
      throw Object.assign(new Error(errorMessage), {
        code: normalizationErrorCode,
        statusCode: error.statusCode || 502,
        request: updated,
      });
    }
    const explicitRejection = error.code === "NCM_RESPONSE_REJECTED" || /^NCM_HTTP_4\d\d$/.test(String(error.code || ""));
    const nextStatus = explicitRejection ? "NCM_REJECTED" : "NCM_SUBMISSION_UNKNOWN";
    const errorMessage = getNcmErrorMessage(error);
    return prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "SUBMITTING") return current;
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: { status: nextStatus, ncmSubmissionError: errorMessage },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: submission.attempt.id },
        data: {
          result: explicitRejection ? "FAILED" : "UNKNOWN",
          httpStatus: error.httpStatus || null,
          responseJson: { response: error.response || null, attemptHistory: error.attemptHistory || [] },
          errorCode: error.code || "NCM_EXCHANGE_FAILED",
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: nextStatus,
        fromStatus: "SUBMITTING",
        toStatus: nextStatus,
        reason: errorMessage.slice(0, 2000),
        metadata: { httpStatus: error.httpStatus || null, errorCode: error.code || null, response: error.response || null },
        idempotencyKey: `EXCHANGE:${requestId}:${nextStatus}:${current.ncmSubmissionAttemptedAt?.getTime() || Date.now()}`,
      });
      return updated;
    });
  }
};

export const registerNcmExchangeWaybills = async ({
  requestId,
  adminId,
  ncmReturnOrderId,
  ncmReplacementOrderId,
  returnPickupMode,
  replacementItemsVerified = false,
  reason,
  allowUnknownOutcome = false,
}) => {
  const returnId = Number(ncmReturnOrderId);
  const replacementId = Number(ncmReplacementOrderId);
  const normalizedPickupMode = String(returnPickupMode || "").trim().toUpperCase();
  const registrationReason = String(reason || "").trim();
  if (
    !requestId ||
    !Number.isSafeInteger(returnId) ||
    returnId <= 0 ||
    !Number.isSafeInteger(replacementId) ||
    replacementId <= 0 ||
    returnId === replacementId ||
    !["CUSTOMER_DOOR_PICKUP", "CUSTOMER_DROPOFF_AT_BRANCH"].includes(normalizedPickupMode) ||
    registrationReason.length < 5
  ) {
    throw fail("Enter separate NCM waybill IDs, choose the customer-origin mode, and explain what was verified.", "INVALID_NCM_EXCHANGE_IDS");
  }

  const registration = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    const allowedStatuses = allowUnknownOutcome
      ? ["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"]
      : ["NCM_REJECTED", "NCM_MANUAL_REQUIRED"];
    const staleVerification = request.status === "NCM_WAYBILLS_VERIFYING" &&
      Date.now() - request.updatedAt.getTime() >= 120000;
    if (!allowedStatuses.includes(request.status) && !staleVerification) {
      throw fail(
        allowUnknownOutcome
          ? "Only an exchange with an unknown NCM result can be resolved with waybill IDs."
          : "Manual waybill registration is available only after NCM confirms that automatic exchange creation was rejected.",
        allowUnknownOutcome ? "EXCHANGE_NOT_UNKNOWN" : "EXCHANGE_NOT_MANUALLY_REGISTERABLE",
        409,
      );
    }
    const priceDifference = new Prisma.Decimal(String(request.priceDifference || 0)).toDecimalPlaces(2);
    if (request.deliveryRoute === "NCM" && priceDifference.isNegative()) {
      const verifiedRefund = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType: "EXCHANGE_DOWNGRADE_REFUND",
          status: "VERIFIED",
          amount: priceDifference.abs(),
        },
        select: { id: true },
      });
      if (!verifiedRefund) {
        throw fail(
          "The exact distributor downgrade refund must be verified before registering NCM exchange waybills.",
          "EXCHANGE_PAYMENT_NOT_VERIFIED",
          409,
        );
      }
    }
    if (
      request.status === "SUBMITTING" &&
      request.ncmSubmissionAttemptedAt &&
      Date.now() - request.ncmSubmissionAttemptedAt.getTime() < 120000
    ) {
      throw fail("The NCM exchange request may still be in progress. Wait two minutes before resolving it manually.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    if (request.ncmReturnOrderId || request.ncmReplacementOrderId) {
      throw fail("NCM waybill IDs are already recorded for this exchange.", "EXCHANGE_NCM_IDS_ALREADY_REGISTERED", 409);
    }
    const originalNcmOrderId = Number(request.order?.deliveryOrder?.ncmOrderId);
    if (
      !Number.isSafeInteger(originalNcmOrderId) ||
      originalNcmOrderId <= 0 ||
      returnId === originalNcmOrderId ||
      replacementId === originalNcmOrderId
    ) {
      throw fail("The original delivery must have a valid NCM ID distinct from both exchange waybills.", "NCM_ORDER_ID_MISSING", 409);
    }

    const priorVerification = staleVerification
      ? await tx.returnExchangeNcmAttempt.findFirst({
        where: { exchangeRequestId: request.id, operation: "REGISTER_EXCHANGE_WAYBILLS" },
        orderBy: { startedAt: "desc" },
        select: { requestJson: true },
      })
      : null;
    const previousStatus = staleVerification
      ? priorVerification?.requestJson?.previousStatus || "NCM_REJECTED"
      : request.status === "SUBMITTING" ? "NCM_SUBMISSION_UNKNOWN" : request.status;
    const [existingExchange, existingReturn, existingShipment, existingDelivery] = await Promise.all([
      tx.orderExchangeRequest.findFirst({
        where: {
          id: { not: request.id },
          OR: [
            { ncmReturnOrderId: { in: [returnId, replacementId] } },
            { ncmReplacementOrderId: { in: [returnId, replacementId] } },
          ],
        },
        select: { id: true },
      }),
      tx.customerReturn.findFirst({
        where: { ncmReturnOrderId: { in: [returnId, replacementId] } },
        select: { id: true },
      }),
      tx.stockTransferShipment.findFirst({
        where: { ncmOrderId: { in: [String(returnId), String(replacementId)] } },
        select: { id: true },
      }),
      tx.deliveryOrder.findFirst({
        where: { ncmOrderId: { in: [returnId, replacementId] } },
        select: { id: true },
      }),
    ]);
    if (existingExchange || existingReturn || existingShipment || existingDelivery) {
      throw fail("One of these NCM waybill IDs is already linked to another delivery, return, or shipment.", "NCM_EXCHANGE_ORDER_ID_CONFLICT", 409);
    }

    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, status: request.status, ncmReturnOrderId: null, ncmReplacementOrderId: null },
      data: { status: "NCM_WAYBILLS_VERIFYING" },
    });
    if (claimed.count !== 1) throw fail("This NCM exchange outcome is already being resolved.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: { exchangeRequestId: request.id, operation: "REGISTER_EXCHANGE_WAYBILLS" },
    }) + 1;
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        exchangeRequestId: request.id,
        operation: "REGISTER_EXCHANGE_WAYBILLS",
        idempotencyKey: `EXCHANGE:${request.id}:REGISTER_EXCHANGE_WAYBILLS:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v2/vendor/order/label/<return-waybill> and /api/v2/vendor/order/label/<replacement-waybill>",
        requestJson: {
          returnOrderId: returnId,
          replacementOrderId: replacementId,
          returnPickupMode: normalizedPickupMode,
          reason: registrationReason,
          source: allowUnknownOutcome ? "UNKNOWN_OUTCOME_RESOLUTION" : "MANUAL_AFTER_CONFIRMED_REJECTION",
          previousStatus,
        },
        result: "STARTED",
      },
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_EXCHANGE_WAYBILL_VERIFICATION_STARTED",
      fromStatus: request.status,
      toStatus: "NCM_WAYBILLS_VERIFYING",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: registrationReason,
      metadata: { returnOrderId: returnId, replacementOrderId: replacementId },
      idempotencyKey: `${attempt.id}:STARTED`,
    });
    return {
      request,
      attempt,
      previousStatus,
      originalNcmOrderId,
    };
  }, { isolationLevel: "Serializable" });

  try {
    const assignment = await prisma.orderAssignment.findUnique({
      where: { orderId: registration.request.orderId },
      select: { distributorId: true },
    });
    const distributorId = getOriginalDeliveryDistributorId({
      deliveryOrder: registration.request.order.deliveryOrder,
      storedDistributorId: registration.request.distributorId || registration.request.settlementDistributorId,
      assignment,
    });
    if (!distributorId) {
      throw fail("The original delivery distributor is required to verify the exchange return label.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const distributor = await prisma.distributor.findUnique({
      where: { id: distributorId },
      select: NCM_DISTRIBUTOR_PICKUP_SELECT,
    });
    if (!distributor) {
      throw fail("The original delivery distributor profile is unavailable.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const returnPickup = await redirectNcmReturnPickup({
      ncmOrderId: returnId,
      vendorReference: registration.request.order.deliveryOrder?.vendorReference,
      distributor,
      codCharge: 0,
      useBusinessContact: true,
      allowRedirect: false,
    });
    const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(prisma, registration.request);
    const replacementCod = await ensureNcmExchangeReplacementCod({
      ncmOrderId: replacementId,
      expectedCod: replacementCodAmount,
      expectedRecipient: getNcmCustomerRecipient(registration.request.order),
      allowRedirect: false,
    });
    const [returnDetail, replacementDetail] = await Promise.allSettled([
      getOrder(returnId),
      getOrder(replacementId),
    ]);
    const replacementVerification = compareNcmReplacementItems(
      registration.request.replacementItems,
      replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null,
    );
    if (replacementVerification.result === "MISMATCH") {
      throw fail("The NCM replacement waybill does not match the approved product, variant, or quantity.", "NCM_REPLACEMENT_ITEMS_MISMATCH", 409);
    }
    if (replacementVerification.result === "UNVERIFIABLE" && !replacementItemsVerified) {
      throw fail("The NCM order details do not expose replacement items. Confirm in the NCM portal that the replacement matches the approved plan.", "NCM_REPLACEMENT_ITEMS_UNVERIFIED", 409);
    }
    const returnCharge = returnDetail.status === "fulfilled"
      ? extractNcmDeliveryCharge(returnDetail.value.data)
      : null;
    const replacementCharge = replacementDetail.status === "fulfilled"
      ? extractNcmDeliveryCharge(replacementDetail.value.data)
      : null;
    const totalCharge = returnCharge !== null && replacementCharge !== null
      ? Number((returnCharge + replacementCharge).toFixed(2))
      : null;

    return await prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "NCM_WAYBILLS_VERIFYING") {
        throw fail("The exchange changed while its NCM waybills were being verified.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
      }
      const [existingExchange, existingReturn, existingShipment, existingDelivery] = await Promise.all([
        tx.orderExchangeRequest.findFirst({
          where: {
            id: { not: requestId },
            OR: [
              { ncmReturnOrderId: { in: [returnId, replacementId] } },
              { ncmReplacementOrderId: { in: [returnId, replacementId] } },
            ],
          },
          select: { id: true },
        }),
        tx.customerReturn.findFirst({
          where: { ncmReturnOrderId: { in: [returnId, replacementId] } },
          select: { id: true },
        }),
        tx.stockTransferShipment.findFirst({
          where: { ncmOrderId: { in: [String(returnId), String(replacementId)] } },
          select: { id: true },
        }),
        tx.deliveryOrder.findFirst({
          where: { ncmOrderId: { in: [returnId, replacementId] } },
          select: { id: true },
        }),
      ]);
      if (existingExchange || existingReturn || existingShipment || existingDelivery) {
        throw fail("One of these NCM waybill IDs is already linked to another delivery, return, or shipment.", "NCM_EXCHANGE_ORDER_ID_CONFLICT", 409);
      }
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: {
          status: "NCM_CREATED",
          ncmReturnOrderId: returnId,
          ncmReplacementOrderId: replacementId,
          returnPickupStatus: "AWAITING_PICKUP",
          replacementStatus: "CREATED",
          ncmReplacementVerificationStatus: "VERIFIED",
          ncmReturnCharge: returnCharge,
          ncmReplacementCharge: replacementCharge,
          ncmTotalCharge: totalCharge,
          ncmChargePayer: "MERCHANT",
          ncmSubmissionError: null,
        },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: registration.attempt.id },
        data: {
          result: "SUCCESS",
          responseJson: {
            returnPickupLabel: returnPickup.verifiedLabel,
            replacementLabel: replacementCod.verifiedLabel,
            returnOrderDetail: returnDetail.status === "fulfilled" ? returnDetail.value.data : null,
            replacementOrderDetail: replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null,
            returnOrderDetailError: returnDetail.status === "rejected" ? getNcmErrorMessage(returnDetail.reason) : null,
            replacementOrderDetailError: replacementDetail.status === "rejected" ? getNcmErrorMessage(replacementDetail.reason) : null,
            replacementItemVerification: {
              ...replacementVerification,
              verificationSource: replacementVerification.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
            },
          },
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_WAYBILLS_REGISTERED",
        fromStatus: "NCM_WAYBILLS_VERIFYING",
        toStatus: "NCM_CREATED",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: registrationReason,
        metadata: {
          returnOrderId: returnId,
          replacementOrderId: replacementId,
          returnPickupMode: normalizedPickupMode,
          distributorId,
          returnAddressVerified: true,
          returnCodCharge: 0,
          returnPickupOriginAttestedByAdmin: true,
          replacementCodAmount,
          replacementRecipientVerified: true,
          replacementItemsVerified: true,
          replacementVerificationSource: replacementVerification.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
          returnCharge,
          replacementCharge,
          totalCharge,
          originalNcmOrderId: registration.originalNcmOrderId,
          manualRegistration: true,
        },
        idempotencyKey: `${registration.attempt.id}:SUCCESS`,
      });
      return updated;
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    const errorMessage = `${error.code || "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED"}: ${getNcmErrorMessage(error)}`;
    await prisma.$transaction(async (tx) => {
      await tx.orderExchangeRequest.updateMany({
        where: { id: requestId, status: "NCM_WAYBILLS_VERIFYING" },
        data: { status: registration.previousStatus, ncmSubmissionError: errorMessage },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: registration.attempt.id },
        data: {
          result: "FAILED",
          httpStatus: error.httpStatus || null,
          responseJson: error.response || null,
          errorCode: error.code || "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED",
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED",
        fromStatus: "NCM_WAYBILLS_VERIFYING",
        toStatus: registration.previousStatus,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: errorMessage.slice(0, 2000),
        metadata: { returnOrderId: returnId, replacementOrderId: replacementId },
        idempotencyKey: `${registration.attempt.id}:FAILED`,
      });
    });
    throw error;
  }
};

export const verifyNcmExchangeReplacementItems = async ({
  requestId,
  adminId,
  reason,
  verifiedInNcmPortal = false,
}) => {
  const verificationReason = String(reason || "").trim();
  if (!requestId || verificationReason.length < 5) {
    throw fail("Record how the replacement waybill was verified.", "NCM_REPLACEMENT_VERIFICATION_REASON_REQUIRED");
  }
  const request = await prisma.orderExchangeRequest.findUnique({
    where: { id: requestId },
    include: { order: true },
  });
  if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
  if (
    request.deliveryRoute !== "NCM" ||
    !request.ncmReplacementOrderId ||
    !["NCM_CREATED", "IN_PROGRESS", "RETURN_PICKUP_COMPLETE", "RETURN_RECEIVED", "INSPECTED"].includes(request.status)
  ) {
    throw fail("Only an active NCM exchange with a replacement waybill can be verified.", "NCM_REPLACEMENT_NOT_VERIFIABLE", 409);
  }
  if (request.ncmReplacementVerificationStatus === "VERIFIED") {
    return { request, duplicate: true };
  }

  const response = await getOrder(request.ncmReplacementOrderId);
  const comparison = compareNcmReplacementItems(
    request.replacementItems,
    response.data,
  );
  if (comparison.result === "MISMATCH") {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.orderExchangeRequest.updateMany({
        where: {
          id: request.id,
          OR: [
            { ncmReplacementVerificationStatus: null },
            { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
          ],
        },
        data: { ncmReplacementVerificationStatus: "MISMATCH" },
      });
      if (changed.count) {
        await addEvent(tx, {
          exchangeRequestId: request.id,
          eventType: "NCM_REPLACEMENT_VARIANT_MISMATCH",
          fromStatus: request.status,
          toStatus: request.status,
          actorId: adminId,
          actorRole: "ADMIN",
          reason: verificationReason,
          metadata: { replacementOrderId: request.ncmReplacementOrderId, comparison },
          idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:MISMATCH:${request.ncmReplacementOrderId}:${randomUUID()}`,
        });
      }
    });
    throw fail("The NCM replacement waybill does not match the approved product, variant, or quantity.", "NCM_REPLACEMENT_ITEMS_MISMATCH", 409);
  }
  if (comparison.result === "UNVERIFIABLE" && !verifiedInNcmPortal) {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.orderExchangeRequest.updateMany({
        where: {
          id: request.id,
          OR: [
            { ncmReplacementVerificationStatus: null },
            { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
          ],
        },
        data: { ncmReplacementVerificationStatus: "NEEDS_ADMIN_REVIEW" },
      });
      if (changed.count) {
        await addEvent(tx, {
          exchangeRequestId: request.id,
          eventType: "NCM_REPLACEMENT_VARIANT_UNVERIFIABLE",
          fromStatus: request.status,
          toStatus: request.status,
          actorId: adminId,
          actorRole: "ADMIN",
          reason: verificationReason,
          metadata: { replacementOrderId: request.ncmReplacementOrderId, comparison },
          idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:UNVERIFIABLE:${request.ncmReplacementOrderId}:${randomUUID()}`,
        });
      }
    });
    throw fail("The NCM order details do not expose replacement items. Confirm the product, variant, and quantity in the NCM portal.", "NCM_REPLACEMENT_ITEMS_UNVERIFIED", 409);
  }

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: request.id,
        status: { in: ["NCM_CREATED", "IN_PROGRESS", "RETURN_PICKUP_COMPLETE", "RETURN_RECEIVED", "INSPECTED"] },
        OR: [
          { ncmReplacementVerificationStatus: null },
          { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
        ],
      },
      data: { ncmReplacementVerificationStatus: "VERIFIED", ncmSubmissionError: null },
    });
    if (claimed.count !== 1) {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
      if (current?.ncmReplacementVerificationStatus === "VERIFIED") return { request: current, duplicate: true };
      throw fail("The NCM exchange changed while its replacement was being verified.", "NCM_REPLACEMENT_VERIFICATION_CONFLICT", 409);
    }
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_REPLACEMENT_VARIANT_VERIFIED",
      fromStatus: request.status,
      toStatus: request.status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: verificationReason,
      metadata: {
        replacementOrderId: request.ncmReplacementOrderId,
        comparison,
        verificationSource: comparison.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
      },
      idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:VERIFIED`,
    });
    return { request: updated, duplicate: false };
  }, { isolationLevel: "Serializable" });
};

export const resolveUnknownExchangeSubmission = async ({ requestId, adminId, outcome, ncmReturnOrderId, ncmReplacementOrderId, returnPickupMode, reason }) => {
  const resolution = String(outcome || "").trim().toUpperCase();
  const resolutionReason = String(reason || "").trim();
  if (!requestId || !["FOUND", "NOT_CREATED"].includes(resolution) || resolutionReason.length < 5) {
    throw fail("Choose the verified NCM outcome and provide investigation notes.", "INVALID_NCM_RESOLUTION");
  }
  if (resolution === "FOUND") {
    return registerNcmExchangeWaybills({
      requestId,
      adminId,
      ncmReturnOrderId,
      ncmReplacementOrderId,
      returnPickupMode,
      reason: resolutionReason,
      allowUnknownOutcome: true,
    });
  }
  return prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (!["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"].includes(request.status)) {
      throw fail("Only an exchange with an unknown NCM result can be resolved here.", "EXCHANGE_NOT_UNKNOWN", 409);
    }
    if (request.status === "SUBMITTING" && request.ncmSubmissionAttemptedAt && Date.now() - request.ncmSubmissionAttemptedAt.getTime() < 120000) {
      throw fail("The NCM exchange request may still be in progress. Wait two minutes before resolving it manually.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    if (
      request.deliveryRoute === "NCM" &&
      new Prisma.Decimal(String(request.priceDifference || 0)).isNegative()
    ) {
      const verifiedRefund = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType: "EXCHANGE_DOWNGRADE_REFUND",
          status: "VERIFIED",
          amount: new Prisma.Decimal(String(request.priceDifference)).abs(),
        },
        select: { id: true },
      });
      if (!verifiedRefund) {
        throw fail("The exact distributor downgrade refund must be verified before creating NCM exchange waybills.", "EXCHANGE_PAYMENT_NOT_VERIFIED", 409);
      }
    }

    const nextStatus = "NCM_REJECTED";
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, status: request.status },
      data: {
        status: nextStatus,
        ncmSubmissionError: resolutionReason,
      },
    });
    if (claimed.count !== 1) throw fail("This NCM result was already resolved.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_OUTCOME_CONFIRMED_NOT_CREATED",
      fromStatus: request.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: resolutionReason,
      idempotencyKey: `EXCHANGE:${request.id}:NCM_RESOLUTION:${request.ncmSubmissionAttemptedAt?.getTime() || request.updatedAt.getTime()}`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

export const mapExchangeNcmStatus = (status, event) => {
  const value = normalized(status || event).replace(/[_-]+/g, " ");
  if (["pickup complete", "pickup completed"].includes(value)) return "PICKUP_COMPLETE";
  if (["returned", "returned to vendor", "sent to vendor"].includes(value)) return "DELIVERED_TO_VENDOR";
  if (["delivered", "delivery complete", "delivery completed"].includes(value)) return "DELIVERED";
  if (["sent for pickup", "pickup order created", "drop off order created"].includes(value)) return "PICKUP_PENDING";
  if (["sent for delivery", "dispatched", "arrived", "out for delivery"].includes(value)) return "IN_TRANSIT";
  return String(status || event || "UNKNOWN").slice(0, 64);
};

const ncmStatusRank = (status) => ({
  CREATED: 0,
  AWAITING_PICKUP: 0,
  PICKUP_PENDING: 1,
  PICKUP_COMPLETE: 2,
  IN_TRANSIT: 3,
  DELIVERED: 4,
  DELIVERED_TO_VENDOR: 5,
}[String(status || "").toUpperCase()] ?? -1);

export const isExchangeReturnReceiptConfirmed = ({ mappedStatus, currentStatus }) => (
  mappedStatus === "DELIVERED_TO_VENDOR" ||
  (mappedStatus === "DELIVERED" && ncmStatusRank(currentStatus) >= ncmStatusRank("PICKUP_COMPLETE"))
);

export const applyExchangeNcmStatus = async ({
  ncmOrderId,
  status,
  event,
  timestamp,
  source = "NCM_WEBHOOK",
  postExchangeCod = postNcmExchangeCodReceivable,
}) => {
  const numericId = Number(ncmOrderId);
  if (!Number.isInteger(numericId) || numericId <= 0) return false;
  const request = await prisma.orderExchangeRequest.findFirst({
    where: { OR: [{ ncmReturnOrderId: numericId }, { ncmReplacementOrderId: numericId }] },
  });
  if (!request) return false;

  const isReturnLeg = request.ncmReturnOrderId === numericId;
  const happenedAt = timestamp && !Number.isNaN(new Date(timestamp).getTime()) ? new Date(timestamp) : new Date();
  if (request.ncmSubmissionAttemptedAt && happenedAt < request.ncmSubmissionAttemptedAt) return false;
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    if (!current) return null;
    const fromStatus = current.status;
    const currentLegStatus = isReturnLeg ? current.returnPickupStatus : current.replacementStatus;
    const mappedLegStatus = mapExchangeNcmStatus(status, event);
    if (
      !isReturnLeg &&
      mappedLegStatus === "DELIVERED" &&
      current.ncmReplacementVerificationStatus !== "VERIFIED"
    ) {
      await addEvent(tx, {
        exchangeRequestId: current.id,
        eventType: "NCM_REPLACEMENT_DELIVERY_HELD_UNVERIFIED",
        fromStatus: current.status,
        toStatus: current.status,
        actorRole: source,
        reason: "Carrier reports delivery, but the replacement item has not been verified against the approved plan.",
        metadata: {
          ncmOrderId: numericId,
          status,
          event,
          verificationStatus: current.ncmReplacementVerificationStatus,
          occurredAt: happenedAt.toISOString(),
        },
        idempotencyKey: `EXCHANGE_NCM_HELD:${numericId}:${timestamp || status || event || "NO_TIMESTAMP"}`,
      }).catch((error) => {
        if (error.code !== "P2002") throw error;
      });
      return current;
    }
    const returnReceiptConfirmed = isReturnLeg && isExchangeReturnReceiptConfirmed({
      mappedStatus: mappedLegStatus,
      currentStatus: currentLegStatus,
    });
    const requestedLegStatus = isReturnLeg
      ? mappedLegStatus === "DELIVERED"
        ? (returnReceiptConfirmed ? "DELIVERED_TO_VENDOR" : currentLegStatus)
        : mappedLegStatus
      : mappedLegStatus === "DELIVERED_TO_VENDOR"
        ? currentLegStatus
        : mappedLegStatus;
    const isStaleStatus = ncmStatusRank(requestedLegStatus) >= 0 && ncmStatusRank(currentLegStatus) > ncmStatusRank(requestedLegStatus);
    const appliedLegStatus = isStaleStatus ? currentLegStatus : requestedLegStatus;
    const patch = isReturnLeg
      ? {
          returnPickupStatus: appliedLegStatus,
          ...(appliedLegStatus === "PICKUP_COMPLETE" ? { returnPickupCompletedAt: current.returnPickupCompletedAt || happenedAt } : {}),
          ...(returnReceiptConfirmed ? { manufacturerReceivedAt: current.manufacturerReceivedAt || happenedAt } : {}),
        }
      : {
          replacementStatus: appliedLegStatus,
          ...(appliedLegStatus === "DELIVERED" ? { replacementDeliveredAt: current.replacementDeliveredAt || happenedAt } : {}),
        };

    const replacementJustDelivered = !isReturnLeg && appliedLegStatus === "DELIVERED" && !current.replacementDeliveredAt;
    if (replacementJustDelivered && current.replacementStockReservedAt && !current.replacementStockConsumedAt) {
      const replacementItems = parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items);
      await adjustReplacementInventory({ tx, manufacturerId: current.manufacturerId, items: replacementItems, direction: "consume" });
      for (const item of replacementItems) {
        const product = await tx.product.findUnique({ where: { id: item.productId }, select: { id: true, name: true, stockQuantity: true } });
        const updatedProduct = await syncProductStock(item.productId, { client: tx, throwOnError: true });
        if (product && updatedProduct) {
          await tx.stockLog.create({
            data: {
              productId: item.productId,
              productName: product.name,
              variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
              previousQty: product.stockQuantity,
              newQty: updatedProduct.stockQuantity,
              changeQty: -Number(item.quantity || 0),
              reason: `Exchange replacement delivered (${current.id.slice(0, 8)})`,
              orderId: current.orderId,
              source: "exchange",
            },
          });
        }
      }
      patch.replacementStockConsumedAt = happenedAt;
    }

    const returnReceivedAt = returnReceiptConfirmed
      ? current.manufacturerReceivedAt || happenedAt
      : current.manufacturerReceivedAt;
    const replacementDeliveredAt = !isReturnLeg && appliedLegStatus === "DELIVERED"
      ? current.replacementDeliveredAt || happenedAt
      : current.replacementDeliveredAt;
    let exchangeStatus = current.status;
    if (returnReceivedAt && replacementDeliveredAt && current.inspectionResult) exchangeStatus = "COMPLETED";
    else if (returnReceivedAt && current.inspectionResult) exchangeStatus = "INSPECTED";
    else if (returnReceivedAt) exchangeStatus = "RETURN_RECEIVED";
    else if (current.returnPickupCompletedAt || (isReturnLeg && appliedLegStatus === "PICKUP_COMPLETE")) exchangeStatus = "RETURN_PICKUP_COMPLETE";
    else if (["NCM_CREATED", "IN_PROGRESS"].includes(current.status)) exchangeStatus = "IN_PROGRESS";

    const result = await tx.orderExchangeRequest.update({
      where: { id: current.id },
      data: { ...patch, status: exchangeStatus, ...(exchangeStatus === "COMPLETED" ? { completedAt: current.completedAt || happenedAt } : {}) },
    });
    if (replacementJustDelivered) {
      await postExchangeCod({
        exchangeRequest: result,
        transactionDate: happenedAt,
        client: tx,
      });
    }
    if (exchangeStatus === "COMPLETED" && current.status !== "COMPLETED") {
      await postOrderExchangeAccounting({ exchangeRequest: result, client: tx });
      const logisticsPayable = await createReturnExchangeSettlementPayable(tx, result, "EXCHANGE");
      if (logisticsPayable) {
        await postReturnExchangeSettlementAccounting({
          operation: "EXCHANGE",
          requestId: result.id,
          payable: logisticsPayable,
          client: tx,
        });
      }
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: current.cardId,
        exchangeRequestId: current.id,
        reason: "EXCHANGE_COMPLETED",
      });
    }
    const eventKey = `EXCHANGE_NCM:${numericId}:${mappedLegStatus}:${timestamp || "NO_TIMESTAMP"}`;
    await addEvent(tx, {
      exchangeRequestId: current.id,
      eventType: `NCM_${isReturnLeg ? "RETURN" : "REPLACEMENT"}_${mappedLegStatus}`.slice(0, 64),
      fromStatus,
      toStatus: exchangeStatus,
      actorRole: source,
      metadata: { ncmOrderId: numericId, status, event, occurredAt: happenedAt.toISOString() },
      idempotencyKey: eventKey,
    }).catch((error) => {
      if (error.code !== "P2002") throw error;
    });

    if (exchangeStatus !== current.status) {
      if (current.customerId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: current.customerId,
          category: "CUSTOMER_EXCHANGE",
          title: "Exchange status update",
          message: `Your exchange request for order ${current.orderId} is now ${exchangeStatus.toLowerCase().replace(/_/g, " ")}.`,
          href: "/orders",
          entityType: "OrderExchangeRequest",
          entityId: current.id,
          dedupeKey: `CUSTOMER_EXCHANGE_STATUS:${current.id}:${exchangeStatus}`,
        });
      }
    }

    return result;
  }, { isolationLevel: "Serializable" });
  return Boolean(updated);
};

export const recordExchangeInspection = async ({ requestId, adminId, result, notes }) => {
  const inspectionResult = String(result || "").trim().toUpperCase();
  const inspectionNotes = String(notes || "").trim();
  const allowedResults = new Set(["RESTOCKABLE", "DAMAGED", "MISSING", "DISPUTED"]);
  if (!requestId || !allowedResults.has(inspectionResult)) {
    throw fail("Choose a valid inspection result.", "INVALID_EXCHANGE_INSPECTION");
  }
  if (["DAMAGED", "MISSING", "DISPUTED"].includes(inspectionResult) && inspectionNotes.length < 5) {
    throw fail("Add inspection notes for damaged, missing, or disputed items.", "EXCHANGE_INSPECTION_NOTES_REQUIRED");
  }

  const record = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (!request.manufacturerReceivedAt) {
      throw fail("The returned product must be received by the manufacturer before inspection.", "EXCHANGE_RETURN_NOT_RECEIVED", 409);
    }
    if (request.inspectedAt) throw fail("This exchange return has already been inspected.", "EXCHANGE_ALREADY_INSPECTED", 409);

    const nextStatus = request.replacementDeliveredAt ? "COMPLETED" : "INSPECTED";
    const inspectedAt = new Date();
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, inspectedAt: null, manufacturerReceivedAt: { not: null } },
      data: {
        status: nextStatus,
        inspectionResult,
        inspectionNotes: inspectionNotes || null,
        inspectedAt,
        ...(nextStatus === "COMPLETED" ? { completedAt: inspectedAt } : {}),
      },
    });
    if (claimed.count !== 1) throw fail("Another admin is already recording the inspection.", "EXCHANGE_INSPECTION_CONFLICT", 409);

    if (inspectionResult === "RESTOCKABLE") {
      if (!request.manufacturerId) throw fail("The exchange has no manufacturer record for inventory restocking.", "EXCHANGE_MANUFACTURER_MISSING", 409);
      for (const item of parseArray(request.items)) {
        const inventory = await tx.manufacturerInventory.findUnique({
          where: { manufacturerId_productId: { manufacturerId: request.manufacturerId, productId: item.productId } },
        });
        if (!inventory) throw fail(`Manufacturer inventory is missing for ${item.name || item.productId}.`, "EXCHANGE_INVENTORY_MISSING", 409);
        const productBefore = await tx.product.findUnique({ where: { id: item.productId }, select: { id: true, name: true, stockQuantity: true } });
        const variantsStock = parseArray(inventory.variantsStock);
        const hasVariants = variantsStock.length > 0;
        const nextVariants = hasVariants
          ? variantsStock.map((variant) => (
              normalized(variant.size || "Standard") === normalized(item.size || "Standard") &&
              normalized(variant.color || "Standard") === normalized(item.color || "Standard")
                ? { ...variant, quantity: Number(variant.quantity || 0) + Number(item.quantity || 0) }
                : variant
            ))
          : variantsStock;
        if (hasVariants && !nextVariants.some((variant) =>
          normalized(variant.size || "Standard") === normalized(item.size || "Standard") &&
          normalized(variant.color || "Standard") === normalized(item.color || "Standard")
        )) {
          throw fail(`Manufacturer inventory has no matching variant for ${item.name || item.productId}.`, "EXCHANGE_INVENTORY_VARIANT_MISSING", 409);
        }
        await tx.manufacturerInventory.update({
          where: { manufacturerId_productId: { manufacturerId: request.manufacturerId, productId: item.productId } },
          data: {
            quantity: { increment: Number(item.quantity || 0) },
            ...(hasVariants ? { variantsStock: nextVariants } : {}),
          },
        });
        const updatedProduct = await syncProductStock(item.productId, { client: tx, throwOnError: true });
        if (productBefore && updatedProduct) {
          await tx.stockLog.create({
            data: {
              productId: item.productId,
              productName: productBefore.name,
              variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
              previousQty: productBefore.stockQuantity,
              newQty: updatedProduct.stockQuantity,
              changeQty: Number(item.quantity || 0),
              reason: `Exchange return restocked (${request.id.slice(0, 8)})`,
              note: inspectionNotes || "Returned item passed manufacturer inspection.",
              source: "exchange_return",
              orderId: request.orderId,
            },
          });
        }
      }
    }

    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    if (nextStatus === "COMPLETED") {
      await postOrderExchangeAccounting({ exchangeRequest: updated, client: tx });
      const logisticsPayable = await createReturnExchangeSettlementPayable(tx, updated, "EXCHANGE");
      if (logisticsPayable) {
        await postReturnExchangeSettlementAccounting({
          operation: "EXCHANGE",
          requestId: updated.id,
          payable: logisticsPayable,
          client: tx,
        });
      }
    }
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "MANUFACTURER_RETURN_INSPECTED",
      fromStatus: request.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: inspectionNotes || inspectionResult,
      metadata: { inspectionResult, items: request.items },
      idempotencyKey: `EXCHANGE:${request.id}:INSPECTED`,
    });
    if (request.customerId) {
      await createCustomerOrderNotification(tx, {
        customerProfileId: request.customerId,
        category: "CUSTOMER_EXCHANGE",
        title: "Exchange status update",
        message: `Your exchange request for order ${request.orderId} is now ${nextStatus.toLowerCase()}.`,
        href: "/orders",
        entityType: "OrderExchangeRequest",
        entityId: request.id,
        dedupeKey: `CUSTOMER_EXCHANGE_STATUS:${request.id}:${nextStatus}`,
      });
    }
    return updated;
  }, { isolationLevel: "Serializable" });
  return record;
};

export const reconcileCustomerExchange = async (requestId) => {
  const request = await prisma.orderExchangeRequest.findUnique({ where: { id: requestId } });
  if (!request || !request.ncmReturnOrderId || !request.ncmReplacementOrderId) {
    throw fail("NCM exchange order IDs are not available for reconciliation.", "EXCHANGE_NCM_IDS_MISSING", 409);
  }
  const [returnStatuses, replacementStatuses] = await Promise.all([
    getOrderStatus(request.ncmReturnOrderId),
    getOrderStatus(request.ncmReplacementOrderId),
  ]);
  if (!Array.isArray(returnStatuses.data) || !Array.isArray(replacementStatuses.data)) {
    throw fail("NCM returned an invalid status-history response for this exchange.", "EXCHANGE_NCM_STATUS_INVALID", 502);
  }

  const histories = [
    { leg: "return", ncmOrderId: request.ncmReturnOrderId, entries: returnStatuses.data },
    { leg: "replacement", ncmOrderId: request.ncmReplacementOrderId, entries: replacementStatuses.data },
  ];
  let processedStatusCount = 0;
  let skippedStatusCount = 0;
  let totalStatusCount = 0;
  const latestNcmStatuses = {};

  for (const history of histories) {
    const entries = history.entries
      .map((item, index) => ({
        status: typeof item?.status === "string" ? item.status.trim() : "",
        event: typeof item?.event === "string" ? item.event.trim() : "",
        timestamp: item?.added_time,
        index,
        time: item?.added_time ? new Date(item.added_time).getTime() : Number.NaN,
      }))
      .sort((left, right) => {
        if (!Number.isFinite(left.time)) return Number.isFinite(right.time) ? 1 : left.index - right.index;
        if (!Number.isFinite(right.time)) return -1;
        return left.time - right.time || left.index - right.index;
      });
    totalStatusCount += entries.length;
    const latestEntry = [...entries].reverse().find(
      (item) => (item.status || item.event) && Number.isFinite(item.time),
    );
    latestNcmStatuses[history.leg] = latestEntry?.status || latestEntry?.event || null;

    for (const item of entries) {
      if (!(item.status || item.event) || !Number.isFinite(item.time)) {
        skippedStatusCount += 1;
        continue;
      }
      if (request.ncmSubmissionAttemptedAt && item.time < request.ncmSubmissionAttemptedAt.getTime()) {
        skippedStatusCount += 1;
        continue;
      }
      const applied = await applyExchangeNcmStatus({
        ncmOrderId: history.ncmOrderId,
        status: item.status,
        event: item.event,
        timestamp: item.timestamp,
        source: "NCM_POLL",
      });
      if (applied) processedStatusCount += 1;
      else skippedStatusCount += 1;
    }
  }

  const partial = skippedStatusCount > 0 || totalStatusCount === 0;
  return {
    request: await prisma.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { events: { orderBy: { occurredAt: "asc" } } },
    }),
    latestNcmStatuses,
    processedStatusCount,
    skippedStatusCount,
    partial,
    message: totalStatusCount === 0
      ? "NCM returned no status-history entries; no exchange state was changed."
      : partial
        ? `Reconciled ${processedStatusCount} of ${totalStatusCount} NCM status entries; ${skippedStatusCount} were missing usable status/timestamp data or were older than the exchange submission.`
        : `Reconciled ${processedStatusCount} NCM status entries.`,
  };
};