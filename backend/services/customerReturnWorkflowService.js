import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { validateCustomerReturnExchangeEvidence } from "../utils/customerReturnExchangeEvidence.js";
import {
  buildNcmCustomerPickupInstruction,
  createNcmVendorReference,
  createOrderOnce,
  extractNcmCharge,
  getNcmResponseRejection,
  getNcmErrorMessage,
  getShippingRate,
  normalizeNcmInstruction,
  getOrderStatus,
  getOrderLabel,
  getOrder,
  extractNcmDeliveryCharge,
} from "./ncmClient.js";
import { syncProductStock } from "./stockSyncService.js";
import {
  cancelUnpaidCustomerRefundPayable,
  postAdminCustomerRefundAccounting,
  reconcileNcmReturnRefundSubledgerFromJournal,
} from "./customerRefundAccountingService.js";
import { isSuccessfulNcmCustomerReturnPickupStatus } from "./ncmCustomerReturnRefundStatus.js";
import { applyCollaborationReturnAdjustments } from "./collaborationSalesService.js";
import { recordSystemAudit } from "./auditService.js";
import {
  getOriginalDeliveryDistributorId,
  isOrderDeliveredForReturnExchange,
  resolveReturnExchangeRoute,
} from "./returnExchangeRouting.js";
import {
  restoreMarketingCardRewardAfterReturnRejection,
  suspendMarketingCardRewardForReturn,
} from "./marketingCardRewardSuspensionService.js";
import { cancelUnfulfilledMarketingCardGiftForReturn } from "./giftService.js";
import { invalidateCustomerStatusCaches } from "./storefrontRedisCache.js";
import { reconcilePurchaseRewardsForOrderChange } from "./purchaseRewardService.js";
import {
  NCM_DISTRIBUTOR_PICKUP_SELECT,
} from "./ncmReturnPickupService.js";
import {
  createCustomerReturnStockTransfer,
  markCustomerReturnStockTransferDispatched,
  recordCustomerReturnStockTransferReceipt,
} from "./customerReturnStockTransferService.js";
import {
  createReturnExchangeSettlementPayable,
  postReturnExchangeSettlementAccounting,
  resolveReturnExchangeSettlementRate,
} from "./returnExchangeSettlementService.js";
import { resolveCustomerReturnVatRatePercent } from "./customerReturnVatService.js";
import { resolveOrderLineUnitCost, resolveReturnItemUnitCost } from "./returnUnitCostService.js";
import {
  allocateLineValueForQuantity,
  resolveOrderLineFinancialValues,
} from "./orderLinePricingService.js";
import {
  assertDistributorOrderScansComplete,
  includeScannedUnitIds,
} from "./distributorOrderScanService.js";
import { reconcileReturnedUnitsForOrder } from "./serializedUnitReturnReconciliationService.js";
import {
  createAdminPortalNotifications,
  createCustomerOrderNotification,
  createPortalNotificationForProfile,
} from "./portalNotificationService.js";
import {
  ACTIVE_EXCHANGE_CLAIM_STATES,
  ACTIVE_RETURN_CLAIM_STATES,
  getDeliveredExchangeReplacementItems,
  lockAndGetOrderReturnExchangeClaims,
} from "./returnExchangeClaims.js";
import { recordNcmStatusHistory } from "./ncmStatusHistoryService.js";
import {
  assertHubSaleReturnWithinWindow,
  isDistributorHubSale,
} from "./distributorHubSaleReturnPolicy.js";
import {
  assertCustomerReturnExchangeWindowOpen,
  hasAdminReturnExchangeWindowOverride,
  recordAdminReturnExchangeWindowOverride,
  snapshotReturnExchangeWindow,
} from "./productReturnExchangeWindow.js";

const ACTIVE_RETURN_STATES = ACTIVE_RETURN_CLAIM_STATES;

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

const parseObject = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const normalize = (value) => String(value || "").trim().toLowerCase();
const itemKey = (item) => [String(item.productId || ""), normalize(item.size), normalize(item.color)].join("|");
const claimItemKey = (item) => `${itemKey(item)}|${String(item.sourceExchangeRequestId || "")}`;
const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });
const NCM_RETURN_HANDOFF_METHODS = new Set(["DOORSTEP_PICKUP", "BRANCH_DROPOFF"]);
const runSerializable = (client, callback) => (
  typeof client.$transaction === "function"
    ? client.$transaction(callback, { isolationLevel: "Serializable" })
    : callback(client)
);

const normalizeNcmBranch = (value) => String(value || "").trim().toUpperCase();

export const enforceNcmReturnAdminReview = (autoApproval, deliveryRoute) => {
  if (deliveryRoute !== "NCM" || !autoApproval.shouldAutoApprove) return autoApproval;
  return {
    ...autoApproval,
    shouldAutoApprove: false,
    policyReason: autoApproval.reason,
    reason: "NCM returns require Admin approval and manual registration of NCM refund waybills.",
  };
};

export const buildCustomerReturnNcmOrderPayload = ({ returnRecord, orderAddress, distributor, handoffMethod }) => {
  if (!NCM_RETURN_HANDOFF_METHODS.has(handoffMethod)) {
    throw fail("Choose customer doorstep pickup or customer NCM branch drop-off.", "INVALID_NCM_RETURN_HANDOFF");
  }
  const originBranch = normalizeNcmBranch(orderAddress.ncmBranch || orderAddress.city || orderAddress.district);
  const destinationBranch = normalizeNcmBranch(distributor.ncmPickupBranch);
  const destinationAddress = String(distributor.pickupAddress || [
    distributor.street,
    distributor.address,
    distributor.city,
    distributor.district,
    distributor.province,
  ].filter(Boolean).join(", ")).trim();
  const recipientName = String(distributor.pickupContactName || distributor.name || "").trim();
  const recipientPhone = String(distributor.pickupContactPhone || distributor.phone || "").trim();
  const customerName = String(
    orderAddress.name ||
    [orderAddress.firstName, orderAddress.lastName].filter(Boolean).join(" ") ||
    returnRecord.customerName ||
    "",
  ).trim();
  const customerPhone = String(orderAddress.phone || returnRecord.customerPhone || "").trim();
  const customerAddress = [
    orderAddress.ncmCoveredArea,
    orderAddress.street || orderAddress.address,
    orderAddress.city,
    orderAddress.district,
  ].map((value) => String(value || "").trim()).filter(Boolean).join(", ");

  if (!originBranch || !destinationBranch) {
    throw fail("NCM origin and the distributor's verified destination branch are required for a return shipment.", "NCM_RETURN_BRANCH_REQUIRED", 409);
  }
  if (!recipientName || !recipientPhone || !destinationAddress) {
    throw fail("The original distributor needs a recipient name, phone, and delivery address before NCM booking.", "NCM_RETURN_DISTRIBUTOR_CONTACT_REQUIRED", 409);
  }
  if (!customerName || !customerPhone || (handoffMethod === "DOORSTEP_PICKUP" && !customerAddress)) {
    throw fail("Customer name, phone, and pickup address are required for NCM doorstep collection.", "NCM_RETURN_CUSTOMER_PICKUP_REQUIRED", 409);
  }

  const handoffInstruction = handoffMethod === "DOORSTEP_PICKUP"
    ? buildNcmCustomerPickupInstruction({
        name: customerName,
        phone: customerPhone,
        address: customerAddress,
      })
    : normalizeNcmInstruction(`Drop at NCM branch ${originBranch}. No COD.`);
  const itemSummary = parseArray(returnRecord.items)
    .map((item) => `${item.quantity} x ${item.name || "Returned item"}${item.size ? ` (${item.size})` : ""}`)
    .join(", ")
    .slice(0, 180);

  return {
    name: recipientName,
    phone: recipientPhone,
    phone2: "",
    cod_charge: "0",
    address: destinationAddress,
    fbranch: originBranch,
    branch: destinationBranch,
    package: `Customer return RMA ${returnRecord.id.slice(0, 8)}${itemSummary ? `: ${itemSummary}` : ""}`,
    package_type: "Box",
    handling: "Non-Fragile",
    vref_id: createNcmVendorReference("R", returnRecord.id),
    instruction: handoffInstruction,
    delivery_type: handoffMethod === "DOORSTEP_PICKUP" ? "Door2Door" : "Branch2Door",
    weight: "1",
  };
};

export const calculateCustomerReturnRefundPolicy = ({
  productValue,
  chargeRatePercent = 0,
  originalDeliveryFee = 0,
  vatRatePercent = 0,
}) => {
  const base = new Prisma.Decimal(String(productValue || 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const rate = new Prisma.Decimal(String(chargeRatePercent || 0));
  const deliveryFee = new Prisma.Decimal(String(originalDeliveryFee || 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const vatRate = new Prisma.Decimal(String(vatRatePercent));
  if (!base.isFinite() || base.isNegative() || !rate.isFinite() || rate.isNegative() || rate.greaterThan(100) || !deliveryFee.isFinite() || deliveryFee.isNegative() || !vatRate.isFinite() || vatRate.isNegative() || vatRate.greaterThan(100)) {
    throw fail("Customer return policy contains an invalid amount or percentage.", "INVALID_RETURN_REFUND_POLICY", 409);
  }
  const charge = base.mul(rate).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const approvedRefund = Prisma.Decimal.max(base.minus(charge), 0);
  const vatDivisor = new Prisma.Decimal(1).plus(vatRate.div(100));
  const refundableVat = approvedRefund.minus(approvedRefund.div(vatDivisor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP));
  return {
    snapshot: {
      version: 1,
      chargeType: "PERCENT_OF_RETURNED_PRODUCT_VALUE",
      ratePercent: rate.toFixed(2),
      vatRatePercent: vatRate.toFixed(2),
      returnedProductValue: base.toFixed(2),
      customerReturnCharge: charge.toFixed(2),
      originalDeliveryFee: deliveryFee.toFixed(2),
      originalDeliveryFeeRefunded: "0.00",
      approvedRefundAmount: approvedRefund.toFixed(2),
    },
    approvedRefundAmount: approvedRefund,
    vatRefunded: refundableVat,
  };
};

export const returnItemsFromOrder = (orderItems, requestedItems, previousReturns = []) => {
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
      unitCostPrice: (() => {
        const resolved = resolveOrderLineUnitCost(item);
        return resolved.valid ? resolved.value : Number(item.agreedUnitCogsVatInclusiveAtAcceptance ?? item.costPrice ?? 0);
      })(),
      returnableNetLineTotal: new Prisma.Decimal(String(
        item.returnableNetLineTotal ??
          (Number(item.purchasedUnitPrice ?? item.price ?? 0) * Math.max(0, Number(item.quantity || 0))),
      )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
      ...(item.returnExchangeWindowDays === undefined
        ? {}
        : { returnExchangeWindowDays: item.returnExchangeWindowDays }),
      ...(item.sourceExchangeRequestId ? { sourceExchangeRequestId: item.sourceExchangeRequestId } : {}),
      ...(item.returnExchangeDeliveredAt ? { returnExchangeDeliveredAt: item.returnExchangeDeliveredAt } : {}),
    };
    const key = claimItemKey(snapshot);
    const existing = purchased.get(key);
    if (existing) {
      existing.quantity += snapshot.quantity;
      existing.returnableNetLineTotal = existing.returnableNetLineTotal.plus(snapshot.returnableNetLineTotal);
    }
    else purchased.set(key, snapshot);
  }

  const alreadyRequested = new Map();
  for (const returnRecord of previousReturns) {
    for (const item of parseArray(returnRecord.items)) {
      const key = claimItemKey(item);
      alreadyRequested.set(key, (alreadyRequested.get(key) || 0) + Number(item.quantity || 0));
    }
  }

  const selected = new Map();
  for (const item of requestedItems) {
    const productId = String(item.productId || item._id || item.id || "");
    const quantity = Number(item.quantity);
    const key = claimItemKey({
      productId,
      size: item.size,
      color: item.color,
      sourceExchangeRequestId: item.sourceExchangeRequestId,
    });
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw fail("Choose a product and a positive whole-number quantity for every return item.", "INVALID_RETURN_ITEMS");
    }
    selected.set(key, (selected.get(key) || 0) + quantity);
  }
  if (!selected.size) throw fail("Select at least one item to return.", "INVALID_RETURN_ITEMS");

  return [...selected.entries()].map(([key, quantity]) => {
    const purchase = purchased.get(key);
    if (!purchase || quantity + (alreadyRequested.get(key) || 0) > purchase.quantity) {
      throw fail("The requested return quantity exceeds the quantity purchased or already returned.", "RETURN_QUANTITY_EXCEEDED", 409);
    }
    const returnableNetAmount = allocateLineValueForQuantity({
      lineTotal: purchase.returnableNetLineTotal.toString(),
      lineQuantity: purchase.quantity,
      offsetQuantity: alreadyRequested.get(key) || 0,
      quantity,
    });
    return {
      ...purchase,
      quantity,
      returnableNetLineTotal: purchase.returnableNetLineTotal.toString(),
      returnableNetAmount: returnableNetAmount.toString(),
      refundAmount: Number(returnableNetAmount.toString()),
      condition: "PENDING_INSPECTION",
    };
  });
};

const hashRequest = ({ orderId, reason, items, evidenceFingerprints = [] }) => createHash("sha256")
  .update(JSON.stringify({
    orderId,
    reason: String(reason || "").trim(),
    items: items.map((item) => ({ ...item, quantity: Number(item.quantity) })).sort((a, b) => claimItemKey(a).localeCompare(claimItemKey(b))),
    evidenceFingerprints,
  }))
  .digest("hex");

const addReturnEvent = (tx, { returnId, eventType, fromStatus, toStatus, actorId, actorRole, reason, metadata, idempotencyKey }) =>
  tx.customerReturnEvent.create({
    data: {
      customerReturnId: returnId,
      eventType,
      fromStatus: fromStatus || null,
      toStatus: toStatus || null,
      actorId: actorId || null,
      actorRole: actorRole || "SYSTEM",
      reason: reason || null,
      ...(metadata === undefined ? {} : { metadata }),
      idempotencyKey,
    },
  });

const getOrderForRequest = async ({ client = prisma, orderId, customerId }) => {
  const order = await client.order.findFirst({
    where: {
      OR: [{ id: orderId }, { orderReference: orderId }],
      ...(customerId ? { userId: customerId } : {}),
    },
    include: { deliveryOrder: true },
  });
  if (!order) throw fail("Delivered order not found.", "ORDER_NOT_FOUND", 404);
  const assignment = await client.orderAssignment.findUnique({ where: { orderId: order.id } });
  if (!isOrderDeliveredForReturnExchange({ order, assignment })) {
    throw fail("Returns can only be requested for delivered orders.", "ORDER_NOT_DELIVERED", 409);
  }
  const delivery = resolveReturnExchangeRoute({
    assignment,
    deliveryOrder: order.deliveryOrder,
    order,
  });
  if (!delivery) {
    throw fail("The delivered order has no supported return route.", "RETURN_ROUTE_UNAVAILABLE", 409);
  }
  const ncmOrderId = Number(order.deliveryOrder?.ncmOrderId);
  if (delivery.route === "NCM" && (!Number.isInteger(ncmOrderId) || ncmOrderId <= 0)) {
    throw fail("The original delivery has no NCM order ID, so a vendor-return request cannot be submitted.", "NCM_ORDER_ID_MISSING", 409);
  }
  const distributorId = delivery.route === "NCM"
    ? getOriginalDeliveryDistributorId({ deliveryOrder: order.deliveryOrder, assignment })
    : delivery.distributorId;
  return { ...order, assignment, deliveryRoute: delivery.route, distributorId, ncmOrderId: delivery.route === "NCM" ? ncmOrderId : null };
};

export const getAdminCustomerReturnOrderDetails = async (orderIdentifier, { client = prisma } = {}) => {
  const identifier = String(orderIdentifier || "").trim();
  if (!identifier) throw fail("Enter an order ID or reference.", "INVALID_ORDER_IDENTIFIER");

  const order = await getOrderForRequest({ client, orderId: identifier });
  const [previousReturns, previousExchanges] = await Promise.all([
    client.customerReturn.findMany({
      where: {
        orderId: order.id,
        OR: [
          { lifecycleStatus: { in: ACTIVE_RETURN_STATES } },
          { lifecycleStatus: "REFUNDED" },
          { requestKey: null, refundStatus: "COMPLETED" },
        ],
      },
      select: { items: true },
    }),
    client.orderExchangeRequest.findMany({
      where: {
        orderId: order.id,
        status: { in: ACTIVE_EXCHANGE_CLAIM_STATES },
      },
      select: {
        id: true,
        items: true,
        replacementItems: true,
        replacementDeliveredAt: true,
      },
    }),
  ]);

  const purchased = new Map();
  const purchasedItems = [
    ...resolveOrderLineFinancialValues(order),
    ...getDeliveredExchangeReplacementItems(previousExchanges),
  ];
  for (const item of purchasedItems) {
    const productId = String(item.productId || item._id || item.id || "");
    if (!productId) continue;
    const snapshot = {
      productId,
      name: String(item.name || "Product"),
      size: String(item.size || ""),
      color: String(item.color || ""),
      unitPrice: Number(item.purchasedUnitPrice ?? item.price ?? 0),
      quantity: Math.max(0, Number(item.quantity || 0)),
      returnableNetLineTotal: new Prisma.Decimal(String(item.returnableNetLineTotal || 0)),
      ...(item.returnExchangeWindowDays === undefined
        ? {}
        : { returnExchangeWindowDays: item.returnExchangeWindowDays }),
      ...(item.sourceExchangeRequestId ? { sourceExchangeRequestId: item.sourceExchangeRequestId } : {}),
      ...(item.returnExchangeDeliveredAt ? { returnExchangeDeliveredAt: item.returnExchangeDeliveredAt } : {}),
    };
    const key = claimItemKey(snapshot);
    const existing = purchased.get(key);
    if (existing) {
      existing.quantity += snapshot.quantity;
      existing.returnableNetLineTotal = existing.returnableNetLineTotal.plus(snapshot.returnableNetLineTotal);
    }
    else purchased.set(key, snapshot);
  }

  const returned = new Map();
  for (const claim of [...previousReturns, ...previousExchanges]) {
    for (const item of parseArray(claim.items)) {
      const key = claimItemKey(item);
      returned.set(key, (returned.get(key) || 0) + Number(item.quantity || 0));
    }
  }

  const items = [...purchased.entries()]
    .map(([key, item]) => {
      const claimedQuantity = returned.get(key) || 0;
      const availableQuantity = Math.max(0, item.quantity - claimedQuantity);
      const remainingNetLineTotal = availableQuantity > 0
        ? allocateLineValueForQuantity({
          lineTotal: item.returnableNetLineTotal.toString(),
          lineQuantity: item.quantity,
          offsetQuantity: claimedQuantity,
          quantity: availableQuantity,
        })
        : new Prisma.Decimal(0);
      return {
        ...item,
        returnableNetLineTotal: Number(item.returnableNetLineTotal),
        claimedQuantity,
        availableQuantity,
        remainingNetLineTotal: Number(remainingNetLineTotal),
      };
    })
    .filter((item) => item.availableQuantity > 0);
  const itemsWithWindow = await snapshotReturnExchangeWindow({ client, order, items });

  return {
    order: { id: order.id, orderReference: order.orderReference, status: order.status },
    items: itemsWithWindow,
  };
};

export const createCustomerReturnRequest = async ({
  orderId,
  customerId,
  adminId,
  actorRole = "CUSTOMER",
  requestKey,
  reason,
  items,
  evidence = [],
  client = prisma,
  checkoutRequestId = null,
}) => {
  const normalizedReason = String(reason || "").trim();
  const key = String(requestKey || randomUUID()).trim();
  if (!orderId || !normalizedReason || normalizedReason.length > 2000 ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalizedReason) ||
    !Array.isArray(items) || items.length === 0 || items.length > 100 || key.length > 128) {
    throw fail("Order, return reason, and valid item selections are required.", "INVALID_RETURN_REQUEST");
  }
  if (actorRole === "CUSTOMER") validateCustomerReturnExchangeEvidence(evidence);
  else if (!Array.isArray(evidence)) throw fail("Evidence references are invalid.", "INVALID_RETURN_EVIDENCE");

  const order = await getOrderForRequest({ client, orderId: String(orderId).trim(), customerId });
  orderId = order.id;
  const user = order.userId
    ? await client.user.findUnique({ where: { id: order.userId }, select: { name: true, phone: true } })
    : null;
  const result = await runSerializable(client, async (tx) => {
    const existing = await tx.customerReturn.findUnique({ where: { requestKey: key } });
    const requestHash = hashRequest({
      orderId,
      reason: normalizedReason,
      items,
      evidenceFingerprints: evidence.map((image) => image.sha256),
    });
    if (existing) {
      if (existing.userId !== order.userId || existing.orderId !== orderId || existing.requestHash !== requestHash) {
        throw fail("This return request key was already used for different details.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return { returnRecord: existing, duplicate: true };
    }
    if (actorRole === "CUSTOMER") {
      await assertHubSaleReturnWithinWindow({ order, at: new Date(), client: tx });
    }

    const previousClaims = await lockAndGetOrderReturnExchangeClaims(tx, orderId);
    const purchasedItems = [
      ...resolveOrderLineFinancialValues(order),
      ...getDeliveredExchangeReplacementItems(previousClaims),
    ];
    let processedItems = await snapshotReturnExchangeWindow({
      client: tx,
      order,
      items: returnItemsFromOrder(purchasedItems, items, previousClaims),
    });
    for (const item of processedItems) {
      const matchingOrderLine = purchasedItems.find(
        (oItem) =>
          (String(oItem.productId || oItem._id || oItem.id || "") === String(item.productId)) &&
          normalize(oItem.size || "Standard") === normalize(item.size || "Standard") &&
          normalize(oItem.color || "Standard") === normalize(item.color || "Standard")
      ) || purchasedItems.find(
        (oItem) => String(oItem.productId || oItem._id || oItem.id || "") === String(item.productId)
      ) || null;
      const syncCost = resolveOrderLineUnitCost(matchingOrderLine);
      if (!syncCost.valid) {
        const resolvedCost = await resolveReturnItemUnitCost({
          tx,
          orderId,
          orderLine: matchingOrderLine,
          returnItem: item,
          productId: item.productId,
          size: item.size || "Standard",
          color: item.color || "Standard",
        });
        if (resolvedCost !== undefined) {
          item.unitCostPrice = resolvedCost;
        }
      }
    }
    if (actorRole === "ADMIN") {
      processedItems = recordAdminReturnExchangeWindowOverride(processedItems);
    }
    if (actorRole === "CUSTOMER") assertCustomerReturnExchangeWindowOpen(processedItems);
    const totalRefundAmount = processedItems.reduce(
      (sum, item) => sum.plus(new Prisma.Decimal(String(item.refundAmount))),
      new Prisma.Decimal(0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
    const vatRatePercent = await resolveCustomerReturnVatRatePercent(tx, order.id);
    const vatRefunded = calculateCustomerReturnRefundPolicy({
      productValue: totalRefundAmount,
      vatRatePercent,
    }).vatRefunded.toNumber();

    let autoApproval = { shouldAutoApprove: false, reason: "Admin-created requests require independent Admin review." };
    if (actorRole === "CUSTOMER") {
      const { evaluateCustomerReturnAutoApproval } = await import("./autoApprovalPolicyService.js");
      autoApproval = await evaluateCustomerReturnAutoApproval({
        order,
        reasonCode: normalizedReason,
        refundAmount: totalRefundAmount,
        hasEvidence: evidence.length > 0,
        client: tx,
      });
    }
    autoApproval = enforceNcmReturnAdminReview(autoApproval, order.deliveryRoute);

    const initialLifecycleStatus = autoApproval.shouldAutoApprove
      ? (order.deliveryRoute === "DISTRIBUTOR" ? "DISTRIBUTOR_RETURN_PENDING" : "APPROVED_BY_ADMIN")
      : "PENDING_ADMIN_REVIEW";

    const created = await tx.customerReturn.create({
      data: {
        ...(checkoutRequestId ? { checkoutRequestId } : {}),
        requestKey: key,
        requestHash,
        orderId,
        userId: order.userId,
        manufacturerId: order.manufacturerId,
        distributorId: order.distributorId,
        deliveryRoute: order.deliveryRoute,
        customerName: user?.name || "Customer",
        customerPhone: user?.phone || String(parseObject(order.address).phone || ""),
        items: processedItems,
        totalRefundAmount,
        vatRefunded,
        refundStatus: "PENDING",
        inventoryAction: "PENDING_INSPECTION",
        reason: normalizedReason,
        lifecycleStatus: initialLifecycleStatus,
        originalNcmOrderId: order.ncmOrderId,
      },
    });
    const marketingCardReward = await suspendMarketingCardRewardForReturn({
      client: tx,
      orderId,
      customerId: order.userId,
      returnId: created.id,
    });
    await addReturnEvent(tx, {
      returnId: created.id,
      eventType: autoApproval.shouldAutoApprove ? "AUTO_APPROVED_BY_POLICY" : "REQUESTED",
      toStatus: initialLifecycleStatus,
      actorId: autoApproval.shouldAutoApprove ? "SYSTEM_AUTO_POLICY" : (actorRole === "ADMIN" ? adminId : customerId),
      actorRole: autoApproval.shouldAutoApprove ? "SYSTEM" : actorRole,
      reason: autoApproval.shouldAutoApprove ? autoApproval.reason : normalizedReason,
      metadata: {
        items: processedItems,
        originalNcmOrderId: order.ncmOrderId,
        deliveryRoute: order.deliveryRoute,
        distributorId: order.distributorId,
        requestedByRole: actorRole,
        autoApproval,
        marketingCardReward,
        ...(evidence.length ? { evidence } : {}),
      },
      idempotencyKey: `RETURN:${created.id}:REQUESTED`,
    });
    if (actorRole === "CUSTOMER") {
      if (autoApproval.shouldAutoApprove) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: customerId,
          category: "CUSTOMER_RETURN",
          title: "Return request approved",
          message: `Your return request for order ${orderId} was approved.`,
          href: "/orders",
          entityType: "CustomerReturn",
          entityId: created.id,
          dedupeKey: `CUSTOMER_RETURN_REVIEWED:${created.id}:${initialLifecycleStatus}`,
        });
      }
      await createAdminPortalNotifications(tx, {
        category: "CUSTOMER_RETURN",
        title: "New customer return request",
        message: `A customer submitted a return request for order ${orderId}.`,
        href: "/returns",
        entityType: "CustomerReturn",
        entityId: created.id,
        dedupeKey: `CUSTOMER_RETURN_REQUESTED:${created.id}`,
      });
      if (order.deliveryRoute === "DISTRIBUTOR" && order.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: order.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_RETURN",
          title: "New customer return request",
          message: `A customer submitted a return request for order ${orderId}.`,
          href: "/distributor/operations",
          entityType: "CustomerReturn",
          entityId: created.id,
          dedupeKey: `CUSTOMER_RETURN_REQUESTED:${created.id}:${order.distributorId}`,
        });
      }
    }
    return { returnRecord: created, duplicate: false, autoApproved: autoApproval.shouldAutoApprove };
  });

  return result;
};

export const addCustomerReturnEvidence = async ({
  returnId,
  customerId,
  requestKey,
  evidence,
  note,
}) => {
  const key = String(requestKey || "").trim();
  const normalizedNote = String(note || "").trim();
  if (!returnId || !customerId || !key || key.length > 128) {
    throw fail("A valid customer evidence submission is required.", "INVALID_RETURN_EVIDENCE");
  }
  validateCustomerReturnExchangeEvidence(evidence);
  if (normalizedNote.length > 1000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalizedNote)) {
    throw fail("Evidence notes must be plain text and no more than 1,000 characters.", "INVALID_RETURN_EVIDENCE_NOTE");
  }
  const idempotencyKey = `RETURN:${returnId}:CUSTOMER_EVIDENCE:${key}`;
  const evidenceFingerprints = evidence.map((image) => image.sha256).sort();

  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findFirst({ where: { id: returnId, userId: customerId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    const existing = await tx.customerReturnEvent.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (JSON.stringify([...(existing.metadata?.evidenceFingerprints || [])].sort()) !== JSON.stringify(evidenceFingerprints)) {
        throw fail("This evidence submission key was already used for different images.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return {
        returnRecord: current,
        duplicate: true,
      };
    }

    if (current.lifecycleStatus !== "AWAITING_CUSTOMER_EVIDENCE") {
      throw fail("Additional images can only be submitted after Admin requests evidence.", "RETURN_EVIDENCE_NOT_REQUESTED", 409);
    }
    const updated = await tx.customerReturn.updateMany({
      where: { id: returnId, userId: customerId, lifecycleStatus: "AWAITING_CUSTOMER_EVIDENCE" },
      data: { lifecycleStatus: "PENDING_ADMIN_REVIEW" },
    });
    if (updated.count !== 1) throw fail("The return request changed while evidence was being submitted.", "RETURN_EVIDENCE_CONFLICT", 409);
    await addReturnEvent(tx, {
      returnId,
      eventType: "CUSTOMER_EVIDENCE_SUBMITTED",
      fromStatus: "AWAITING_CUSTOMER_EVIDENCE",
      toStatus: "PENDING_ADMIN_REVIEW",
      actorId: customerId,
      actorRole: "CUSTOMER",
      reason: normalizedNote || "Customer submitted additional product images.",
      metadata: { evidence, evidenceFingerprints },
      idempotencyKey,
    });
    await createAdminPortalNotifications(tx, {
      category: "CUSTOMER_RETURN",
      title: "Additional return evidence received",
      message: `A customer submitted additional evidence for return request ${returnId}.`,
      href: "/returns",
      entityType: "CustomerReturn",
      entityId: returnId,
      dedupeKey: `CUSTOMER_RETURN_EVIDENCE:${idempotencyKey}`,
    });
    return {
      returnRecord: await tx.customerReturn.findUnique({ where: { id: returnId } }),
      duplicate: false,
    };
  }, { isolationLevel: "Serializable" });
};

export const listCustomerReturnRequests = ({ customerId }) => prisma.customerReturn.findMany({
  where: { userId: customerId, requestKey: { not: null } },
  include: { events: { orderBy: { occurredAt: "asc" } }, ncmAttempts: { orderBy: { attemptNumber: "asc" } } },
  orderBy: { createdAt: "desc" },
});

export const listAdminCustomerReturns = async ({ skip = 0, take = 30, status, orderId }) => {
  const where = {
    requestKey: { not: null },
    ...(status ? { lifecycleStatus: status } : {}),
    ...(orderId ? { orderId } : {}),
  };
  const [returns, total] = await prisma.$transaction([
    prisma.customerReturn.findMany({
      where,
      include: {
        events: { orderBy: { occurredAt: "asc" } },
        ncmAttempts: { orderBy: { attemptNumber: "asc" } },
        ncmStatusHistory: { orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }] },
        distributorCashEvents: {
          where: { eventType: "CUSTOMER_REFUND" },
          orderBy: { occurredAt: "desc" },
          take: 1,
          select: {
            id: true,
            amount: true,
            status: true,
            paymentMethod: true,
            externalReference: true,
            evidenceUrl: true,
            accountingDocumentId: true,
            journalEntryId: true,
            accountingDocument: { select: { id: true, remainingAmount: true, status: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    prisma.customerReturn.count({ where }),
  ]);
  const orderIds = [...new Set(returns.map((record) => record.orderId).filter(Boolean))];
  const returnIds = returns.map((record) => record.id);
  const [orders, assignments, journals, refundPayables] = await Promise.all([
    orderIds.length ? prisma.order.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        amount: true,
        date: true,
        address: true,
        serializedUnitSales: {
          orderBy: { soldAt: "asc" },
          select: {
            id: true,
            exchangeRequestId: true,
            inventoryUnit: {
              select: {
                id: true,
                unitCode: true,
                inventorySku: { select: { id: true, productId: true, size: true, color: true } },
              },
            },
          },
        },
        deliveryOrder: { select: { distributorId: true } },
      },
    }) : [],
    orderIds.length ? prisma.orderAssignment.findMany({
      where: { orderId: { in: orderIds } },
      select: {
        orderId: true,
        distributorId: true,
        deliveryType: true,
        status: true,
        assignedAt: true,
        deliveredAt: true,
        returnedAt: true,
        distributor: {
          select: {
            id: true,
            name: true,
            phone: true,
            address: true,
            city: true,
            province: true,
            district: true,
          },
        },
      },
    }) : [],
    returnIds.length ? prisma.journalEntry.findMany({
      where: {
        sourceId: { in: returnIds },
        sourceType: { in: ["SALES_RETURN", "DISTRIBUTOR_CUSTOMER_REFUND"] },
      },
      select: {
        id: true,
        sourceId: true,
        journalNumber: true,
        transactionDate: true,
        accountingPeriodId: true,
        fiscalYearId: true,
      },
      orderBy: { transactionDate: "desc" },
    }) : [],
    returnIds.length ? prisma.accountPayable.findMany({
      where: { referenceType: "CUSTOMER_REFUND", referenceId: { in: returnIds } },
      select: {
        id: true,
        referenceId: true,
        status: true,
        totalAmount: true,
        paidAmount: true,
        remainingBalance: true,
        settlementHistory: true,
      },
      orderBy: { createdAt: "asc" },
    }) : [],
  ]);
  const originalDistributorIds = [...new Set(returns.map((record) => (
    orders.find((order) => order.id === record.orderId)?.deliveryOrder?.distributorId || record.distributorId
  )).filter(Boolean))];
  const returnDistributors = originalDistributorIds.length
    ? await prisma.distributor.findMany({
      where: { id: { in: originalDistributorIds } },
      select: { id: true, ...NCM_DISTRIBUTOR_PICKUP_SELECT },
    })
    : [];
  const returnDistributorsById = new Map(returnDistributors.map((distributor) => [distributor.id, distributor]));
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
  const ordersById = new Map(orders.map((order) => [order.id, {
    ...order,
    date: order.date == null ? order.date : String(order.date),
  }]));
  const assignmentsByOrderId = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  const journalsByReturnId = new Map();
  for (const journal of journals) {
    if (!journalsByReturnId.has(journal.sourceId)) {
      journalsByReturnId.set(journal.sourceId, {
        ...journal,
        accountingPeriod: accountingPeriodsById.get(journal.accountingPeriodId) || null,
        fiscalYear: fiscalYearsById.get(journal.fiscalYearId) || null,
      });
    }
  }
  const refundPayablesByReturnId = new Map();
  for (const payable of refundPayables) {
    const linkedPayables = refundPayablesByReturnId.get(payable.referenceId) || [];
    linkedPayables.push({
      id: payable.id,
      status: payable.status,
      totalAmount: String(payable.totalAmount),
      paidAmount: String(payable.paidAmount),
      remainingBalance: String(payable.remainingBalance),
      settlementHistory: parseArray(payable.settlementHistory).map((entry) => ({
        date: entry.date || null,
        amount: String(entry.amount ?? "0"),
        settlementAmount: String(entry.settlementAmount ?? entry.amount ?? "0"),
        adjustmentType: String(entry.adjustmentType || "NONE"),
        adjustmentAmount: String(entry.adjustmentAmount ?? "0"),
      })),
    });
    refundPayablesByReturnId.set(payable.referenceId, linkedPayables);
  }
  return {
    returns: returns.map((record) => ({
      ...record,
      order: ordersById.get(record.orderId) || null,
      assignedDistributor: assignmentsByOrderId.get(record.orderId) || null,
      returnDistributor: returnDistributorsById.get(
        ordersById.get(record.orderId)?.deliveryOrder?.distributorId || record.distributorId,
      ) || null,
      journalEntry: journalsByReturnId.get(record.id) || null,
      refundPayables: refundPayablesByReturnId.get(record.id) || [],
    })),
    total,
  };
};

export const listManufacturerCustomerReturns = async ({ manufacturerId, distributorId }) => {
  let where = { requestKey: { not: null } };
  if (distributorId) {
    const [assignments, deliveryOrders] = await Promise.all([
      prisma.orderAssignment.findMany({
        where: { distributorId },
        select: { orderId: true },
      }),
      prisma.deliveryOrder.findMany({
        where: { distributorId },
        select: { orderId: true },
      }),
    ]);
    const originalOrderIds = [...new Set([
      ...assignments.map(({ orderId }) => orderId),
      ...deliveryOrders.map(({ orderId }) => orderId),
    ])];
    const ownership = [
      { distributorId },
      ...(originalOrderIds.length ? [{ orderId: { in: originalOrderIds } }] : []),
    ];
    where = {
      OR: [
        {
          deliveryRoute: "DISTRIBUTOR",
          distributorId,
          requestKey: { not: null },
          lifecycleStatus: { in: ["DISTRIBUTOR_RETURN_PENDING", "REFUND_PENDING", "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW", "DISTRIBUTOR_REFUND_REVIEW", "REFUNDED"] },
        },
        {
          deliveryRoute: "NCM",
          ncmReturnOrderId: { not: null },
          OR: ownership,
        },
      ],
    };
  } else if (manufacturerId) {
    where.manufacturerId = manufacturerId;
    where.lifecycleStatus = { in: ["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT", "RECEIVED_AT_WAREHOUSE", "REFUND_PENDING", "REFUNDED"] };
  }
  const returnRequests = await prisma.customerReturn.findMany({
    where,
    include: {
      events: { orderBy: { occurredAt: "asc" } },
      ncmAttempts: {
        where: { operation: { in: ["CREATE_RETURN_ORDER", "MARK_ORDER_FOR_RETURN", "REGISTER_RETURN_WAYBILLS"] } },
        orderBy: { startedAt: "desc" },
        take: 5,
        select: {
          id: true,
          operation: true,
          attemptNumber: true,
          requestJson: true,
          responseJson: true,
          result: true,
          httpStatus: true,
          errorCode: true,
          errorMessage: true,
          startedAt: true,
          finishedAt: true,
        },
      },
      ncmStatusHistory: {
        orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          ncmOrderId: true,
          leg: true,
          source: true,
          status: true,
          event: true,
          occurredAt: true,
          rawJson: true,
          createdAt: true,
        },
      },
      distributorCashEvents: {
        where: { eventType: "CUSTOMER_REFUND" },
        orderBy: { occurredAt: "desc" },
        take: 1,
        select: { id: true, amount: true, status: true, paymentMethod: true },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const orderIds = [...new Set(returnRequests.map((record) => record.orderId).filter(Boolean))];
  const orders = orderIds.length
    ? await prisma.order.findMany({
        where: { id: { in: orderIds } },
        select: {
          id: true,
          orderType: true,
          directOrderType: true,
          date: true,
          hubSaleReturnWindowDaysSnapshot: true,
        },
      })
    : [];
  const ordersById = new Map(orders.map((order) => [order.id, order]));
  return returnRequests.map((record) => {
    const order = ordersById.get(record.orderId);
    return {
      ...record,
      order: order
        ? { ...order, date: order.date == null ? null : String(order.date) }
        : null,
    };
  });
};

/*
 * Legacy distributor NCM returns are resolved through the original order assignment
 * and delivery record, because older rows may not have CustomerReturn.distributorId.
 */
export const inspectDistributorNcmCustomerReturn = async ({
  returnId,
  distributorId,
  actorId,
  items: inspectionItems,
  notes,
}) => {
  const inspectionNotes = String(notes || "").trim();
  if (!returnId || !distributorId || !actorId || !Array.isArray(inspectionItems) || !inspectionItems.length) {
    throw fail("Return, distributor, actor, and inspected item details are required.", "INVALID_DISTRIBUTOR_RETURN_INSPECTION");
  }
  if (inspectionItems.some((item) => String(item.condition || "").toUpperCase() === "DAMAGED") && inspectionNotes.length < 5) {
    throw fail("Add inspection notes when a returned item is damaged.", "RETURN_INSPECTION_NOTES_REQUIRED");
  }
  const current = await prisma.customerReturn.findFirst({
    where: { id: returnId, distributorId, deliveryRoute: "NCM", requestKey: { not: null } },
  });
  if (!current) throw fail("NCM return request not found for this distributor.", "RETURN_NOT_FOUND", 404);
  if (current.lifecycleStatus !== "RECEIVED_AT_WAREHOUSE") {
    throw fail("Wait for NCM to confirm delivery, then record the physical receipt and inspection at your hub.", "RETURN_NOT_RECEIVED", 409);
  }
  if (current.inspectedAt) throw fail("This return has already been inspected.", "RETURN_ALREADY_INSPECTED", 409);

  const expected = new Map();
  for (const item of parseArray(current.items)) {
    const key = JSON.stringify([
      String(item.productId || ""),
      normalize(item.size || "Standard"),
      normalize(item.color || "Standard"),
    ]);
    expected.set(key, (expected.get(key) || 0) + Number(item.quantity || 0));
  }
  const actual = new Map();
  const inspectedBySku = new Map();
  for (const item of inspectionItems) {
    const productId = String(item.productId || "").trim();
    const size = String(item.size || "Standard").trim();
    const color = String(item.color || "Standard").trim();
    const quantity = Number(item.quantity);
    const condition = String(item.condition || "").trim().toUpperCase();
    const key = JSON.stringify([productId, normalize(size), normalize(color)]);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0 || !["GOOD", "DAMAGED"].includes(condition)) {
      throw fail("Each returned item needs a positive whole quantity and a Good or Damaged inspection result.", "INVALID_DISTRIBUTOR_RETURN_INSPECTION");
    }
    actual.set(key, (actual.get(key) || 0) + quantity);
    const inspection = inspectedBySku.get(key) || {
      productId,
      size,
      color,
      quantities: { GOOD: 0, DAMAGED: 0 },
      conditionNotes: { GOOD: [], DAMAGED: [] },
    };
    inspection.quantities[condition] += quantity;
    const conditionNote = String(item.conditionNotes || inspectionNotes).trim();
    if (conditionNote) inspection.conditionNotes[condition].push(conditionNote);
    inspectedBySku.set(key, inspection);
  }
  if (expected.size !== actual.size || [...expected].some(([key, quantity]) => actual.get(key) !== quantity)) {
    throw fail("Inspection quantities must match the exact approved return items.", "RETURN_INSPECTION_QUANTITY_MISMATCH", 409);
  }
  const inspectedResult = [...inspectedBySku.values()].flatMap((item) =>
    ["GOOD", "DAMAGED"]
      .filter((condition) => item.quantities[condition] > 0)
      .map((condition) => ({
        productId: item.productId,
        size: item.size,
        color: item.color,
        quantity: item.quantities[condition],
        condition,
        conditionNotes: [...new Set(item.conditionNotes[condition])].join("; ") || null,
      }))
  );
  const inspection = inspectedResult.some((item) => item.condition === "DAMAGED") ? "DAMAGED" : "RESTOCKABLE";

  return prisma.$transaction(async (tx) => {
    const locked = await tx.customerReturn.findFirst({
      where: { id: returnId, distributorId, deliveryRoute: "NCM", lifecycleStatus: "RECEIVED_AT_WAREHOUSE", inspectedAt: null },
    });
    if (!locked) {
      throw fail("This return was updated by another user. Refresh before recording inspection.", "RETURN_INSPECTION_CONFLICT", 409);
    }
    const scanProgress = await assertDistributorOrderScansComplete({
      tx,
      distributorId,
      contextType: "NCM_RETURN",
      contextId: returnId,
      inspectedItems: inspectedResult,
    });
    const inspectedItemsWithUnits = includeScannedUnitIds(scanProgress, inspectedResult);
    await reconcileReturnedUnitsForOrder({
      tx,
      orderId: locked.orderId,
      distributorId,
      items: inspectedItemsWithUnits,
    });
    await recordCustomerReturnStockTransferReceipt(tx, {
      returnRecord: locked,
      inspection,
      inspectionItems: inspectedItemsWithUnits,
      notes: inspectionNotes,
      actorId,
      actorRole: "DISTRIBUTOR",
    });
    const originalItems = parseArray(locked.items);
    const remainingBySku = new Map([...inspectedBySku].map(([key, item]) => [
      key,
      { ...item.quantities, conditionNotes: item.conditionNotes },
    ]));
    const unitIdsBySkuCondition = new Map(inspectedItemsWithUnits.map((item) => [
      JSON.stringify([
        String(item.productId || ""),
        normalize(item.size || "Standard"),
        normalize(item.color || "Standard"),
        String(item.condition || "").toUpperCase(),
      ]),
      [...(item.inventoryUnitIds || [])],
    ]));
    const originalOrder = typeof tx.order?.findUnique === "function"
      ? await tx.order.findUnique({ where: { id: locked.orderId }, select: { items: true } })
      : null;
    const originalOrderItems = parseArray(originalOrder?.items);
    const savedItems = originalItems.flatMap((item) => {
      const key = JSON.stringify([
        String(item.productId || ""),
        normalize(item.size || "Standard"),
        normalize(item.color || "Standard"),
      ]);
      const quantities = remainingBySku.get(key);
      let remainingQuantity = Number(item.quantity || 0);
      const splitItems = [];
      for (const condition of ["GOOD", "DAMAGED"]) {
        const quantity = Math.min(remainingQuantity, quantities[condition]);
        if (quantity > 0) {
          const unitKey = JSON.stringify([
            String(item.productId || ""),
            normalize(item.size || "Standard"),
            normalize(item.color || "Standard"),
            condition,
          ]);
          const inventoryUnitIds = unitIdsBySkuCondition.get(unitKey) || [];
          splitItems.push({
            ...item,
            quantity,
            condition,
            conditionNotes: [...new Set(quantities.conditionNotes[condition])].join("; ") || null,
            ...(inventoryUnitIds.length ? { inventoryUnitIds: inventoryUnitIds.splice(0, quantity) } : {}),
          });
          quantities[condition] -= quantity;
          remainingQuantity -= quantity;
        }
      }
      return splitItems;
    });
    for (const savedItem of savedItems) {
      if (Number(savedItem.unitCostPrice || 0) > 0) continue;
      const matchingOrderLine = originalOrderItems.find(
        (oItem) =>
          (String(oItem.productId || oItem._id || oItem.id || "") === String(savedItem.productId)) &&
          normalize(oItem.size || "Standard") === normalize(savedItem.size || "Standard") &&
          normalize(oItem.color || "Standard") === normalize(savedItem.color || "Standard")
      ) || originalOrderItems.find(
        (oItem) => String(oItem.productId || oItem._id || oItem.id || "") === String(savedItem.productId)
      ) || null;
      const resolvedCost = await resolveReturnItemUnitCost({
        tx,
        orderId: locked.orderId,
        orderLine: matchingOrderLine,
        returnItem: savedItem,
        approvedReturnLine: savedItem,
        productId: savedItem.productId,
        size: savedItem.size || "Standard",
        color: savedItem.color || "Standard",
      });
      if (resolvedCost !== undefined) {
        savedItem.unitCostPrice = resolvedCost;
      }
    }
    const now = new Date();
    const updated = await tx.customerReturn.update({
      where: { id: returnId },
      data: {
        items: savedItems,
        distributorReceivedAt: locked.distributorReceivedAt || now,
        inspectionResult: inspection,
        notes: inspectionNotes ? `${locked.notes || ""}\nDistributor inspection: ${inspectionNotes}`.trim() : locked.notes,
        inspectedAt: now,
      },
    });
    await addReturnEvent(tx, {
      returnId,
      eventType: "DISTRIBUTOR_NCM_RETURN_INSPECTED",
      fromStatus: locked.lifecycleStatus,
      toStatus: locked.lifecycleStatus,
      actorId,
      actorRole: "DISTRIBUTOR",
      reason: inspectionNotes || inspection,
      metadata: {
        distributorId,
        inspectionResult: inspection,
        inspectedItems: inspectedResult,
      },
      idempotencyKey: `RETURN:${returnId}:DISTRIBUTOR_NCM_INSPECTED`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

const completeNcmCustomerReturn = async ({
  returnId,
  adminId,
  attempt,
  reason,
  responseJson,
  ncmOrderId,
  ncmPickupOrderId = null,
  ncmDropoffOrderId = ncmOrderId,
  ncmPickupCodCharge = null,
  ncmDropoffCodCharge = null,
  ncmDeliveryCharge = null,
  ncmChargeSource = null,
  handoffMethod = "DOORSTEP_PICKUP",
  attemptResult = "SUCCESS",
}) => prisma.$transaction(async (tx) => {
  const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
  if (!current || current.lifecycleStatus !== "SUBMITTING") {
    throw fail("The return changed while its NCM return request was being processed.", "RETURN_SUBMISSION_CONFLICT", 409);
  }
  const createdNcmOrderId = Number(ncmOrderId);
  if (!Number.isSafeInteger(createdNcmOrderId) || createdNcmOrderId <= 0) {
    throw fail("NCM did not provide a valid return shipment order ID.", "NCM_RETURN_ORDER_ID_MISSING", 409);
  }
  const { transfer, shipment } = await createCustomerReturnStockTransfer(tx, {
    returnRecord: current,
    ncmOrderId: Number(ncmDropoffOrderId || createdNcmOrderId),
    returnComment: attempt.requestJson?.instruction || current.reason,
    adminId,
  });
  const updated = await tx.customerReturn.update({
    where: { id: returnId },
    data: {
      lifecycleStatus: "NCM_RETURN_INITIATED",
      ncmReturnOrderId: createdNcmOrderId,
      ncmReturnPickupOrderId: ncmPickupOrderId ? Number(ncmPickupOrderId) : null,
      ncmReturnDropoffOrderId: ncmDropoffOrderId ? Number(ncmDropoffOrderId) : createdNcmOrderId,
      ncmReturnPickupCodCharge: ncmPickupCodCharge,
      ncmReturnDropoffCodCharge: ncmDropoffCodCharge,
      returnPickupStatus: "AWAITING_PICKUP",
      ncmDeliveryCharge,
      ncmChargeSource,
      ncmChargePayer: "MERCHANT",
      ncmSubmissionError: null,
    },
  });
  if (current.distributorId) {
    await createPortalNotificationForProfile(tx, {
      profileType: "distributor",
      profileId: current.distributorId,
      recipientRole: "DISTRIBUTOR",
      category: "CUSTOMER_RETURN",
      title: "NCM return waybills registered",
      message: `NCM return waybill #${ncmDropoffOrderId || createdNcmOrderId} was registered for order ${current.orderId}. Track the parcel and inspect it when it reaches your hub.`,
      href: "/distributor/deliveries",
      entityType: "CustomerReturn",
      entityId: returnId,
      dedupeKey: `CUSTOMER_RETURN_NCM_BOOKED:${returnId}:${createdNcmOrderId}`,
    });
  }
  await tx.returnExchangeNcmAttempt.update({
    where: { id: attempt.id },
    data: {
      result: attemptResult,
      responseJson: {
        ...responseJson,
        ncmOrderId: createdNcmOrderId,
        ncmPickupOrderId: ncmPickupOrderId ? Number(ncmPickupOrderId) : null,
        ncmDropoffOrderId: ncmDropoffOrderId ? Number(ncmDropoffOrderId) : createdNcmOrderId,
        stockTransferId: transfer.id,
        stockTransferShipmentId: shipment.id,
      },
      finishedAt: new Date(),
    },
  });
  await addReturnEvent(tx, {
    returnId,
    eventType: attempt.operation === "REGISTER_RETURN_WAYBILLS"
      ? "NCM_RETURN_WAYBILLS_REGISTERED"
      : attemptResult === "SUCCESS" ? "NCM_RETURN_ORDER_CREATED" : "NCM_RETURN_ORDER_CONFIRMED_BY_ADMIN",
    fromStatus: "SUBMITTING",
    toStatus: "NCM_RETURN_INITIATED",
    actorId: adminId,
    actorRole: attempt.operation === "REGISTER_RETURN_WAYBILLS" ? "ADMIN" : attemptResult === "SUCCESS" ? "SYSTEM" : "ADMIN",
    reason,
    metadata: {
      ncmOrderId: createdNcmOrderId,
      ncmPickupOrderId: ncmPickupOrderId ? Number(ncmPickupOrderId) : null,
      ncmDropoffOrderId: ncmDropoffOrderId ? Number(ncmDropoffOrderId) : createdNcmOrderId,
      originalNcmOrderId: current.originalNcmOrderId,
      vendorReturn: false,
      handoffMethod,
      ncmDeliveryCharge,
      ncmChargeSource,
      stockTransferId: transfer.id,
      stockTransferShipmentId: shipment.id,
      response: responseJson,
    },
    idempotencyKey: `${attempt.id}:SUCCESS`,
  });
  return updated;
}, { isolationLevel: "Serializable" });

export const registerCustomerReturnNcmWaybills = async ({
  returnId,
  adminId,
  pickupOrderId,
  dropoffOrderId,
  pickupCodCharge,
  dropoffCodCharge,
  reason,
}) => {
  const pickupId = Number(pickupOrderId);
  const dropoffId = Number(dropoffOrderId);
  const registrationReason = String(reason || "").trim();
  const recordedCod = (value, label) => {
    if (value === undefined || value === null || String(value).trim() === "") return null;
    const text = String(value).trim();
    if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(text)) {
      throw fail(`${label} must be a non-negative amount with no more than two decimal places.`, "INVALID_NCM_RETURN_COD");
    }
    return new Prisma.Decimal(text).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  };
  const recordedPickupCod = recordedCod(pickupCodCharge, "Pickup COD");
  const recordedDropoffCod = recordedCod(dropoffCodCharge, "Drop-off COD");
  if (
    !returnId ||
    !Number.isSafeInteger(pickupId) ||
    pickupId <= 0 ||
    !Number.isSafeInteger(dropoffId) ||
    dropoffId <= 0 ||
    pickupId === dropoffId ||
    registrationReason.length < 5
  ) {
    throw fail("Enter separate pickup and drop-off NCM waybill IDs and explain what was verified in the NCM portal.", "INVALID_NCM_RETURN_WAYBILLS");
  }

  const registration = await prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    if (current.deliveryRoute !== "NCM" || !["APPROVED_BY_ADMIN", "NCM_REJECTED"].includes(current.lifecycleStatus)) {
      throw fail("Register NCM refund waybills only for an approved NCM return awaiting carrier IDs.", "RETURN_NCM_WAYBILLS_NOT_REGISTERABLE", 409);
    }
    if (current.refundPayer !== "NCM" && (!recordedPickupCod || !recordedDropoffCod)) {
      throw fail("Admin-funded returns require explicit recorded COD values for both waybills; enter 0 when COD is zero.", "NCM_ADMIN_COD_REQUIRED");
    }
    if (
      current.refundPayer !== "NCM" &&
      (!recordedPickupCod.isZero() || !recordedDropoffCod.isZero())
    ) {
      throw fail("For Admin-funded refunds, set both NCM pickup and drop-off COD to zero in the NCM portal.", "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO", 409);
    }
    const previousStatus = current.lifecycleStatus;
    const originalId = Number(current.originalNcmOrderId);
    if (!Number.isSafeInteger(originalId) || originalId <= 0 || [pickupId, dropoffId].includes(originalId)) {
      throw fail("The original delivery waybill must be valid and distinct from both refund waybills.", "NCM_RETURN_ORIGINAL_ORDER_ID_INVALID", 409);
    }
    const ids = [pickupId, dropoffId];
    const [existingReturn, existingExchange, existingShipment, existingDelivery] = await Promise.all([
      tx.customerReturn.findFirst({
        where: {
          OR: [
            { ncmReturnOrderId: { in: ids } },
            { ncmReturnPickupOrderId: { in: ids } },
            { ncmReturnDropoffOrderId: { in: ids } },
          ],
        },
        select: { id: true },
      }),
      tx.orderExchangeRequest.findFirst({
        where: {
          OR: [
            { ncmReturnOrderId: { in: ids } },
            { ncmReplacementOrderId: { in: ids } },
          ],
        },
        select: { id: true },
      }),
      tx.stockTransferShipment.findFirst({
        where: { ncmOrderId: { in: ids.map(String) } },
        select: { id: true },
      }),
      tx.deliveryOrder.findFirst({
        where: { ncmOrderId: { in: ids } },
        select: { id: true },
      }),
    ]);
    if (existingReturn || existingExchange || existingShipment || existingDelivery) {
      throw fail("One or both NCM waybill IDs are already linked to another return, exchange, delivery, or shipment.", "NCM_RETURN_ORDER_ID_CONFLICT", 409);
    }
    const claimed = await tx.customerReturn.updateMany({
      where: { id: returnId, lifecycleStatus: previousStatus },
      data: {
        lifecycleStatus: "SUBMITTING",
        adminReviewerId: adminId,
        ncmSubmissionAttemptedAt: new Date(),
        ncmSubmissionError: null,
      },
    });
    if (claimed.count !== 1) throw fail("Another admin action is already processing this return.", "RETURN_SUBMISSION_CONFLICT", 409);
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: { customerReturnId: returnId, operation: "REGISTER_RETURN_WAYBILLS" },
    }) + 1;
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        customerReturnId: returnId,
        operation: "REGISTER_RETURN_WAYBILLS",
        idempotencyKey: `RETURN:${returnId}:REGISTER_RETURN_WAYBILLS:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v1/order/status?id=<pickup-waybill> and /api/v1/order/status?id=<dropoff-waybill>",
        requestJson: {
          pickupOrderId: pickupId,
          dropoffOrderId: dropoffId,
          pickupCodCharge: recordedPickupCod?.toFixed(2) ?? null,
          dropoffCodCharge: recordedDropoffCod?.toFixed(2) ?? null,
          reason: registrationReason,
        },
        result: "STARTED",
      },
    });
    await addReturnEvent(tx, {
      returnId,
      eventType: "NCM_RETURN_WAYBILLS_VERIFICATION_STARTED",
      fromStatus: previousStatus,
      toStatus: "SUBMITTING",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: registrationReason,
      metadata: { pickupOrderId: pickupId, dropoffOrderId: dropoffId },
      idempotencyKey: `${attempt.id}:STARTED`,
    });
    return { current, attempt, previousStatus };
  }, { isolationLevel: "Serializable" });

  let waybillsRegistered = false;
  try {
    const [pickupLabelResponse, dropoffLabelResponse, pickupResponse, dropoffResponse] = await Promise.all([
      getOrderLabel(pickupId),
      getOrderLabel(dropoffId),
      getOrderStatus(pickupId),
      getOrderStatus(dropoffId),
    ]);
    const pickupLabel = pickupLabelResponse?.data?.data || pickupLabelResponse?.data;
    const dropoffLabel = dropoffLabelResponse?.data?.data || dropoffLabelResponse?.data;
    const codCharges = {};
    for (const [label, expectedId, role] of [
      [pickupLabel, pickupId, "pickup"],
      [dropoffLabel, dropoffId, "drop-off"],
    ]) {
      if (!label || Number(label.orderid ?? label.order_id ?? label.id) !== expectedId) {
        throw Object.assign(new Error(`NCM did not return a valid label for the ${role} waybill ${expectedId}.`), {
          code: "NCM_RETURN_WAYBILL_LABEL_INVALID",
        });
      }
      const codText = typeof label.cod_charge === "number" && Number.isFinite(label.cod_charge)
        ? String(label.cod_charge)
        : String(label.cod_charge ?? "").trim();
      if (!/^-?\d{1,18}(?:\.\d{1,2})?$/.test(codText)) {
        throw Object.assign(new Error(`NCM returned an invalid COD amount for the ${role} waybill ${expectedId}.`), {
          code: "NCM_RETURN_WAYBILL_COD_INVALID",
        });
      }
      const codCharge = new Prisma.Decimal(codText).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (registration.current.refundPayer !== "NCM" && !codCharge.isZero()) {
        throw Object.assign(new Error("Admin-funded NCM refunds require zero COD on both the pickup and drop-off labels."), {
          code: "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO",
        });
      }
      codCharges[role] = codCharge;
      const recordedCodCharge = role === "pickup" ? recordedPickupCod : recordedDropoffCod;
      codCharges[role] = recordedCodCharge ?? codCharge;
      if (recordedCodCharge) {
        codCharges[`${role}Label`] = codCharge;
      }
    }
    if (!Array.isArray(pickupResponse.data) || !Array.isArray(dropoffResponse.data)) {
      throw Object.assign(new Error("NCM returned an invalid status-history response for one or both refund waybills."), {
        code: "NCM_RETURN_STATUS_INVALID",
      });
    }
    const result = await completeNcmCustomerReturn({
      returnId,
      adminId,
      attempt: registration.attempt,
      reason: registrationReason,
      ncmOrderId: dropoffId,
      ncmPickupOrderId: pickupId,
      ncmDropoffOrderId: dropoffId,
      ncmPickupCodCharge: codCharges.pickup.toFixed(2),
      ncmDropoffCodCharge: codCharges["drop-off"].toFixed(2),
      handoffMethod: "NCM_PORTAL_REFUND",
      responseJson: {
        source: "NCM_PORTAL_REFUND",
        pickupLabel,
        dropoffLabel,
        pickupLabelCodCharge: codCharges.pickupLabel?.toFixed(2) ?? codCharges.pickup.toFixed(2),
        dropoffLabelCodCharge: codCharges["drop-offLabel"]?.toFixed(2) ?? codCharges["drop-off"].toFixed(2),
        recordedPickupCodCharge: codCharges.pickup.toFixed(2),
        recordedDropoffCodCharge: codCharges["drop-off"].toFixed(2),
        customerRefundAmount: String(registration.current.approvedRefundAmount ?? registration.current.totalRefundAmount ?? 0),
        refundPayer: registration.current.refundPayer || "ADMIN",
        pickupStatusHistory: pickupResponse.data,
        dropoffStatusHistory: dropoffResponse.data,
      },
    });
    waybillsRegistered = true;
    const entries = [
      ...pickupResponse.data.map((entry, index) => ({ entry, index, ncmOrderId: pickupId, leg: "PICKUP" })),
      ...dropoffResponse.data.map((entry, index) => ({ entry, index, ncmOrderId: dropoffId, leg: "RETURN" })),
    ].filter(({ entry }) => (entry?.status || entry?.event) && entry?.added_time)
      .sort((left, right) => new Date(left.entry.added_time).getTime() - new Date(right.entry.added_time).getTime() || left.index - right.index);
    for (const { entry, ncmOrderId, leg } of entries) {
      await applyCustomerReturnNcmStatus({
        ncmOrderId,
        status: entry.status,
        event: entry.event,
        timestamp: entry.added_time,
        rawJson: entry,
        source: "NCM_POLL",
        actorId: adminId,
        actorRole: "ADMIN",
        leg,
      });
    }
    return prisma.customerReturn.findUnique({ where: { id: result.id } });
  } catch (error) {
    if (waybillsRegistered) throw error;
    const errorMessage = getNcmErrorMessage(error);
    await prisma.$transaction(async (tx) => {
      const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
      if (current?.lifecycleStatus === "SUBMITTING") {
        await tx.customerReturn.update({
          where: { id: returnId },
          data: { lifecycleStatus: registration.previousStatus, ncmSubmissionError: errorMessage },
        });
      }
      await tx.returnExchangeNcmAttempt.update({
        where: { id: registration.attempt.id },
        data: {
          result: "FAILED",
          httpStatus: error.httpStatus || null,
          responseJson: error.response || null,
          errorCode: error.code || "NCM_RETURN_WAYBILL_VERIFICATION_FAILED",
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addReturnEvent(tx, {
        returnId,
        eventType: "NCM_RETURN_WAYBILLS_VERIFICATION_FAILED",
        fromStatus: "SUBMITTING",
        toStatus: registration.previousStatus,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: errorMessage,
        metadata: { pickupOrderId: pickupId, dropoffOrderId: dropoffId },
        idempotencyKey: `${registration.attempt.id}:FAILED`,
      });
    }, { isolationLevel: "Serializable" });
    error.status = error.status || error.statusCode || 502;
    throw error;
  }
};

const submitNcmCustomerReturn = async ({
  returnId,
  adminId,
  reason,
  allowedStatuses,
  handoffMethod = "DOORSTEP_PICKUP",
}) => {
  throw fail(
    "Automatic NCM return-waybill creation is disabled. Create the refund in the NCM portal and register both waybill IDs.",
    "NCM_RETURN_PORTAL_REGISTRATION_REQUIRED",
    409,
  );
  // Retained below only to preserve historical source context; this path is intentionally unreachable.
  if (!NCM_RETURN_HANDOFF_METHODS.has(handoffMethod)) {
    throw fail("Choose customer doorstep pickup or customer NCM branch drop-off.", "INVALID_NCM_RETURN_HANDOFF");
  }
  const submission = await prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    if (current.deliveryRoute !== "NCM") {
      throw fail("Only NCM-delivered returns can be submitted to NCM.", "RETURN_NCM_SUBMISSION_NOT_ALLOWED", 409);
    }
    if (!allowedStatuses.includes(current.lifecycleStatus)) {
      throw fail("This return is not ready for NCM submission.", "RETURN_NOT_SUBMITTABLE", 409);
    }
    const [order, distributor] = await Promise.all([
      tx.order.findUnique({ where: { id: current.orderId }, select: { address: true } }),
      tx.distributor.findUnique({
        where: { id: current.distributorId },
        select: NCM_DISTRIBUTOR_PICKUP_SELECT,
      }),
    ]);
    if (!order) throw fail("The original customer order is unavailable for return shipment booking.", "RETURN_ORDER_NOT_FOUND", 409);
    if (!distributor) throw fail("The original distributor profile is unavailable for return shipment booking.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    const requestJson = buildCustomerReturnNcmOrderPayload({
      returnRecord: current,
      orderAddress: parseObject(order.address),
      distributor,
      handoffMethod,
    });
    const latestAttempt = await tx.returnExchangeNcmAttempt.findFirst({
      where: {
        customerReturnId: current.id,
        operation: { in: ["CREATE_RETURN_ORDER", "MARK_ORDER_FOR_RETURN"] },
      },
      orderBy: { attemptNumber: "desc" },
    });
    if (
      current.lifecycleStatus === "NCM_REJECTED" &&
      !["FAILED", "RESOLVED_NOT_CREATED"].includes(latestAttempt?.result)
    ) {
      throw fail("Retry is allowed only after NCM explicitly rejected the previous return request.", "RETURN_NCM_RETRY_NOT_ALLOWED", 409);
    }
    if (
      current.lifecycleStatus === "SUBMITTING" &&
      current.ncmSubmissionAttemptedAt &&
      Date.now() - current.ncmSubmissionAttemptedAt.getTime() < 120000
    ) {
      throw fail("The previous NCM operation may still be in progress. Wait two minutes before retrying.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: {
        customerReturnId: current.id,
        operation: { in: ["CREATE_RETURN_ORDER", "MARK_ORDER_FOR_RETURN"] },
      },
    }) + 1;
    const attemptedAt = new Date();
    const claimed = await tx.customerReturn.updateMany({
      where: { id: current.id, lifecycleStatus: current.lifecycleStatus },
      data: {
        lifecycleStatus: "SUBMITTING",
        adminReviewerId: adminId,
        ncmSubmissionAttemptedAt: attemptedAt,
        ncmSubmissionError: null,
      },
    });
    if (claimed.count !== 1) throw fail("Another admin action is already processing this return.", "RETURN_SUBMISSION_CONFLICT", 409);
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        customerReturnId: current.id,
        operation: "CREATE_RETURN_ORDER",
        idempotencyKey: `RETURN:${current.id}:CREATE_RETURN_ORDER:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v1/order/create",
        requestJson,
        result: "STARTED",
      },
    });
    await addReturnEvent(tx, {
      returnId: current.id,
      eventType: "NCM_RETURN_SUBMISSION_STARTED",
      fromStatus: current.lifecycleStatus,
      toStatus: "SUBMITTING",
      actorId: adminId,
      actorRole: "ADMIN",
      reason,
      metadata: { originalNcmOrderId: current.originalNcmOrderId, handoffMethod, request: requestJson },
      idempotencyKey: `${attempt.id}:STARTED`,
    });
    return { current, requestJson, handoffMethod, attempt };
  }, { isolationLevel: "Serializable" });

  let orderCreationStarted = false;
  let bookedNcmOrderId = null;
  let bookedNcmResponse = null;
  let ncmRateQuote = null;
  try {
    const rateResponse = await getShippingRate({
      creation: submission.requestJson.fbranch,
      destination: submission.requestJson.branch,
      type: submission.requestJson.delivery_type,
    });
    ncmRateQuote = rateResponse.data;
    const quotedCharge = extractNcmCharge(rateResponse);
    orderCreationStarted = true;
    const response = await createOrderOnce(submission.requestJson);
    bookedNcmResponse = response.data;
    const rejection = getNcmResponseRejection(response.data);
    if (rejection) {
      throw Object.assign(new Error(rejection), {
        code: "NCM_RESPONSE_REJECTED",
        httpStatus: response.httpStatus,
        response: response.data,
      });
    }
    const responseData = response.data?.data && typeof response.data.data === "object"
      ? response.data.data
      : response.data;
    const ncmOrderId = Number(responseData?.orderid ?? responseData?.order_id ?? responseData?.id);
    if (!Number.isSafeInteger(ncmOrderId) || ncmOrderId <= 0) {
      throw Object.assign(new Error("NCM accepted the return booking without returning a valid order ID."), {
        code: "NCM_RETURN_ORDER_ID_MISSING",
        response: response.data,
      });
    }
    bookedNcmOrderId = ncmOrderId;
    const actualCharge = extractNcmCharge(response.data);
    return await completeNcmCustomerReturn({
      returnId,
      adminId,
      attempt: submission.attempt,
      reason,
      ncmOrderId,
      ncmDeliveryCharge: actualCharge ?? quotedCharge,
      ncmChargeSource: actualCharge != null ? "NCM_RESPONSE" : quotedCharge != null ? "NCM_RATE_QUOTE" : null,
      handoffMethod: submission.handoffMethod,
      responseJson: {
        response: response.data,
        rateQuote: rateResponse.data,
        handoffMethod: submission.handoffMethod,
      },
    });
  } catch (error) {
    const explicitRejection = error.code === "NCM_RESPONSE_REJECTED" ||
      /^NCM_HTTP_4\d\d$/.test(String(error.code || "")) ||
      error.code === "NCM_API_TOKEN_MISSING" ||
      !orderCreationStarted;
    const nextStatus = explicitRejection ? "NCM_REJECTED" : "NCM_SUBMISSION_UNKNOWN";
    const errorMessage = bookedNcmOrderId
      ? `NCM created return waybill ${bookedNcmOrderId}, but local shipment linking failed. Reconcile this existing waybill instead of retrying NCM creation.`
      : getNcmErrorMessage(error);
    return prisma.$transaction(async (tx) => {
      const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
      if (!current || current.lifecycleStatus !== "SUBMITTING") return current;
      const updated = await tx.customerReturn.update({
        where: { id: returnId },
        data: { lifecycleStatus: nextStatus, ncmSubmissionError: errorMessage },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: submission.attempt.id },
        data: {
          result: explicitRejection ? "FAILED" : "UNKNOWN",
          httpStatus: error.httpStatus || null,
          responseJson: {
            response: error.response || bookedNcmResponse || null,
            ncmOrderId: bookedNcmOrderId,
            rateQuote: ncmRateQuote,
            handoffMethod: submission.handoffMethod,
          },
          errorCode: error.code || (bookedNcmOrderId ? "NCM_LOCAL_RETURN_FINALIZATION_FAILED" : "NCM_RETURN_SUBMISSION_FAILED"),
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addReturnEvent(tx, {
        returnId,
        eventType: explicitRejection ? "NCM_RETURN_REJECTED" : "NCM_RETURN_OUTCOME_UNKNOWN",
        fromStatus: "SUBMITTING",
        toStatus: nextStatus,
        actorId: adminId,
        actorRole: "SYSTEM",
        reason: errorMessage,
        metadata: {
          originalNcmOrderId: submission.current.originalNcmOrderId,
          handoffMethod: submission.handoffMethod,
          response: error.response || null,
        },
        idempotencyKey: `${submission.attempt.id}:${nextStatus}`,
      });
      return updated;
    }, { isolationLevel: "Serializable" });
  }
};

export const submitApprovedNcmCustomerReturn = async ({ returnId, adminId, reason, handoffMethod }) =>
  submitNcmCustomerReturn({
    returnId,
    adminId,
    reason: String(reason || "").trim(),
    allowedStatuses: ["APPROVED_BY_ADMIN"],
    handoffMethod,
  });

export const retryNcmCustomerReturn = async ({ returnId, adminId, reason, handoffMethod }) => {
  const retryReason = String(reason || "").trim();
  if (retryReason.length < 3) throw fail("Provide a reason before retrying the NCM return request.", "INVALID_RETURN_DECISION");
  return submitNcmCustomerReturn({
    returnId,
    adminId,
    reason: retryReason,
    allowedStatuses: ["NCM_REJECTED"],
    handoffMethod,
  });
};

export const resolveUnknownCustomerReturn = async ({
  returnId,
  adminId,
  outcome,
  reason,
  ncmOrderId,
}) => {
  const resolution = String(outcome || "").trim().toUpperCase();
  const resolutionReason = String(reason || "").trim();
  if (!returnId || !["FOUND", "NOT_CREATED"].includes(resolution) || resolutionReason.length < 5) {
    throw fail("Choose the verified NCM return outcome and provide investigation notes.", "INVALID_RETURN_NCM_RESOLUTION");
  }
  if (resolution === "FOUND") {
    const resolutionState = await prisma.$transaction(async (tx) => {
      const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
      if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
      if (current.deliveryRoute !== "NCM") throw fail("Only NCM returns can be reconciled with NCM.", "RETURN_NCM_RECONCILIATION_NOT_ALLOWED", 409);
      if (!["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"].includes(current.lifecycleStatus)) {
        throw fail("Only a return with an unknown NCM result can be reconciled.", "RETURN_NOT_UNKNOWN", 409);
      }
      if (
        current.lifecycleStatus === "SUBMITTING" &&
        current.ncmSubmissionAttemptedAt &&
        Date.now() - current.ncmSubmissionAttemptedAt.getTime() < 120000
      ) {
        throw fail("The previous operation may still be in progress. Wait two minutes before resolving it.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
      }
      const attempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: {
          customerReturnId: current.id,
          operation: { in: ["CREATE_RETURN_ORDER", "MARK_ORDER_FOR_RETURN"] },
        },
        orderBy: { attemptNumber: "desc" },
      });
      if (!attempt) throw fail("No NCM return request exists to reconcile.", "RETURN_NCM_ATTEMPT_MISSING", 409);
      const isLegacyVendorReturn = attempt.operation === "MARK_ORDER_FOR_RETURN";
      const confirmedNcmOrderId = isLegacyVendorReturn
        ? Number(current.originalNcmOrderId)
        : Number(ncmOrderId);
      if (!Number.isSafeInteger(confirmedNcmOrderId) || confirmedNcmOrderId <= 0) {
        throw fail("Enter the NCM order ID confirmed in the carrier portal.", "NCM_RETURN_ORDER_ID_REQUIRED", 409);
      }
      if (current.ncmReturnOrderId && Number(current.ncmReturnOrderId) !== confirmedNcmOrderId) {
        throw fail("This return already references a different NCM return shipment.", "NCM_RETURN_ORDER_ID_CONFLICT", 409);
      }
      const claimed = await tx.customerReturn.updateMany({
        where: { id: current.id, lifecycleStatus: current.lifecycleStatus },
        data: { lifecycleStatus: "SUBMITTING", adminReviewerId: adminId },
      });
      if (claimed.count !== 1) throw fail("Another admin action is already processing this return.", "RETURN_SUBMISSION_CONFLICT", 409);
      return {
        current,
        ncmOrderId: confirmedNcmOrderId,
        attempt,
        handoffMethod: attempt.operation === "CREATE_RETURN_ORDER"
          ? attempt.requestJson?.delivery_type === "Branch2Door" ? "BRANCH_DROPOFF" : "DOORSTEP_PICKUP"
          : "DOORSTEP_PICKUP",
        isLegacyVendorReturn,
      };
    }, { isolationLevel: "Serializable" });
    return completeNcmCustomerReturn({
      returnId,
      adminId,
      attempt: resolutionState.attempt,
      reason: resolutionReason,
      ncmOrderId: resolutionState.ncmOrderId,
      handoffMethod: resolutionState.handoffMethod,
      attemptResult: "RESOLVED_ACCEPTED",
      responseJson: {
        adminConfirmedNcmBooking: true,
        legacyVendorReturn: resolutionState.isLegacyVendorReturn,
        ncmOrderId: resolutionState.ncmOrderId,
      },
    });
  }
  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    if (current.deliveryRoute !== "NCM") throw fail("Only NCM returns can be reconciled with NCM.", "RETURN_NCM_RECONCILIATION_NOT_ALLOWED", 409);
    if (!["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"].includes(current.lifecycleStatus)) {
      throw fail("Only a return with an unknown NCM result can be reconciled.", "RETURN_NOT_UNKNOWN", 409);
    }
    if (
      current.lifecycleStatus === "SUBMITTING" &&
      current.ncmSubmissionAttemptedAt &&
      Date.now() - current.ncmSubmissionAttemptedAt.getTime() < 120000
    ) {
      throw fail("The previous operation may still be in progress. Wait two minutes before resolving it.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    if (current.ncmReturnOrderId) {
      throw fail("This return already has a linked NCM order and cannot be resolved as not applied.", "NCM_RETURN_ORDER_ID_CONFLICT", 409);
    }
    const attempt = await tx.returnExchangeNcmAttempt.findFirst({
      where: {
        customerReturnId: current.id,
        operation: { in: ["CREATE_RETURN_ORDER", "MARK_ORDER_FOR_RETURN"] },
      },
      orderBy: { attemptNumber: "desc" },
    });
    if (!attempt) throw fail("No NCM return request exists to reconcile.", "RETURN_NCM_ATTEMPT_MISSING", 409);
    const updated = await tx.customerReturn.update({
      where: { id: current.id },
      data: {
        lifecycleStatus: "NCM_REJECTED",
        ncmSubmissionError: resolutionReason,
      },
    });
    await tx.returnExchangeNcmAttempt.update({
      where: { id: attempt.id },
      data: {
        result: "RESOLVED_NOT_CREATED",
        errorMessage: resolutionReason,
        finishedAt: new Date(),
      },
    });
    await addReturnEvent(tx, {
      returnId: current.id,
      eventType: "NCM_RETURN_CONFIRMED_NOT_APPLIED",
      fromStatus: current.lifecycleStatus,
      toStatus: "NCM_REJECTED",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: resolutionReason,
      metadata: {
        originalNcmOrderId: current.originalNcmOrderId,
        operation: attempt.operation,
        vendorReturn: false,
      },
      idempotencyKey: `RETURN:${current.id}:NCM_RESOLUTION:${current.ncmSubmissionAttemptedAt?.getTime() || current.updatedAt.getTime()}`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

export const decideCustomerReturnRequest = async ({
  returnId,
  adminId,
  actorContext,
  decision,
  reason,
  refundPayer,
}) => {
  const selected = String(decision || "").trim().toUpperCase();
  const decisionReason = String(reason || "").trim();
  if (!returnId || !["APPROVE", "REJECT", "REQUEST_EVIDENCE"].includes(selected) || decisionReason.length < 3 || decisionReason.length > 2000 ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(decisionReason)) {
    throw fail("Choose approve or reject and provide a decision reason.", "INVALID_RETURN_DECISION");
  }
  if (selected === "REQUEST_EVIDENCE") {
    return prisma.$transaction(async (tx) => {
      const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
      if (!current || current.lifecycleStatus !== "PENDING_ADMIN_REVIEW") {
        throw fail("Only pending return requests can be sent back for more evidence.", "RETURN_ALREADY_REVIEWED", 409);
      }
      const updated = await tx.customerReturn.updateMany({
        where: { id: returnId, lifecycleStatus: "PENDING_ADMIN_REVIEW" },
        data: {
          lifecycleStatus: "AWAITING_CUSTOMER_EVIDENCE",
          adminReviewerId: adminId,
          adminNotes: decisionReason,
        },
      });
      if (updated.count !== 1) throw fail("This return request was reviewed by another admin.", "RETURN_ALREADY_REVIEWED", 409);
      await addReturnEvent(tx, {
        returnId,
        eventType: "ADMIN_REQUESTED_EVIDENCE",
        fromStatus: "PENDING_ADMIN_REVIEW",
        toStatus: "AWAITING_CUSTOMER_EVIDENCE",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: decisionReason,
        idempotencyKey: `RETURN:${returnId}:EVIDENCE_REQUESTED:${randomUUID()}`,
      });
      if (current.userId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: current.userId,
          category: "CUSTOMER_RETURN",
          title: "More return photos requested",
          message: "Admin needs more product images before reviewing your return request.",
          href: "/orders",
          entityType: "CustomerReturn",
          entityId: returnId,
          dedupeKey: `CUSTOMER_RETURN_EVIDENCE_REQUESTED:${returnId}:${randomUUID()}`,
        });
      }
      await recordSystemAudit(actorContext, {
        action: "CUSTOMER_RETURN_EVIDENCE_REQUESTED",
        entityType: "CustomerReturn",
        entityId: returnId,
        beforeState: { lifecycleStatus: current.lifecycleStatus },
        afterState: { lifecycleStatus: "AWAITING_CUSTOMER_EVIDENCE" },
      }, { client: tx });
      return tx.customerReturn.findUnique({
        where: { id: returnId },
        include: { events: { orderBy: { occurredAt: "asc" } } },
      });
    }, { isolationLevel: "Serializable" });
  }
  if (selected === "APPROVE") {
    const approval = await prisma.$transaction(async (tx) => {
      const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
      if (!current || current.lifecycleStatus !== "PENDING_ADMIN_REVIEW") throw fail("Only pending return requests can be approved.", "RETURN_ALREADY_REVIEWED", 409);
      const assignment = current.orderId
        ? await tx.orderAssignment.findUnique({ where: { orderId: current.orderId } })
        : null;
      const deliveryOrder = current.orderId
        ? await tx.deliveryOrder.findUnique({ where: { orderId: current.orderId } })
        : null;
      const orderPricing = current.orderId
        ? await tx.order.findUnique({
            where: { id: current.orderId },
            select: {
              id: true,
              deliveryFee: true,
              date: true,
              orderType: true,
              directOrderType: true,
              distributorId: true,
              hubSaleReturnWindowDaysSnapshot: true,
            },
          })
        : null;
      const isHubSale = isDistributorHubSale(orderPricing);
      const route = resolveReturnExchangeRoute({
        assignment,
        deliveryOrder,
        order: orderPricing,
      });
      if (!route || (current.deliveryRoute && current.deliveryRoute !== route.route)) {
        throw fail("The original delivery route has changed or is unavailable. Review the order before approving this return.", "RETURN_ROUTE_CHANGED", 409);
      }
      const distributorId = route.route === "NCM"
        ? getOriginalDeliveryDistributorId({
          deliveryOrder,
          storedDistributorId: current.distributorId,
          assignment,
        })
        : route.distributorId;
      if (route.route === "DISTRIBUTOR" && current.distributorId !== route.distributorId) {
        throw fail("This return is not assigned to the current distributor. Review the order assignment.", "RETURN_DISTRIBUTOR_MISMATCH", 409);
      }
      const defaultRefundPayer = route?.route === "DISTRIBUTOR" && isHubSale
        ? "DISTRIBUTOR"
        : "ADMIN";
      const selectedRefundPayer = String(refundPayer || defaultRefundPayer).trim().toUpperCase();
      if (route.route === "NCM" && !["ADMIN", "NCM"].includes(selectedRefundPayer)) {
        throw fail("Choose Admin settlement or NCM refund settlement for this return.", "INVALID_RETURN_REFUND_PAYER", 400);
      }
      if (route.route === "DISTRIBUTOR" && !["ADMIN", "DISTRIBUTOR"].includes(selectedRefundPayer)) {
        throw fail("Choose Admin or the assigned distributor to pay this return refund.", "INVALID_RETURN_REFUND_PAYER", 400);
      }
      if (isHubSale && selectedRefundPayer !== "DISTRIBUTOR") {
        throw fail("Hub-sale refunds must be paid by the selling distributor.", "HUB_SALE_DISTRIBUTOR_REFUND_REQUIRED", 409);
      }
      if (route.route === "NCM") {
        if (!distributorId) {
          throw fail("An assigned distributor is required for the NCM return.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
        }
        const distributor = await tx.distributor.findUnique({
          where: { id: distributorId },
          select: { id: true },
        });
        if (!distributor) throw fail("The assigned distributor profile is unavailable.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
      }
      const approvedStatus = route.route === "DISTRIBUTOR" ? "DISTRIBUTOR_RETURN_PENDING" : "APPROVED_BY_ADMIN";
      const shippingConfig = await tx.shippingConfig.findFirst();
      await assertHubSaleReturnWithinWindow({
        order: orderPricing,
        at: new Date(),
        client: tx,
        allowAdminOverride: hasAdminReturnExchangeWindowOverride(current.items),
      });
      const vatRatePercent = await resolveCustomerReturnVatRatePercent(tx, current.orderId);
      const refundPolicy = calculateCustomerReturnRefundPolicy({
        productValue: current.totalRefundAmount,
        chargeRatePercent: shippingConfig?.customerReturnChargeRate ?? 0,
        originalDeliveryFee: orderPricing?.deliveryFee ?? 0,
        vatRatePercent,
      });
      const updated = await tx.customerReturn.updateMany({
        where: { id: returnId, lifecycleStatus: "PENDING_ADMIN_REVIEW" },
        data: {
          lifecycleStatus: approvedStatus,
          adminReviewerId: adminId,
          adminNotes: decisionReason,
          approvedAt: new Date(),
          refundPolicySnapshot: refundPolicy.snapshot,
          approvedRefundAmount: refundPolicy.approvedRefundAmount,
          vatRefunded: refundPolicy.vatRefunded.toNumber(),
          refundPayer: selectedRefundPayer,
          ...(route.route === "NCM" ? { ncmChargePayer: "MERCHANT" } : {}),
          logisticsSettlementAmount: resolveReturnExchangeSettlementRate(shippingConfig, route.route, "RETURN"),
          deliveryRoute: route.route,
          distributorId,
        },
      });
      if (updated.count !== 1) throw fail("This return request was reviewed by another admin.", "RETURN_ALREADY_REVIEWED", 409);
      await addReturnEvent(tx, {
        returnId,
        eventType: approvedStatus,
        fromStatus: "PENDING_ADMIN_REVIEW",
        toStatus: approvedStatus,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: decisionReason,
        metadata: {
          deliveryRoute: route.route,
          distributorId,
          refundPayer: selectedRefundPayer,
          refundPolicy: refundPolicy.snapshot,
        },
        idempotencyKey: `RETURN:${returnId}:${approvedStatus}`,
      });
      if (selectedRefundPayer === "DISTRIBUTOR") {
        await cancelUnpaidCustomerRefundPayable({
          client: tx,
          returnId,
          reason: "Cancelled because Admin approved this as a distributor-funded return.",
        });
      } else if (selectedRefundPayer === "ADMIN" && refundPolicy.approvedRefundAmount.greaterThan(0)) {
        const existingPayable = await tx.accountPayable.findFirst({
          where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
          select: { id: true },
        });
        if (existingPayable) {
          await tx.accountPayable.update({
            where: { id: existingPayable.id },
            data: {
              totalAmount: refundPolicy.approvedRefundAmount,
              remainingBalance: refundPolicy.approvedRefundAmount,
              status: "UNPAID",
            },
          });
        } else {
          await tx.accountPayable.create({
            data: {
              title: `Customer Refund: RMA #${returnId.slice(0, 8)} (${current.customerName || "Customer"})`,
              payeeName: current.customerName || "Customer",
              category: "OPERATING_EXPENSE",
              referenceType: "CUSTOMER_REFUND",
              referenceId: returnId,
              totalAmount: refundPolicy.approvedRefundAmount,
              paidAmount: 0,
              remainingBalance: refundPolicy.approvedRefundAmount,
              status: "UNPAID",
              priority: "HIGH",
              notes: "Admin-approved customer refund. Settle this payable to pay the customer.",
            },
          });
        }
      }
      await recordSystemAudit(actorContext, {
        action: "CUSTOMER_RETURN_APPROVED",
        entityType: "CustomerReturn",
        entityId: returnId,
        beforeState: { lifecycleStatus: current.lifecycleStatus },
        afterState: {
          lifecycleStatus: approvedStatus,
          deliveryRoute: route.route,
          distributorId,
          approvedRefundAmount: refundPolicy.approvedRefundAmount.toFixed(2),
          refundPayer: selectedRefundPayer,
          ...(route.route === "NCM" ? { chargePayer: "MERCHANT" } : {}),
        },
      }, { client: tx });
      if (route.route === "DISTRIBUTOR" && route.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: route.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_RETURN",
          title: "Return request approved",
          message: `The return request for order ${current.orderId} was approved. Please process the return.`,
          href: "/distributor/operations",
          entityType: "CustomerReturn",
          entityId: returnId,
          dedupeKey: `CUSTOMER_RETURN_REVIEWED:${returnId}:${approvedStatus}`,
        });
      }
      if (current.userId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: current.userId,
          category: "CUSTOMER_RETURN",
          title: "Return request approved",
          message: `Your return request for order ${current.orderId} was approved.`,
          href: "/orders",
          entityType: "CustomerReturn",
          entityId: returnId,
          dedupeKey: `CUSTOMER_RETURN_REVIEWED:${returnId}:${approvedStatus}`,
        });
      }
      return { approvedStatus, route };
    }, { isolationLevel: "Serializable" });
    return prisma.customerReturn.findUnique({ where: { id: returnId } });
  }

  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current || !["PENDING_ADMIN_REVIEW", "NCM_REJECTED"].includes(current.lifecycleStatus)) throw fail("Only pending or NCM-rejected return requests can be closed.", "RETURN_ALREADY_REVIEWED", 409);
    const claimed = await tx.customerReturn.updateMany({
      where: { id: returnId, lifecycleStatus: current.lifecycleStatus },
      data: { lifecycleStatus: "REJECTED_BY_ADMIN", refundStatus: "REJECTED", adminReviewerId: adminId, adminNotes: decisionReason },
    });
    if (claimed.count !== 1) throw fail("This return request was reviewed by another admin.", "RETURN_ALREADY_REVIEWED", 409);
    const requestEvent = await tx.customerReturnEvent.findFirst({
      where: {
        customerReturnId: returnId,
        eventType: { in: ["REQUESTED", "AUTO_APPROVED_BY_POLICY"] },
      },
      orderBy: { occurredAt: "asc" },
      select: { metadata: true },
    });
    await restoreMarketingCardRewardAfterReturnRejection({
      client: tx,
      rewardSnapshot: requestEvent?.metadata?.marketingCardReward,
      returnId,
    });
    await addReturnEvent(tx, {
      returnId,
      eventType: "REJECTED_BY_ADMIN",
      fromStatus: current.lifecycleStatus,
      toStatus: "REJECTED_BY_ADMIN",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: decisionReason,
      idempotencyKey: `RETURN:${returnId}:REJECTED_BY_ADMIN`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_RETURN_REJECTED",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: { lifecycleStatus: current.lifecycleStatus, refundStatus: current.refundStatus },
      afterState: { lifecycleStatus: "REJECTED_BY_ADMIN", refundStatus: "REJECTED" },
    }, { client: tx });
    if (current.deliveryRoute === "DISTRIBUTOR" && current.distributorId) {
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: current.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "CUSTOMER_RETURN",
        title: "Return request declined",
        message: `The return request for order ${current.orderId} was declined by Admin.`,
        href: "/distributor/operations",
        entityType: "CustomerReturn",
        entityId: returnId,
        dedupeKey: `CUSTOMER_RETURN_REVIEWED:${returnId}:REJECTED_BY_ADMIN`,
      });
    }
    if (current.userId) {
      await createCustomerOrderNotification(tx, {
        customerProfileId: current.userId,
        category: "CUSTOMER_RETURN",
        title: "Return request declined",
        message: `Your return request for order ${current.orderId} was declined by Admin.`,
        href: "/orders",
        entityType: "CustomerReturn",
        entityId: returnId,
        dedupeKey: `CUSTOMER_RETURN_REVIEWED:${returnId}:REJECTED_BY_ADMIN`,
      });
    }
    return tx.customerReturn.findUnique({ where: { id: returnId } });
  }, { isolationLevel: "Serializable" });
};

export const inspectCustomerReturn = async ({ returnId, adminId, actorContext, result, notes, fetchOrder = getOrder }) => {
  const requestedInspection = String(result || "").trim().toUpperCase();
  const requestedInspectionNotes = String(notes || "").trim();
  if (!returnId || !["RESTOCKABLE", "DAMAGED", "MISSING", "DISPUTED"].includes(requestedInspection)) {
    throw fail("Choose a valid return inspection result.", "INVALID_RETURN_INSPECTION");
  }

  let restockedInventoryCost = new Prisma.Decimal(0);
  let damagedInventoryCost = new Prisma.Decimal(0);
  const record = await prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    if (current.lifecycleStatus !== "RECEIVED_AT_WAREHOUSE") throw fail("The returned parcel must be received before inspection.", "RETURN_NOT_RECEIVED", 409);
    const items = parseArray(current.items);
    const distributorInspectionRecorded = current.deliveryRoute === "NCM" &&
      current.distributorId &&
      current.distributorReceivedAt &&
      current.inspectedAt &&
      items.every((item) => ["GOOD", "DAMAGED"].includes(String(item.condition || "").toUpperCase()));
    if (current.inspectedAt && !distributorInspectionRecorded) {
      throw fail("This return has already been inspected.", "RETURN_ALREADY_INSPECTED", 409);
    }
    const inspection = distributorInspectionRecorded
      ? String(current.inspectionResult || "").toUpperCase()
      : requestedInspection;
    const inspectionNotes = distributorInspectionRecorded
      ? String(current.notes || requestedInspectionNotes).trim()
      : requestedInspectionNotes;
    if (!["RESTOCKABLE", "DAMAGED", "MISSING", "DISPUTED"].includes(inspection)) {
      throw fail("The distributor inspection result is unavailable. Reconcile the return before finalizing it.", "RETURN_INSPECTION_RESULT_MISSING", 409);
    }
    if (["DAMAGED", "MISSING", "DISPUTED"].includes(inspection) && inspectionNotes.length < 5) {
      throw fail("Add inspection notes for damaged, missing, or disputed items.", "RETURN_INSPECTION_NOTES_REQUIRED");
    }
    if (current.deliveryRoute === "NCM") {
      if (inspection === "DISPUTED") {
        throw fail("Resolve the dispute and record the actual good, damaged, and missing quantities before completing this inspection.", "RETURN_INSPECTION_DISPUTED", 409);
      }
      if (!current.distributorReceivedAt) {
        throw fail("The return must be confirmed as received by the assigned distributor before inspection.", "RETURN_DISTRIBUTOR_RECEIPT_REQUIRED", 409);
      }
      if (!distributorInspectionRecorded) {
        await recordCustomerReturnStockTransferReceipt(tx, {
          returnRecord: current,
          inspection,
          notes: inspectionNotes,
          actorId: adminId,
          actorRole: "ADMIN",
        });
      }
      if (distributorInspectionRecorded) {
        for (const item of items) {
          const itemCost = new Prisma.Decimal(String(item.unitCostPrice || 0))
            .mul(new Prisma.Decimal(String(item.quantity || 0)));
          if (String(item.condition).toUpperCase() === "DAMAGED") {
            damagedInventoryCost = damagedInventoryCost.plus(itemCost);
          } else {
            restockedInventoryCost = restockedInventoryCost.plus(itemCost);
          }
        }
      } else if (inspection === "RESTOCKABLE") {
        restockedInventoryCost = items.reduce(
          (total, item) => total.plus(
            new Prisma.Decimal(String(item.unitCostPrice || 0))
              .mul(new Prisma.Decimal(String(item.quantity || 0))),
          ),
          new Prisma.Decimal(0),
        );
      } else if (inspection === "DAMAGED") {
        damagedInventoryCost = items.reduce(
          (total, item) => total.plus(
            new Prisma.Decimal(String(item.unitCostPrice || 0))
              .mul(new Prisma.Decimal(String(item.quantity || 0))),
          ),
          new Prisma.Decimal(0),
        );
      }
    } else {
      if (inspection === "DAMAGED") {
        damagedInventoryCost = items.reduce(
          (total, item) => total.plus(
            new Prisma.Decimal(String(item.unitCostPrice || 0))
              .mul(new Prisma.Decimal(String(item.quantity || 0))),
          ),
          new Prisma.Decimal(0),
        );
      }
      if (inspection === "RESTOCKABLE") {
      const originalOrder = await tx.order.findUnique({ where: { id: current.orderId }, select: { items: true } });
      const orderItems = parseArray(originalOrder?.items);
      const consumedAllocations = current.manufacturerId
        ? await tx.manufacturerInventoryCostAllocation.findMany({
          where: { orderId: current.orderId, state: "CONSUMED" },
          include: { costLayer: true },
          orderBy: [{ orderItemIndex: "asc" }, { createdAt: "asc" }],
        })
        : [];
      for (const item of items) {
        let remainingReturnQuantity = Number(item.quantity || 0);
        const matchingOrderItems = orderItems
          .map((orderItem, orderItemIndex) => ({ orderItem, orderItemIndex }))
          .filter(({ orderItem }) =>
            String(orderItem.productId || orderItem._id || orderItem.id || "") === String(item.productId)
            && normalize(orderItem.size || "Standard") === normalize(item.size || "Standard")
            && normalize(orderItem.color || "Standard") === normalize(item.color || "Standard")
          );
        for (const { orderItem, orderItemIndex } of matchingOrderItems) {
          for (const allocation of consumedAllocations.filter((entry) => entry.orderItemIndex === orderItemIndex)) {
            if (!remainingReturnQuantity) break;
            const restorableQuantity = allocation.quantity - allocation.returnedQuantity;
            if (restorableQuantity <= 0) continue;
            const quantity = Math.min(remainingReturnQuantity, restorableQuantity);
            const claimed = await tx.manufacturerInventoryCostAllocation.updateMany({
              where: {
                id: allocation.id,
                returnedQuantity: allocation.returnedQuantity,
                state: "CONSUMED",
              },
              data: { returnedQuantity: { increment: quantity } },
            });
            if (claimed.count !== 1) throw fail("Production return allocation changed during inspection. Retry the return inspection.", "RETURN_ALLOCATION_CONFLICT", 409);
            await tx.manufacturerInventoryCostLayer.update({
              where: { id: allocation.costLayerId },
              data: {
                consumedQuantity: { decrement: quantity },
                availableQuantity: { increment: quantity },
              },
            });
            const rawUnitCogs = allocation.costLayer?.unitCogs;
            let unitCogs;
            try {
              unitCogs = new Prisma.Decimal(String(rawUnitCogs ?? ""));
            } catch {
              unitCogs = null;
            }
            if (!unitCogs?.isFinite() || unitCogs.isNegative()) {
              throw fail("A verified unit cost is required to restock this return allocation.", "RETURN_COST_INVALID", 409);
            }
            restockedInventoryCost = restockedInventoryCost.plus(
              unitCogs
                .mul(new Prisma.Decimal(String(quantity))),
            );
            remainingReturnQuantity -= quantity;
          }
        }
        const product = await tx.product.findUnique({ where: { id: item.productId } });
        if (!product) throw fail(`Product not found for returned item ${item.name || item.productId}.`, "RETURN_PRODUCT_NOT_FOUND", 409);
        const inventory = current.manufacturerId
          ? await tx.manufacturerInventory.findUnique({ where: { manufacturerId_productId: { manufacturerId: current.manufacturerId, productId: item.productId } } })
          : null;
        if (inventory) {
          const variants = parseArray(inventory.variantsStock);
          const hasVariants = variants.length > 0;
          const matchVariant = (variant) => normalize(variant.size || "Standard") === normalize(item.size || "Standard") && normalize(variant.color || "Standard") === normalize(item.color || "Standard");
          const nextVariants = hasVariants
            ? variants.map((variant) => matchVariant(variant) ? { ...variant, quantity: Number(variant.quantity || 0) + Number(item.quantity || 0) } : variant)
            : variants;
          if (hasVariants && !variants.some(matchVariant)) throw fail(`Manufacturer inventory has no matching variant for ${item.name || item.productId}.`, "RETURN_INVENTORY_VARIANT_MISSING", 409);
          await tx.manufacturerInventory.update({
            where: { manufacturerId_productId: { manufacturerId: current.manufacturerId, productId: item.productId } },
            data: { quantity: { increment: Number(item.quantity || 0) }, ...(hasVariants ? { variantsStock: nextVariants } : {}) },
          });
          await syncProductStock(item.productId, { client: tx, throwOnError: true });
        } else {
          const variants = parseArray(product.variants);
          const nextVariants = variants.map((variant) => (
            normalize(variant.size || "Standard") === normalize(item.size || "Standard") && normalize(variant.color || "Standard") === normalize(item.color || "Standard")
              ? { ...variant, quantity: Number(variant.quantity || 0) + Number(item.quantity || 0) }
              : variant
          ));
          await tx.product.update({
            where: { id: product.id },
            data: { stockQuantity: { increment: Number(item.quantity || 0) }, ...(variants.length ? { variants: nextVariants } : {}) },
          });
        }
        await tx.stockLog.create({
          data: {
            productId: item.productId,
            productName: product.name,
            variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
            previousQty: product.stockQuantity,
            newQty: product.stockQuantity + Number(item.quantity || 0),
            changeQty: Number(item.quantity || 0),
            reason: `Customer return restocked (${current.id.slice(0, 8)})`,
            orderId: current.orderId,
            source: "return",
          },
        });
      }
      } else {
        for (const item of items) {
          const product = await tx.product.findUnique({ where: { id: item.productId }, select: { id: true, name: true, stockQuantity: true } });
          if (!product) continue;
          await tx.stockLog.create({
            data: {
              productId: product.id,
              productName: product.name,
              variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
              previousQty: product.stockQuantity,
              newQty: product.stockQuantity,
              changeQty: 0,
              reason: `Customer return written off (${current.id.slice(0, 8)})`,
              note: `${inspection}: ${inspectionNotes}`,
              orderId: current.orderId,
              source: "damage_scrap",
            },
          });
        }
      }
    }

    const now = new Date();
    const returnAccepted = inspection === "RESTOCKABLE" || inspection === "DAMAGED";
    if (returnAccepted) {
      await cancelUnfulfilledMarketingCardGiftForReturn(tx, {
        orderId: current.orderId,
        returnId: current.id,
      });
    }
    const nextStatus = returnAccepted ? "REFUND_PENDING" : "INSPECTED_FAILED";
    const updated = await tx.customerReturn.update({
      where: { id: current.id },
      data: {
        lifecycleStatus: nextStatus,
        refundStatus: returnAccepted ? "PENDING" : "REJECTED",
        ...(returnAccepted ? { refundMethod: "PAYABLE" } : {}),
        inventoryAction: distributorInspectionRecorded &&
          restockedInventoryCost.greaterThan(0) &&
          damagedInventoryCost.greaterThan(0)
          ? "PARTIAL"
          : inspection === "RESTOCKABLE" ? "RESTOCKED" : "WRITTEN_OFF_DAMAGED",
        inspectionResult: inspection,
        notes: inspectionNotes ? `${current.notes || ""}\nInspection: ${inspectionNotes}`.trim() : current.notes,
        inspectedAt: now,
      },
    });
    let settlementRecord = { ...updated, ncmDeliveryCharge: null };
    if (updated.deliveryRoute === "NCM" && updated.ncmReturnOrderId) {
      const waybillIds = [...new Set([
        updated.ncmReturnPickupOrderId,
        updated.ncmReturnDropoffOrderId || updated.ncmReturnOrderId,
      ].filter(Boolean))];
      const detailResults = await Promise.allSettled(waybillIds.map((waybillId) => fetchOrder(waybillId)));
      const exactCharges = detailResults.map((result) => (
        result.status === "fulfilled" ? extractNcmDeliveryCharge(result.value.data) : null
      ));
      const exactCharge = exactCharges.every((charge) => charge !== null)
        ? Number(exactCharges.reduce((total, charge) => total + charge, 0).toFixed(2))
        : null;
      if (exactCharge !== null) {
        settlementRecord = await tx.customerReturn.update({
          where: { id: updated.id },
          data: {
            ncmDeliveryCharge: exactCharge,
            ncmChargeSource: "NCM_ORDER_DETAIL",
          },
        });
      } else {
        settlementRecord = await tx.customerReturn.update({
          where: { id: updated.id },
          data: {
            ncmDeliveryCharge: null,
            ncmChargeSource: "NCM_ORDER_DETAIL_UNAVAILABLE",
          },
        });
      }
    }
    const logisticsPayable = await createReturnExchangeSettlementPayable(tx, settlementRecord, "RETURN");
    if (logisticsPayable) {
      await postReturnExchangeSettlementAccounting({
        operation: "RETURN",
        requestId: updated.id,
        payable: logisticsPayable,
        client: tx,
      });
    }
    if (returnAccepted) await applyCollaborationReturnAdjustments({ orderId: current.orderId, items, returnedAt: now, client: tx });
    let accountingJournalEntry = null;
    const approvedRefundAmount = Number(updated.approvedRefundAmount ?? updated.totalRefundAmount ?? 0);
    if (returnAccepted) {
      const refundAccounting = await postAdminCustomerRefundAccounting({
        client: tx,
        returnRecord: updated,
        restockedInventoryCost,
        damagedInventoryCost,
      });
      accountingJournalEntry = refundAccounting.journalEntry;
      if (accountingJournalEntry) {
        await tx.customerReturn.update({
          where: { id: current.id },
          data: {
            accountingJournalEntryId: accountingJournalEntry.id,
            ...(Number(updated.approvedRefundAmount ?? updated.totalRefundAmount ?? 0) > 0
              ? { taxCreditNoteNumber: `CN-${accountingJournalEntry.journalNumber}` }
              : {}),
          },
        });
      }
    }
    await addReturnEvent(tx, {
      returnId: current.id,
      eventType: returnAccepted ? "INSPECTED_PASSED" : "INSPECTED_FAILED",
      fromStatus: current.lifecycleStatus,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: inspectionNotes || inspection,
      metadata: { result: inspection, refundAmount: current.totalRefundAmount, ncmDeliveryCharge: current.ncmDeliveryCharge },
      idempotencyKey: `RETURN:${current.id}:INSPECTED:${inspection}`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_RETURN_INSPECTED",
      entityType: "CustomerReturn",
      entityId: current.id,
      beforeState: {
        lifecycleStatus: current.lifecycleStatus,
        inspectionResult: current.inspectionResult,
        refundStatus: current.refundStatus,
      },
      afterState: {
        lifecycleStatus: nextStatus,
        inspectionResult: inspection,
        refundStatus: returnAccepted ? "PENDING" : "REJECTED",
      },
    }, { client: tx });
    return accountingJournalEntry
      ? {
          ...updated,
          accountingJournalEntryId: accountingJournalEntry.id,
          ...(approvedRefundAmount > 0 ? { taxCreditNoteNumber: `CN-${accountingJournalEntry.journalNumber}` } : {}),
        }
      : updated;
  }, { isolationLevel: "Serializable" });

  if (record.lifecycleStatus === "REFUND_PENDING" && record.userId) {
    await invalidateCustomerStatusCaches();
  }
  return record;
};

export const nextCustomerReturnNcmState = ({ currentStatus, currentPickupStatus, status, event, leg = "RETURN" }) => {
  const statusText = normalize(status || event).replace(/[_-]+/g, " ");
  let lifecycleStatus = currentStatus;
  let returnPickupStatus = currentPickupStatus;
  if (
    leg === "PICKUP" &&
    ["sent for pickup", "pickup order created", "return requested", "return initiated"].includes(statusText)
  ) {
    returnPickupStatus = "PICKUP_PENDING";
  } else if (["pickup complete", "pickup completed"].includes(statusText)) {
    returnPickupStatus = "PICKUP_COMPLETE";
    if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
  } else if (["sent for delivery"].includes(statusText)) {
    returnPickupStatus = "SENT_FOR_DELIVERY";
    if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
  } else if (["dispatched", "order dispatched"].includes(statusText)) {
    returnPickupStatus = "DISPATCHED";
    if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
  } else if (["arrived", "order arrived"].includes(statusText)) {
    returnPickupStatus = "ARRIVED_AT_DESTINATION";
    if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
  } else if (["returned", "returned to vendor", "sent to vendor"].includes(statusText)) {
    if (leg === "PICKUP") {
      returnPickupStatus = "PICKUP_COMPLETE";
      if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
    } else if (
      currentStatus === "RETURN_IN_TRANSIT" ||
      currentStatus === "NCM_RETURN_INITIATED"
    ) {
      returnPickupStatus = "DELIVERED_TO_DISTRIBUTOR";
      lifecycleStatus = "RECEIVED_AT_WAREHOUSE";
    }
  } else if (["pickup failed", "failed pickup", "pickup unsuccessful", "not picked up", "customer unavailable", "customer refused", "cancelled", "canceled"].includes(statusText)) {
    returnPickupStatus = ["cancelled", "canceled"].includes(statusText) ? "CANCELLED" : "PICKUP_FAILED";
  } else if (["delivered", "delivery complete", "delivery completed"].includes(statusText)) {
    if (leg === "PICKUP") {
      returnPickupStatus = "PICKUP_COMPLETE";
      if (["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(currentStatus)) lifecycleStatus = "RETURN_IN_TRANSIT";
      return { lifecycleStatus, returnPickupStatus };
    }
    const pickupHasStarted = currentStatus === "RETURN_IN_TRANSIT" || [
      "PICKUP_COMPLETE",
      "SENT_FOR_DELIVERY",
      "DISPATCHED",
      "ARRIVED_AT_DESTINATION",
    ].includes(String(currentPickupStatus || "").toUpperCase());
    if (
      pickupHasStarted &&
      (currentStatus === "RETURN_IN_TRANSIT" || currentStatus === "NCM_RETURN_INITIATED")
    ) {
      returnPickupStatus = "DELIVERED_TO_DISTRIBUTOR";
      lifecycleStatus = "RECEIVED_AT_WAREHOUSE";
    }
  }
  return { lifecycleStatus, returnPickupStatus };
};

const returnPickupRank = (status) => ({
  AWAITING_PICKUP: 0,
  PICKUP_PENDING: 0,
  PICKUP_COMPLETE: 1,
  SENT_FOR_DELIVERY: 2,
  DISPATCHED: 2,
  ARRIVED_AT_DESTINATION: 3,
  DELIVERED_TO_DISTRIBUTOR: 4,
}[String(status || "").toUpperCase()] ?? -1);

export const resolveCustomerReturnNcmState = ({ currentStatus, currentPickupStatus, status, event, leg }) => {
  const mappedState = nextCustomerReturnNcmState({ currentStatus, currentPickupStatus, status, event, leg });
  const keepCurrentPickup = returnPickupRank(currentPickupStatus) > returnPickupRank(mappedState.returnPickupStatus);
  return {
    lifecycleStatus: keepCurrentPickup && currentStatus === "RETURN_IN_TRANSIT"
      ? currentStatus
      : mappedState.lifecycleStatus,
    returnPickupStatus: keepCurrentPickup ? currentPickupStatus : mappedState.returnPickupStatus,
  };
};

export const applyCustomerReturnNcmStatus = async ({
  ncmOrderId,
  status,
  event,
  timestamp,
  rawJson = null,
  source = "NCM_WEBHOOK",
  actorId = null,
  actorRole = "SYSTEM",
  leg: requestedLeg = null,
}) => {
  const numericId = Number(ncmOrderId);
  if (!Number.isInteger(numericId) || numericId <= 0) return false;
  const returnRecord = await prisma.customerReturn.findFirst({
    where: {
      requestKey: { not: null },
      deliveryRoute: "NCM",
      OR: [
        { ncmReturnOrderId: numericId },
        { ncmReturnPickupOrderId: numericId },
        { ncmReturnDropoffOrderId: numericId },
      ],
    },
    orderBy: { createdAt: "desc" },
  });
  if (!returnRecord) return false;
  const leg = requestedLeg || (
    Number(returnRecord.ncmReturnPickupOrderId) === numericId ? "PICKUP" : "RETURN"
  );

  const happenedAt = timestamp && !Number.isNaN(new Date(timestamp).getTime()) ? new Date(timestamp) : new Date();
  await recordNcmStatusHistory({
    tx: prisma,
    ncmOrderId: numericId,
    contextType: "CUSTOMER_RETURN",
    leg,
    source,
    status,
    event,
    timestamp,
    rawJson: rawJson || { status, event, timestamp },
    customerReturnId: returnRecord.id,
  });
  if (
    Number(returnRecord.ncmReturnOrderId) === Number(returnRecord.originalNcmOrderId) &&
    returnRecord.ncmSubmissionAttemptedAt &&
    happenedAt < returnRecord.ncmSubmissionAttemptedAt
  ) return true;
  const { lifecycleStatus: nextStatus, returnPickupStatus: pickupStatus } = resolveCustomerReturnNcmState({
    currentStatus: returnRecord.lifecycleStatus,
    currentPickupStatus: returnRecord.returnPickupStatus,
    status,
    event,
    leg,
  });
  await prisma.$transaction(async (tx) => {
    if ([
      "PICKUP_COMPLETE",
      "SENT_FOR_DELIVERY",
      "DISPATCHED",
      "ARRIVED_AT_DESTINATION",
      "DELIVERED_TO_DISTRIBUTOR",
    ].includes(pickupStatus) || nextStatus === "RECEIVED_AT_WAREHOUSE") {
      await markCustomerReturnStockTransferDispatched(tx, {
        returnRecord,
        status: status || event,
        timestamp: happenedAt,
      });
    }
    if (nextStatus !== returnRecord.lifecycleStatus || pickupStatus !== returnRecord.returnPickupStatus) {
      await tx.customerReturn.update({
        where: { id: returnRecord.id },
        data: {
          lifecycleStatus: nextStatus,
          returnPickupStatus: pickupStatus,
          ...(pickupStatus === "PICKUP_COMPLETE" ? { returnPickupCompletedAt: returnRecord.returnPickupCompletedAt || happenedAt } : {}),
          ...(nextStatus === "RECEIVED_AT_WAREHOUSE"
            ? { distributorReceivedAt: returnRecord.distributorReceivedAt || happenedAt }
            : {}),
          ...(nextStatus === "RECEIVED_AT_WAREHOUSE" && Number(returnRecord.ncmReturnOrderId) === Number(returnRecord.originalNcmOrderId)
            ? { manufacturerReceivedAt: returnRecord.manufacturerReceivedAt || happenedAt }
            : {}),
        },
      });
      if (nextStatus === "RECEIVED_AT_WAREHOUSE" && returnRecord.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: returnRecord.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_RETURN",
          title: "NCM return delivered to hub",
          message: `NCM return waybill #${returnRecord.ncmReturnDropoffOrderId || returnRecord.ncmReturnOrderId} for order ${returnRecord.orderId} needs physical receipt and quality inspection.`,
          href: "/distributor/deliveries",
          entityType: "CustomerReturn",
          entityId: returnRecord.id,
          dedupeKey: `CUSTOMER_RETURN_NCM_RECEIVED:${returnRecord.id}`,
        });
      }
    }
    await addReturnEvent(tx, {
      returnId: returnRecord.id,
      eventType: `NCM_${String(status || event || "STATUS").toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 48)}`,
      fromStatus: returnRecord.lifecycleStatus,
      toStatus: nextStatus,
      actorId,
      actorRole,
      metadata: { ncmOrderId: numericId, leg, status, event, timestamp: happenedAt.toISOString(), source },
      idempotencyKey: `RETURN_NCM:${numericId}:${status || event}:${timestamp || "NO_TIMESTAMP"}`.slice(0, 191),
    }).catch((error) => {
      if (error.code !== "P2002") throw error;
    });
  }, { isolationLevel: "Serializable" });
  return true;
};

export const reconcileCustomerReturnNcmStatus = async ({
  returnId,
  adminId = null,
  refreshNcmCharges = false,
  fetchOrder = getOrder,
} = {}) => {
  const current = await prisma.customerReturn.findUnique({ where: { id: returnId } });
  if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
  if (current.deliveryRoute !== "NCM") {
    throw fail("Only NCM returns can be reconciled with the carrier.", "RETURN_NCM_RECONCILIATION_NOT_ALLOWED", 409);
  }
  const ncmOrderId = current.ncmReturnDropoffOrderId || current.ncmReturnOrderId;
  if (!Number.isSafeInteger(Number(ncmOrderId)) || Number(ncmOrderId) <= 0) {
    throw fail("The NCM return shipment has not been booked.", "RETURN_NCM_IDS_MISSING", 409);
  }

  const waybills = [
    ...(Number.isSafeInteger(Number(current.ncmReturnPickupOrderId)) && Number(current.ncmReturnPickupOrderId) > 0
      ? [{ ncmOrderId: Number(current.ncmReturnPickupOrderId), leg: "PICKUP" }]
      : []),
    { ncmOrderId: Number(ncmOrderId), leg: "RETURN" },
  ];
  let responses;
  try {
    responses = await Promise.all(waybills.map(async (waybill) => ({
      ...waybill,
      response: await getOrderStatus(waybill.ncmOrderId),
    })));
  } catch (error) {
    throw fail(
      `Could not reconcile all NCM return waybills: ${getNcmErrorMessage(error)}`,
      error.code || "NCM_RETURN_STATUS_LOOKUP_FAILED",
      502,
    );
  }
  const labelResponses = await Promise.allSettled(
    waybills.map(async (waybill) => ({
      ...waybill,
      response: await getOrderLabel(waybill.ncmOrderId),
    })),
  );
  let chargeRefresh = null;
  if (refreshNcmCharges && current.ncmChargeSource !== "NCM_ORDER_DETAIL") {
    const detailResults = await Promise.allSettled(
      waybills.map((waybill) => fetchOrder(waybill.ncmOrderId)),
    );
    const exactCharges = detailResults.map((result) => (
      result.status === "fulfilled" ? extractNcmDeliveryCharge(result.value.data) : null
    ));
    const hasExactCharges = exactCharges.length > 0 && exactCharges.every((charge) => charge !== null);
    chargeRefresh = {
      source: hasExactCharges ? "NCM_ORDER_DETAIL" : "NCM_ORDER_DETAIL_UNAVAILABLE",
      amount: hasExactCharges
        ? Number(exactCharges.reduce((total, charge) => total + charge, 0).toFixed(2))
        : null,
    };
  }
  const codByLeg = {};
  for (const labelResult of labelResponses) {
    if (labelResult.status !== "fulfilled") continue;
    const { leg, ncmOrderId: waybillId, response } = labelResult.value;
    const label = response?.data?.data || response?.data;
    const codText = typeof label?.cod_charge === "number"
      ? String(label.cod_charge)
      : String(label?.cod_charge ?? "").trim();
    if (/^\d{1,18}(?:\.\d{1,2})?$/.test(codText)) {
      codByLeg[leg] = new Prisma.Decimal(codText).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    }
  }
  await prisma.$transaction(async (tx) => {
    const latest = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!latest) return;
    const codPatch = {};
    if (latest.ncmReturnPickupCodCharge == null && codByLeg.PICKUP) {
      codPatch.ncmReturnPickupCodCharge = codByLeg.PICKUP;
    }
    if (latest.ncmReturnDropoffCodCharge == null && codByLeg.RETURN) {
      codPatch.ncmReturnDropoffCodCharge = codByLeg.RETURN;
    }
    const updateData = {
      ...codPatch,
      ...(chargeRefresh ? {
        ncmChargeSource: chargeRefresh.source,
        ncmDeliveryCharge: chargeRefresh.amount,
      } : {}),
    };
    let updatedReturn = latest;
    if (Object.keys(updateData).length) {
      updatedReturn = await tx.customerReturn.update({
        where: { id: returnId },
        data: updateData,
      });
    }
    if (
      chargeRefresh?.source === "NCM_ORDER_DETAIL" &&
      updatedReturn.inspectedAt
    ) {
      const payable = await createReturnExchangeSettlementPayable(tx, updatedReturn, "RETURN");
      if (payable) {
        await postReturnExchangeSettlementAccounting({
          operation: "RETURN",
          requestId: updatedReturn.id,
          payable,
          client: tx,
        });
      }
    }
    if (latest.refundPayer !== "NCM") {
      const refundAmount = new Prisma.Decimal(String(latest.approvedRefundAmount ?? latest.totalRefundAmount ?? 0))
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (refundAmount.greaterThan(0)) {
        const payable = await tx.accountPayable.findFirst({
          where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
          select: { id: true, status: true, paidAmount: true, remainingBalance: true },
        });
        if (!payable) {
          await tx.accountPayable.create({
            data: {
              title: `Customer Refund: RMA #${returnId.slice(0, 8)} (${latest.customerName || "Customer"})`,
              payeeName: latest.customerName || "Customer",
              category: "OPERATING_EXPENSE",
              referenceType: "CUSTOMER_REFUND",
              referenceId: returnId,
              totalAmount: refundAmount,
              paidAmount: 0,
              remainingBalance: refundAmount,
              status: "UNPAID",
              priority: "HIGH",
              notes: "Admin-approved customer refund reconciled. Settle this payable to pay the customer.",
            },
          });
        } else if (
          String(payable.status).toUpperCase() === "UNPAID" &&
          new Prisma.Decimal(String(payable.paidAmount || 0)).isZero()
        ) {
          await tx.accountPayable.update({
            where: { id: payable.id },
            data: { totalAmount: refundAmount, remainingBalance: refundAmount },
          });
        }
      }
    }
  }, { isolationLevel: "Serializable" });
  if (responses.some(({ response }) => !Array.isArray(response.data))) {
    throw fail("NCM returned an invalid status-history response for one or more return waybills.", "NCM_RETURN_STATUS_INVALID", 502);
  }
  const statusHistory = responses.flatMap(({ response, ncmOrderId: waybillId, leg }) => response.data
    .map((item, index) => ({
      status: typeof item?.status === "string" ? item.status.trim() : "",
      event: typeof item?.event === "string" ? item.event.trim() : "",
      timestamp: item?.added_time,
      index,
      time: item?.added_time ? new Date(item.added_time).getTime() : Number.NaN,
      ncmOrderId: waybillId,
      leg,
    })))
    .sort((left, right) => {
      if (!Number.isFinite(left.time)) return Number.isFinite(right.time) ? 1 : left.index - right.index;
      if (!Number.isFinite(right.time)) return -1;
      return left.time - right.time || left.index - right.index;
    });
  const validStatusHistory = statusHistory.filter(
    (item) => (item.status || item.event) && Number.isFinite(item.time),
  );
  let processedStatusCount = 0;

  for (const item of validStatusHistory) {
    const applied = await applyCustomerReturnNcmStatus({
      ncmOrderId: item.ncmOrderId,
      status: item.status,
      event: item.event,
      timestamp: item.timestamp,
      rawJson: item,
      source: "NCM_POLL",
      actorId: adminId,
      actorRole: "ADMIN",
      leg: item.leg,
    });
    if (applied) processedStatusCount += 1;
  }

  const shouldBackfillNcmRefundSubledger = current?.refundPayer === "NCM" &&
    current.refundStatus === "COMPLETED" &&
    Boolean(current.accountingJournalEntryId);
  const ncmRefundSubledgerReconciled = shouldBackfillNcmRefundSubledger
    ? await prisma.$transaction(async (tx) => {
      const latest = await tx.customerReturn.findUnique({ where: { id: returnId } });
      return reconcileNcmReturnRefundSubledgerFromJournal({
        client: tx,
        returnRecord: latest,
      });
    }, { isolationLevel: "Serializable" })
    : false;

  const skippedStatusCount = statusHistory.length - processedStatusCount;
  return {
    returnRecord: await prisma.customerReturn.findUnique({ where: { id: returnId } }),
    latestNcmStatus: validStatusHistory.at(-1)?.status || validStatusHistory.at(-1)?.event || null,
    processedStatusCount,
    skippedStatusCount,
    ncmRefundSubledgerReconciled,
    ncmChargeRefreshStatus: chargeRefresh?.source || null,
    ncmChargeRefreshMessage: chargeRefresh
      ? chargeRefresh.source === "NCM_ORDER_DETAIL"
        ? "Exact NCM return charges were verified."
        : "Exact NCM return charges are still unavailable; no estimated carrier fee was accrued."
      : null,
    partial: skippedStatusCount > 0,
    message: skippedStatusCount > 0
      ? `Reconciled ${processedStatusCount} of ${statusHistory.length} NCM status entries; ${skippedStatusCount} were missing usable status/timestamp data or were no longer applicable.`
      : `Reconciled ${processedStatusCount} NCM status entries.`,
  };
};

export const updateCustomerReturnRecordedNcmCod = async ({
  returnId,
  pickupCodCharge,
  dropoffCodCharge,
  adminId,
  reason,
}) => {
  const parseCod = (value, label) => {
    const text = String(value ?? "").trim();
    if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(text)) {
      throw fail(`${label} must be a non-negative amount with no more than two decimal places.`, "INVALID_NCM_RETURN_COD");
    }
    return new Prisma.Decimal(text).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  };
  if (String(reason || "").trim().length < 5) {
    throw fail("Enter a reason for updating the recorded COD values.", "ADJUSTMENT_REASON_REQUIRED");
  }
  const pickup = parseCod(pickupCodCharge, "Pickup COD");
  const dropoff = parseCod(dropoffCodCharge, "Drop-off COD");
  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current || current.deliveryRoute !== "NCM") throw fail("NCM return not found.", "RETURN_NOT_FOUND", 404);
    if (current.refundPayer === "NCM") throw fail("NCM-funded COD is carrier settlement data and cannot be changed as an Admin refund override.", "NCM_RETURN_COD_READ_ONLY");
    if (!pickup.isZero() || !dropoff.isZero()) {
      throw fail("For Admin-funded refunds, both recorded NCM pickup and drop-off COD values must stay at zero.", "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO", 409);
    }
    const updated = await tx.customerReturn.update({
      where: { id: returnId },
      data: {
        ncmReturnPickupCodCharge: pickup,
        ncmReturnDropoffCodCharge: dropoff,
      },
    });
    await addReturnEvent(tx, {
      returnId,
      eventType: "NCM_RETURN_RECORDED_COD_UPDATED",
      fromStatus: current.lifecycleStatus,
      toStatus: current.lifecycleStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: String(reason).trim(),
      metadata: {
        previousPickupCodCharge: current.ncmReturnPickupCodCharge == null ? null : String(current.ncmReturnPickupCodCharge),
        previousDropoffCodCharge: current.ncmReturnDropoffCodCharge == null ? null : String(current.ncmReturnDropoffCodCharge),
        pickupCodCharge: pickup.toFixed(2),
        dropoffCodCharge: dropoff.toFixed(2),
      },
      idempotencyKey: `RETURN:${returnId}:RECORDED_COD:${pickup.toFixed(2)}:${dropoff.toFixed(2)}:${Date.now()}`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

export const switchNcmCustomerReturnRefundToAdmin = async ({
  returnId,
  adminId,
  reason,
  actorContext,
}) => {
  const switchReason = String(reason || "").trim();
  if (!returnId || switchReason.length < 5) {
    throw fail("Enter a reason of at least five characters for switching the refund payer.", "REFUND_PAYER_SWITCH_REASON_REQUIRED");
  }

  const current = await prisma.customerReturn.findUnique({ where: { id: returnId } });
  if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
  if (
    current.deliveryRoute !== "NCM" ||
    current.refundPayer !== "NCM" ||
    current.refundStatus !== "PENDING" ||
    current.lifecycleStatus !== "RECEIVED_AT_WAREHOUSE" ||
    !current.distributorReceivedAt ||
    current.inspectedAt ||
    current.completedAt ||
    current.accountingJournalEntryId ||
    current.inventoryAccountingJournalEntryId
  ) {
    throw fail("Only a distributor-received, uninspected, unpaid NCM return with no posted accounting can be switched to Admin-funded.", "RETURN_REFUND_PAYER_SWITCH_LOCKED", 409);
  }

  const pickupId = Number(current.ncmReturnPickupOrderId);
  const dropoffId = Number(current.ncmReturnDropoffOrderId || current.ncmReturnOrderId);
  if (
    !Number.isSafeInteger(pickupId) ||
    pickupId <= 0 ||
    !Number.isSafeInteger(dropoffId) ||
    dropoffId <= 0 ||
    pickupId === dropoffId
  ) {
    throw fail("Both separate NCM pickup and distributor drop-off waybills must be registered before switching the refund payer.", "NCM_RETURN_WAYBILLS_REQUIRED", 409);
  }

  const [pickupResponse, dropoffResponse] = await Promise.all([
    getOrderLabel(pickupId),
    getOrderLabel(dropoffId),
  ]);
  const labels = [
    [pickupResponse?.data?.data || pickupResponse?.data, pickupId, "pickup"],
    [dropoffResponse?.data?.data || dropoffResponse?.data, dropoffId, "drop-off"],
  ];
  const codCharges = {};
  for (const [label, expectedId, role] of labels) {
    if (!label || Number(label.orderid ?? label.order_id ?? label.id) !== expectedId) {
      throw fail(`NCM did not return a valid label for the ${role} waybill ${expectedId}.`, "NCM_RETURN_WAYBILL_LABEL_INVALID", 409);
    }
    const codText = typeof label.cod_charge === "number" && Number.isFinite(label.cod_charge)
      ? String(label.cod_charge)
      : String(label.cod_charge ?? "").trim();
    if (!/^-?\d{1,18}(?:\.\d{1,2})?$/.test(codText)) {
      throw fail(`NCM returned an invalid COD amount for the ${role} waybill ${expectedId}.`, "NCM_RETURN_WAYBILL_COD_INVALID", 409);
    }
    codCharges[role] = new Prisma.Decimal(codText).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  }
  if (!codCharges.pickup.isZero() || !codCharges["drop-off"].isZero()) {
    throw fail("NCM's current pickup and drop-off labels must both report zero COD before switching this refund to Admin-funded.", "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO", 409);
  }

  const exchangeSettlement = parseObject(current.refundPolicySnapshot).exchangeSettlement;
  const payableAmount = new Prisma.Decimal(String(
    exchangeSettlement?.customerPayableAmount ?? current.approvedRefundAmount ?? current.totalRefundAmount ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!payableAmount.isFinite() || !payableAmount.isPositive()) {
    throw fail("The approved customer refund must be greater than zero before creating an Admin payable.", "RETURN_REFUND_AMOUNT_INVALID", 409);
  }

  return prisma.$transaction(async (tx) => {
    const latest = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (
      !latest ||
      latest.deliveryRoute !== "NCM" ||
      latest.refundPayer !== "NCM" ||
      latest.refundStatus !== "PENDING" ||
      latest.lifecycleStatus !== "RECEIVED_AT_WAREHOUSE" ||
      !latest.distributorReceivedAt ||
      (latest.approvedRefundAmount == null ? null : String(latest.approvedRefundAmount)) !==
        (current.approvedRefundAmount == null ? null : String(current.approvedRefundAmount)) ||
      Number(latest.ncmReturnPickupOrderId) !== pickupId ||
      Number(latest.ncmReturnDropoffOrderId || latest.ncmReturnOrderId) !== dropoffId ||
      latest.inspectedAt ||
      latest.completedAt ||
      latest.accountingJournalEntryId ||
      latest.inventoryAccountingJournalEntryId
    ) {
      throw fail("The return changed while NCM labels were being verified. Refresh and retry.", "RETURN_REFUND_PAYER_SWITCH_CONFLICT", 409);
    }

    const existingPayable = await tx.accountPayable.findFirst({
      where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
    });
    if (existingPayable && (
      existingPayable.status !== "UNPAID" ||
      !new Prisma.Decimal(String(existingPayable.paidAmount || 0)).isZero() ||
      !new Prisma.Decimal(String(existingPayable.remainingBalance || 0)).greaterThan(0)
    )) {
      throw fail("The customer refund payable already has payment activity and cannot be reassigned.", "RETURN_REFUND_PAYER_SWITCH_PAYMENT_EXISTS", 409);
    }

    const payable = existingPayable
      ? await tx.accountPayable.update({
        where: { id: existingPayable.id },
        data: {
          totalAmount: payableAmount,
          remainingBalance: payableAmount,
          notes: `${existingPayable.notes || ""}\nAdmin took over this NCM return refund. ${switchReason}`.trim(),
        },
      })
      : await tx.accountPayable.create({
        data: {
          title: `Customer Refund: RMA #${returnId.slice(0, 8)} (${latest.customerName || "Customer"})`,
          payeeName: latest.customerName || "Customer",
          category: "OPERATING_EXPENSE",
          referenceType: "CUSTOMER_REFUND",
          referenceId: returnId,
          totalAmount: payableAmount,
          paidAmount: 0,
          remainingBalance: payableAmount,
          status: "UNPAID",
          priority: "HIGH",
          notes: `Admin took over this NCM return refund. ${switchReason}`,
        },
      });

    const updateResult = await tx.customerReturn.updateMany({
      where: {
        id: returnId,
        deliveryRoute: "NCM",
        refundPayer: "NCM",
        refundStatus: "PENDING",
        lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
        distributorReceivedAt: { not: null },
        approvedRefundAmount: current.approvedRefundAmount,
        inspectedAt: null,
        completedAt: null,
        accountingJournalEntryId: null,
        inventoryAccountingJournalEntryId: null,
      },
      data: {
        refundPayer: "ADMIN",
        ncmReturnPickupCodCharge: codCharges.pickup,
        ncmReturnDropoffCodCharge: codCharges["drop-off"],
      },
    });
    if (updateResult.count !== 1) {
      throw fail("The return changed while the Admin refund payable was being created. Refresh and retry.", "RETURN_REFUND_PAYER_SWITCH_CONFLICT", 409);
    }

    await addReturnEvent(tx, {
      returnId,
      eventType: "NCM_REFUND_PAYER_SWITCHED_TO_ADMIN",
      fromStatus: current.lifecycleStatus,
      toStatus: current.lifecycleStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: switchReason,
      metadata: {
        previousRefundPayer: "NCM",
        refundPayer: "ADMIN",
        approvedCustomerRefund: payableAmount.toFixed(2),
        pickupCod: codCharges.pickup.toFixed(2),
        dropoffCod: codCharges["drop-off"].toFixed(2),
        pickupWaybillId: pickupId,
        dropoffWaybillId: dropoffId,
        payableId: payable.id,
      },
      idempotencyKey: `RETURN:${returnId}:NCM_REFUND_PAYER_SWITCHED_TO_ADMIN`,
    });
    await recordSystemAudit(actorContext, {
      action: "NCM_CUSTOMER_REFUND_PAYER_SWITCHED_TO_ADMIN",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: {
        refundPayer: "NCM",
        pickupCod: current.ncmReturnPickupCodCharge == null ? null : String(current.ncmReturnPickupCodCharge),
        dropoffCod: current.ncmReturnDropoffCodCharge == null ? null : String(current.ncmReturnDropoffCodCharge),
      },
      afterState: {
        refundPayer: "ADMIN",
        approvedCustomerRefund: payableAmount.toFixed(2),
        pickupCod: codCharges.pickup.toFixed(2),
        dropoffCod: codCharges["drop-off"].toFixed(2),
        payableId: payable.id,
        reason: switchReason,
      },
    }, { client: tx });

    return tx.customerReturn.findUnique({ where: { id: returnId } });
  }, { isolationLevel: "Serializable" });
};

export const resolveCustomerReturnException = async ({
  returnId,
  adminId,
  actorContext,
  action,
  reason,
  evidenceReference = null,
}) => {
  const normalizedAction = String(action || "").trim().toUpperCase();
  const resolutionReason = String(reason || "").trim();
  const evidence = String(evidenceReference || "").trim();
  if (!returnId || !adminId || !["RETRY", "CLOSE_UNFULFILLED"].includes(normalizedAction) || resolutionReason.length < 5) {
    throw fail("Choose a valid exception action and provide an Admin note of at least five characters.", "INVALID_RETURN_EXCEPTION_RESOLUTION");
  }
  if (evidence.length > 1000) {
    throw fail("Evidence reference must be 1000 characters or fewer.", "INVALID_RETURN_EXCEPTION_EVIDENCE");
  }

  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Return request not found.", "RETURN_NOT_FOUND", 404);
    if (!["APPROVED_BY_ADMIN", "DISTRIBUTOR_RETURN_PENDING", "DISTRIBUTOR_RETURN_PROCESSING", "NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"].includes(current.lifecycleStatus)) {
      throw fail("Only an approved return awaiting physical pickup or receipt can be resolved here.", "RETURN_EXCEPTION_NOT_ACTIONABLE", 409);
    }
    if (current.manufacturerReceivedAt || current.distributorReceivedAt || current.returnPickupCompletedAt) {
      throw fail("This return has physical handover or transit evidence. Use the receipt and inspection workflow instead of closing it as unfulfilled.", "RETURN_EXCEPTION_HANDOVER_RECORDED", 409);
    }
    const transfer = await tx.stockTransfer.findUnique({
      where: { customerReturnId: returnId },
      include: { shipments: true },
    });
    if (transfer?.dispatchedAt || transfer?.shipments?.some((shipment) =>
      ["DISPATCHED", "PARTIALLY_RECEIVED", "DELIVERED", "DISCREPANCY", "LOST"].includes(shipment.status)
    )) {
      throw fail("The linked return shipment has dispatched. Reconcile its custody before resolving the return.", "RETURN_EXCEPTION_SHIPMENT_IN_TRANSIT", 409);
    }

    if (normalizedAction === "RETRY") {
      const eventType = "ADMIN_RETURN_PICKUP_RETRY_REQUESTED";
      await addReturnEvent(tx, {
        returnId,
        eventType,
        fromStatus: current.lifecycleStatus,
        toStatus: current.lifecycleStatus,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: resolutionReason,
        metadata: { evidenceReference: evidence || null, carrierStatus: current.returnPickupStatus || null },
        idempotencyKey: `RETURN:${returnId}:${eventType}:${randomUUID()}`,
      });
      await recordSystemAudit(actorContext, {
        action: "CUSTOMER_RETURN_PICKUP_RETRY_REQUESTED",
        entityType: "CustomerReturn",
        entityId: returnId,
        beforeState: { lifecycleStatus: current.lifecycleStatus, returnPickupStatus: current.returnPickupStatus },
        afterState: { lifecycleStatus: current.lifecycleStatus, retryRequested: true },
      }, { client: tx });
      return tx.customerReturn.findUnique({ where: { id: returnId }, include: { events: { orderBy: { occurredAt: "asc" } } } });
    }

    if (current.deliveryRoute === "NCM" && !["PICKUP_FAILED", "CANCELLED"].includes(String(current.returnPickupStatus || "").toUpperCase())) {
      throw fail("Confirm NCM pickup failure or cancellation before closing this return; an active carrier request must not be closed as unfulfilled.", "RETURN_PICKUP_NOT_CONFIRMED_FAILED", 409);
    }
    const updated = await tx.customerReturn.updateMany({
      where: { id: returnId, lifecycleStatus: current.lifecycleStatus },
      data: {
        lifecycleStatus: "CLOSED_UNFULFILLED",
        refundStatus: "REJECTED",
        adminReviewerId: adminId,
        adminNotes: resolutionReason,
      },
    });
    if (updated.count !== 1) throw fail("The return changed while Admin was resolving it. Refresh and retry.", "RETURN_EXCEPTION_CONFLICT", 409);

    if (transfer) {
      await tx.stockTransferShipment.updateMany({
        where: { stockTransferId: transfer.id, status: { in: ["BOOKED", "BOOKING_FAILED", "CANCELLED"] } },
        data: { status: "CANCELLED" },
      });
      await tx.stockTransfer.updateMany({
        where: { id: transfer.id, status: { in: ["APPROVED", "CANCELLED"] } },
        data: { status: "CANCELLED", completedAt: new Date(), adminNote: `${transfer.adminNote || ""}\nClosed unfulfilled by Admin: ${resolutionReason}`.trim() },
      });
    }
    const requestEvent = await tx.customerReturnEvent.findFirst({
      where: { customerReturnId: returnId, eventType: { in: ["REQUESTED", "AUTO_APPROVED_BY_POLICY"] } },
      orderBy: { occurredAt: "asc" },
      select: { metadata: true },
    });
    await restoreMarketingCardRewardAfterReturnRejection({
      client: tx,
      rewardSnapshot: requestEvent?.metadata?.marketingCardReward,
      returnId,
    });
    await addReturnEvent(tx, {
      returnId,
      eventType: "CLOSED_UNFULFILLED",
      fromStatus: current.lifecycleStatus,
      toStatus: "CLOSED_UNFULFILLED",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: resolutionReason,
      metadata: {
        evidenceReference: evidence || null,
        returnPickupStatus: current.returnPickupStatus || null,
        noHandoverConfirmed: true,
        accountingEffect: "NONE",
      },
      idempotencyKey: `RETURN:${returnId}:CLOSED_UNFULFILLED`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_RETURN_CLOSED_UNFULFILLED",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: { lifecycleStatus: current.lifecycleStatus, refundStatus: current.refundStatus },
      afterState: { lifecycleStatus: "CLOSED_UNFULFILLED", refundStatus: "REJECTED", accountingEffect: "NONE" },
    }, { client: tx });
    return tx.customerReturn.findUnique({ where: { id: returnId }, include: { events: { orderBy: { occurredAt: "asc" } } } });
  }, { isolationLevel: "Serializable" });
};

export const recordLegacyReturn = async () => {
  throw fail("Directly completing customer returns is disabled. Create an RMA request, approve it, and complete inspection before refund or inventory changes.", "RETURN_WORKFLOW_REQUIRED", 409);
};

export const markCustomerReturnRefunded = async ({ returnId, adminId, actorContext }) => {
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current || current.lifecycleStatus !== "REFUND_PENDING") throw fail("Only an inspected return awaiting refund can be marked refunded.", "RETURN_REFUND_NOT_READY", 409);
    if (current.refundPayer === "DISTRIBUTOR") {
      throw fail("A distributor-funded refund can only be completed after Admin verifies the distributor's payment evidence.", "DISTRIBUTOR_REFUND_VERIFICATION_REQUIRED", 409);
    }
    const exchangeSettlement = parseObject(current.refundPolicySnapshot).exchangeSettlement;
    const refundAmount = new Prisma.Decimal(String(
      exchangeSettlement?.customerPayableAmount ?? current.approvedRefundAmount ?? current.totalRefundAmount ?? 0,
    ));
    let ncmPickupPaymentStatus = null;
    if (current.refundPayer === "NCM" && refundAmount.greaterThan(0)) {
      if (!current.ncmReturnPickupOrderId) {
        throw fail("The NCM refund pickup waybill is not registered.", "NCM_REFUND_PICKUP_REQUIRED", 409);
      }
      ncmPickupPaymentStatus = await tx.ncmStatusHistory.findFirst({
        where: {
          customerReturnId: returnId,
          contextType: "CUSTOMER_RETURN",
          leg: "PICKUP",
          ncmOrderId: Number(current.ncmReturnPickupOrderId),
        },
        orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
        select: { status: true, event: true, occurredAt: true },
      });
      if (!isSuccessfulNcmCustomerReturnPickupStatus(ncmPickupPaymentStatus?.status, ncmPickupPaymentStatus?.event)) {
        throw fail("The NCM pickup waybill has not reached a successful pickup status, so the NCM refund cannot be completed.", "NCM_REFUND_PICKUP_NOT_COMPLETED", 409);
      }
    }
    if (refundAmount.greaterThan(0) && current.refundPayer !== "NCM") {
      const payable = await tx.accountPayable.findFirst({
        where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
        orderBy: { createdAt: "desc" },
      });
      if (
        !payable ||
        payable.status !== "SETTLED" ||
        !new Prisma.Decimal(String(payable.remainingBalance ?? 0)).isZero()
      ) {
        throw fail("Settle the customer refund payable before completing the return.", "RETURN_REFUND_UNSETTLED", 409);
      }
    }
    if (new Prisma.Decimal(String(exchangeSettlement?.customerReceivableAmount || 0)).greaterThan(0)) {
      const exchangeSourceId = `EXCHANGE-${exchangeSettlement.exchangeRequestId}`;
      const receivable = await tx.accountingDocument.findUnique({
        where: { idempotencyKey: `CUSTOMER_EXCHANGE_EXCEPTION_RECEIVABLE:${exchangeSourceId}` },
        select: { remainingAmount: true, status: true },
      });
      if (
        !receivable ||
        receivable.status !== "PAID" ||
        !new Prisma.Decimal(String(receivable.remainingAmount)).isZero()
      ) {
        throw fail("The Admin-reviewed customer exchange balance must be collected before completing the converted return.", "RETURN_CUSTOMER_RECEIVABLE_UNSETTLED", 409);
      }
    }
    const result = await tx.customerReturn.updateMany({
      where: { id: returnId, lifecycleStatus: "REFUND_PENDING", refundStatus: "PENDING" },
      data: { lifecycleStatus: "REFUNDED", refundStatus: "COMPLETED", completedAt: new Date() },
    });
    if (result.count !== 1) throw fail("The return refund was already processed.", "RETURN_REFUND_CONFLICT", 409);
    if (current.orderId) {
      await tx.order.updateMany({
        where: { id: current.orderId },
        data: {
          status: "Returned",
          fulfillmentStatus: "returned",
        },
      });
      await reconcilePurchaseRewardsForOrderChange(tx, current.orderId);
    }
    await addReturnEvent(tx, {
      returnId,
      eventType: "REFUNDED",
      fromStatus: "REFUND_PENDING",
      toStatus: "REFUNDED",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: current.refundPayer === "NCM" ? "NCM pickup waybill reached a successful carrier status." : undefined,
      metadata: {
        refundPayer: current.refundPayer || "ADMIN",
        refundAmount: refundAmount.toFixed(2),
        ncmPickupPaymentStatus,
        ncmReturnPickupCodCharge: current.ncmReturnPickupCodCharge == null ? null : String(current.ncmReturnPickupCodCharge),
        ncmReturnDropoffCodCharge: current.ncmReturnDropoffCodCharge == null ? null : String(current.ncmReturnDropoffCodCharge),
      },
      idempotencyKey: `RETURN:${returnId}:REFUNDED`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_RETURN_REFUND_COMPLETED",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: { lifecycleStatus: current.lifecycleStatus, refundStatus: current.refundStatus },
      afterState: {
        lifecycleStatus: "REFUNDED",
        refundStatus: "COMPLETED",
        refundPayer: current.refundPayer || "ADMIN",
        refundAmount: refundAmount.toFixed(2),
        ncmPickupPaymentStatus,
      },
    }, { client: tx });
    return tx.customerReturn.findUnique({ where: { id: returnId } });
  });
  return updated;
};