import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { enqueueDeliveredSaleAccounting } from "./accountingOutboxService.js";
import { consumeDistributorOrderInventory } from "./distributorOrderInventoryService.js";
import { recordDistributorDeliveryAttempt } from "./distributorDeliveryAttemptService.js";
import { isDistributorLocalDeliveryEligible } from "./deliveryLocationService.js";
import { resolveActiveRateCard } from "./distributorRateCardService.js";
import { cancelUnfulfilledMarketingCardGiftForReturn } from "./giftService.js";
import {
  cancelUnpaidCustomerRefundPayable,
  postAdminCustomerRefundAccounting,
} from "./customerRefundAccountingService.js";
import {
  accrueDistributorDeliveryEarning,
  accrueDistributorStockTransferEarning,
  accrueDistributorServiceCharge,
  reverseDistributorHubSaleEarnings,
} from "./distributorServiceEarningService.js";
import {
  assertHubSaleReturnWithinWindow,
  isOnlineSelfDeliveryOrder,
  isDistributorHubSale,
} from "./distributorHubSaleReturnPolicy.js";
import { hasAdminReturnExchangeWindowOverride } from "./productReturnExchangeWindow.js";
import {
  createReturnExchangeSettlementPayable,
  postReturnExchangeSettlementAccounting,
} from "./returnExchangeSettlementService.js";
import {
  postDistributorHubSaleReturnAccounting,
  postDistributorReturnInventoryAccounting,
} from "./accountingPostingEngine.js";
import { createCustomerOrderNotification } from "./portalNotificationService.js";
import {
  assertDistributorOrderScansComplete,
  includeScannedUnitIds,
  includeScannedOrderPickUnitIds,
} from "./distributorOrderScanService.js";
import { reconcileReturnedUnitsForOrder } from "./serializedUnitReturnReconciliationService.js";
import { invalidateCustomerStatusCaches } from "./storefrontRedisCache.js";
import { syncProductStock } from "./stockSyncService.js";
import {
  applyInventoryMovement,
  ensureInventoryLocation,
} from "./inventoryLedgerService.js";
import { resolvePurchaseRewardOutcomesForOrder } from "./purchaseRewardService.js";
import {
  isDistributorDeliveryOtpEnabled,
  normalizeOrderCollectionAmount,
  verifyDistributorDeliveryOtp,
} from "./distributorDeliveryOtpService.js";
import {
  getOrderGrossPayableAmount,
  getOrderOutstandingAmount,
  getOrdersOutstandingAmounts,
  getOrderPrepaidAmount,
} from "./orderPaymentBalanceService.js";
import {
  allocateLineValueForQuantity,
  resolveOrderLineFinancialValues,
} from "./orderLinePricingService.js";
import { resolveReturnItemUnitCost } from "./returnUnitCostService.js";
import { runSerializableTransaction } from "../utils/serializableTransaction.js";

const parseJSON = (val, fallback = []) => {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
};

const normalize = (val) => String(val || "").trim().toLowerCase();
const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const returnQuantitiesBySku = (items) => {
  const parsedItems = parseJSON(items, []);
  if (!Array.isArray(parsedItems)) return null;
  const quantities = new Map();
  for (const item of parsedItems) {
    const productId = String(item.productId || item._id || item.id || "");
    const quantity = Number(item.quantity);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
    const key = `${productId}|${normalizeSkuKey(item.size)}|${normalizeSkuKey(item.color)}`;
    const total = (quantities.get(key) || 0) + quantity;
    if (!Number.isSafeInteger(total)) return null;
    quantities.set(key, total);
  }
  return quantities;
};

export const hasFullyReturnedAllOrderItems = (orderItems, returnItemSets = []) => {
  const purchased = returnQuantitiesBySku(orderItems);
  if (!purchased?.size) return false;
  const returned = new Map();
  for (const items of returnItemSets) {
    const quantities = returnQuantitiesBySku(items);
    if (!quantities) return false;
    for (const [key, quantity] of quantities) {
      const total = (returned.get(key) || 0) + quantity;
      if (!Number.isSafeInteger(total)) return false;
      returned.set(key, total);
    }
  }
  return purchased.size === returned.size &&
    [...purchased].every(([key, quantity]) => returned.get(key) === quantity);
};

const serializeOrder = (order) => ({
  ...order,
  date: order.date == null ? order.date : Number(order.date),
});
const SELF_DELIVERY_STATUSES = [
  "on_hold",
  "package_details_complete",
  "ready_for_pickup",
  "Ready for Pickup",
  "dispatched",
  "Dispatched",
  "on_the_way",
  "On the Way",
  "out_for_delivery",
  "customer_not_found",
  "Customer Not Found",
  "undelivered",
  "Undelivered",
  "partially_delivered",
  "Partially Delivered",
  "delivered",
  "Delivered",
  "returned",
  "Returned",
  "return_requested",
];

const fail = (message, statusCode = 400, code = "SELF_DELIVERY_ERROR") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

export const normalizeReturnedItemCondition = (value) => {
  const condition = String(value || "GOOD").trim().toUpperCase();
  if (!["GOOD", "RESTOCKABLE", "DAMAGED", "SCRAP", "DEFECTIVE"].includes(condition)) {
    throw fail("Return condition must be good/restockable or damaged/defective.", 400, "INVALID_RETURN_CONDITION");
  }
  return ["DAMAGED", "SCRAP", "DEFECTIVE"].includes(condition) ? "DAMAGED" : "RESTOCKABLE";
};

const SAFE_NCM_DRAFT_STATES = new Set(["READY_TO_DELIVER", "SUBMISSION_PENDING", "SUBMISSION_FAILED", "CANCELLED"]);
const ncmSubmissionMayHaveReachedCarrier = async (deliveryOrderId, client) => client.ncmRequestAttempt.findFirst({
  where: {
    deliveryOrderId,
    OR: [
      { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
      { result: "FAILED", OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }] },
    ],
  },
  select: { id: true },
});

const getSafeNcmDraft = async (assignment, client) => {
  const ncmDelivery = await client.deliveryOrder.findUnique({
    where: { orderId: assignment.orderId },
    select: { id: true, state: true, ncmOrderId: true },
  });
  if (!ncmDelivery) return null;
  const submissionAttempt = await ncmSubmissionMayHaveReachedCarrier(ncmDelivery.id, client);
  if (
    ncmDelivery.ncmOrderId != null ||
    submissionAttempt ||
    !SAFE_NCM_DRAFT_STATES.has(String(ncmDelivery.state || "").toUpperCase())
  ) {
    throw fail("This order already has an NCM pickup in progress and cannot be handled as self-delivery.", 409, "NCM_DELIVERY_EXISTS");
  }
  return ncmDelivery;
};

const ensureNoNcmDelivery = async (assignment, client) => {
  await getSafeNcmDraft(assignment, client);
};

const ensureSelfDeliveryAssignment = async (assignment, client) => {
  if (normalize(assignment.deliveryType || "SELF_DELIVERY") !== "self_delivery") {
    throw fail("This order is assigned to NCM, not distributor self-delivery.", 409, "NOT_SELF_DELIVERY");
  }
  await ensureNoNcmDelivery(assignment, client);
};

/**
 * Sequential State Machine for Distributor Self-Delivery
 * Allowed: Initial/Assigned -> Dispatched -> On the Way -> Delivered
 */
const ALLOWED_INITIAL_STATES = new Set([
  "assigned",
  "pending_acceptance",
  "accepted",
  "packed",
  "package_details_complete",
  "ready_for_pickup",
  "on_hold",
]);

export const validateSelfDeliveryTransition = (currentStatus, targetStatus) => {
  const current = normalize(currentStatus);
  const target = normalize(targetStatus);

  if (target === "dispatched") {
    if (ALLOWED_INITIAL_STATES.has(current) || current === "dispatched") {
      return { valid: true, canonicalStatus: "Dispatched", internalStatus: "dispatched" };
    }
    return {
      valid: false,
      message: `Cannot dispatch order in current state '${currentStatus}'. Order must be assigned first.`,
    };
  }

  if (target === "on_the_way" || target === "on the way" || target === "out_for_delivery") {
    if (current === "dispatched" || current === "on_the_way" || current === "on the way" || current === "customer_not_found" || current === "undelivered" || current === "partially_delivered") {
      return { valid: true, canonicalStatus: "On the Way", internalStatus: "on_the_way" };
    }
    return {
      valid: false,
      message: `Cannot move order to 'On the Way'. Order must be 'Dispatched' first (current: '${currentStatus}').`,
    };
  }

  if (target === "customer_not_found" || target === "customer not found" || target === "undelivered" || target === "failed") {
    if (current === "on_the_way" || current === "on the way" || current === "dispatched" || current === "customer_not_found" || current === "undelivered" || current === "partially_delivered") {
      return { valid: true, canonicalStatus: "Customer Not Found", internalStatus: "customer_not_found" };
    }
    return {
      valid: false,
      message: `Cannot mark 'Customer Not Found'. Order must be 'On the Way' or 'Dispatched' first (current: '${currentStatus}').`,
    };
  }

  if (target === "delivered") {
    if (current === "on_the_way" || current === "on the way" || current === "dispatched" || current === "customer_not_found" || current === "undelivered" || current === "partially_delivered" || current === "delivered") {
      return { valid: true, canonicalStatus: "Delivered", internalStatus: "delivered" };
    }
    return {
      valid: false,
      message: `Cannot mark order 'Delivered'. Order must be 'On the Way' or 'Dispatched' first (current: '${currentStatus}').`,
    };
  }

  return {
    valid: false,
    message: `Invalid target status '${targetStatus}'. Self-delivery sequence is Dispatched -> On the Way -> Delivered.`,
  };
};

/**
 * List orders assigned to this Distributor hub
 */
export const listAssignedDistributorOrders = async ({
  distributorId,
  status = "all",
  page = 1,
  limit = 20,
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400);

  const numPage = Math.max(1, Number(page || 1));
  const numLimit = Math.min(100, Math.max(1, Number(limit || 20)));
  const skip = (numPage - 1) * numLimit;

  const where = {
    distributorId,
    status: { in: SELF_DELIVERY_STATUSES },
  };
  if (status && status !== "all") {
    const norm = normalize(status);
    if (norm === "assigned") where.status = { in: ["ready_for_pickup", "Ready for Pickup"] };
    else if (norm === "on_hold") where.status = { in: ["on_hold", "ON_HOLD"] };
    else if (norm === "dispatched") where.status = { in: ["dispatched", "Dispatched"] };
    else if (norm === "on_the_way" || norm === "on the way") where.status = { in: ["on_the_way", "On the Way", "out_for_delivery"] };
    else if (norm === "delivered") where.status = { in: ["delivered", "Delivered"] };
    else if (norm === "partially_delivered" || norm === "partial") where.status = { in: ["partially_delivered", "Partially Delivered"] };
    else if (norm === "customer_not_found" || norm === "undelivered" || norm === "customer not found") where.status = { in: ["customer_not_found", "Customer Not Found", "undelivered", "Undelivered"] };
    else if (norm === "returned") where.status = { in: ["returned", "Returned", "return_requested"] };
    else where.status = status;
  }

  const assignments = await client.orderAssignment.findMany({
    where,
    orderBy: { assignedAt: "desc" },
    include: {
      distributor: { select: { id: true, name: true, city: true, phone: true } },
    },
  });

  const assignmentOrderIds = assignments.map((assignment) => assignment.orderId);
  const ncmDeliveries = assignmentOrderIds.length
    ? await client.deliveryOrder.findMany({
        where: { orderId: { in: assignmentOrderIds } },
        select: { orderId: true, state: true, ncmOrderId: true },
      })
    : [];
  const ncmOrderIds = new Set(ncmDeliveries
    .filter((delivery) => delivery.ncmOrderId != null || String(delivery.state || "").toUpperCase() !== "CANCELLED")
    .map((delivery) => delivery.orderId));
  const selfDeliveryAssignments = assignments.filter((assignment) =>
    normalize(assignment.deliveryType || "SELF_DELIVERY") === "self_delivery" &&
    !ncmOrderIds.has(assignment.orderId) &&
    (
      normalize(assignment.status) !== "package_details_complete" ||
      parseJSON(assignment.notes, {}).deliveryOnHold === true
    )
  );
  const total = selfDeliveryAssignments.length;
  const pageAssignments = selfDeliveryAssignments.slice(skip, skip + numLimit);
  const orderIds = pageAssignments.map((assignment) => assignment.orderId);
  const orders = await client.order.findMany({
    where: { id: { in: orderIds } },
    include: {
      assignedGift: true,
    },
  });
  const orderMap = new Map(orders.map((o) => [o.id, o]));
  const unpaidCodOrders = orders.filter((order) =>
    String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment
  );
  const codAmountByOrderId = await getOrdersOutstandingAmounts(client, unpaidCodOrders, {
    includeVerifiedCustomerCollections: true,
  });
  const hasPartialDelivery = pageAssignments.some((assignment) =>
    normalize(assignment.status) === "partially_delivered");
  const attemptRows = hasPartialDelivery && client.distributorDeliveryFulfillmentAttempt?.findMany
    ? await client.distributorDeliveryFulfillmentAttempt.findMany({
        where: { assignmentId: { in: pageAssignments.map((assignment) => assignment.id) } },
        orderBy: [{ assignmentId: "asc" }, { attemptNumber: "asc" }],
      })
    : [];
  const attemptsByAssignment = new Map();
  for (const attempt of attemptRows) {
    const list = attemptsByAssignment.get(attempt.assignmentId) || [];
    list.push(attempt);
    attemptsByAssignment.set(attempt.assignmentId, list);
  }

  const enriched = pageAssignments.map((assignment) => {
    const order = orderMap.get(assignment.orderId);
    const orderItems = order ? parseJSON(order.items, []) : [];
    const completedBySku = new Map();
    for (const attempt of attemptsByAssignment.get(assignment.id) || []) {
      for (const deliveredItem of parseJSON(attempt.deliveredItems, [])) {
        const key = `${String(deliveredItem.productId || "")}|${normalizeSkuKey(deliveredItem.size)}|${normalizeSkuKey(deliveredItem.color)}`;
        completedBySku.set(key, (completedBySku.get(key) || 0) + Number(deliveredItem.quantity || 0));
      }
    }
    const remainingItems = orderItems.flatMap((item) => {
      const productId = String(item.productId || item._id || item.id || "");
      const key = `${productId}|${normalizeSkuKey(item.size)}|${normalizeSkuKey(item.color)}`;
      const remainingQuantity = Number(item.quantity ?? item.qty ?? 1) - (completedBySku.get(key) || 0);
      return remainingQuantity > 0 ? [{ ...item, productId, quantity: remainingQuantity }] : [];
    });
    return {
      assignmentId: assignment.id,
      orderId: assignment.orderId,
      status: assignment.status,
      deliveryType: assignment.deliveryType || "SELF_DELIVERY",
      assignedAt: assignment.assignedAt,
      acceptedAt: assignment.acceptedAt,
      dispatchedAt: assignment.dispatchedAt,
      onTheWayAt: assignment.onTheWayAt,
      deliveredAt: assignment.deliveredAt,
      returnedAt: assignment.returnedAt,
      notes: parseJSON(assignment.notes, assignment.notes),
      onHold: normalize(assignment.status) === "on_hold" && parseJSON(assignment.notes, {}).deliveryOnHold === true,
      deliveryAttempts: attemptsByAssignment.get(assignment.id) || [],
      remainingItems,
      order: order
        ? {
            id: order.id,
            userId: order.userId,
            amount: order.amount,
            deliveryFee: order.deliveryFee,
            loyaltyDiscount: order.loyaltyDiscount,
            rewardApplied: order.rewardApplied,
            status: order.status,
            fulfillmentStatus: order.fulfillmentStatus,
            paymentMethod: order.paymentMethod,
            payment: order.payment,
            codAmountDue: codAmountByOrderId.has(order.id)
              ? codAmountByOrderId.get(order.id).toFixed(2)
              : null,
            date: order.date ? String(order.date) : null,
            address: parseJSON(order.address, {}),
            items: orderItems,
            assignedGift: order.assignedGift || null,
          }
        : null,
    };
  });
  const rateCard = await resolveActiveRateCard({ distributorId, client });
  const expectedDeliveryCharge = Number(rateCard.deliveryCharge || 0);

  return {
    success: true,
    orders: enriched.map((assignment) => ({
      ...assignment,
      expectedDeliveryCharge,
    })),
    pagination: {
      page: numPage,
      limit: numLimit,
      total,
      pages: Math.ceil(total / numLimit),
    },
  };
};

export const markDistributorSelfDeliveryReady = async ({
  distributorId,
  assignmentIdOrOrderId,
  actorContext = {},
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400);
  if (!assignmentIdOrOrderId) throw fail("Order or Assignment ID is required.", 400);

  const assignment = await client.orderAssignment.findFirst({
    where: {
      OR: [{ id: assignmentIdOrOrderId }, { orderId: assignmentIdOrOrderId }],
      distributorId,
    },
  });
  if (!assignment) throw fail("Assigned order not found for this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
  if (assignment.paperBillStatus === "NOT_SELECTED") {
    throw fail("Record the customer's physical bill choice before selecting distributor self-delivery.", 409, "PAPER_BILL_CHOICE_REQUIRED");
  }

  const order = await client.order.findUnique({ where: { id: assignment.orderId } });
  if (!order) throw fail("Order not found.", 404);

  if (
    normalize(assignment.status) === "ready_for_pickup" &&
    normalize(assignment.deliveryType) === "self_delivery"
  ) {
    await ensureSelfDeliveryAssignment(assignment, client);
    return { success: true, duplicate: true, assignment, order: serializeOrder(order) };
  }

  const heldForDelivery = normalize(assignment.status) === "on_hold" &&
    parseJSON(assignment.notes, {}).deliveryOnHold === true;
  if (normalize(assignment.status) !== "package_details_complete" && !heldForDelivery) {
    throw fail("Complete package details before selecting distributor self-delivery.", 409, "INVALID_SELF_DELIVERY_STATE");
  }

  const address = parseJSON(order.address, {});
  const distributor = await client.distributor.findUnique({
    where: { id: distributorId },
    include: {
      locations: {
        where: { isActive: true },
        select: { province: true, district: true },
      },
    },
  });
  if (!isDistributorLocalDeliveryEligible({ customerAddress: address, distributor: distributor || {} })) {
    throw fail(
      "Self-delivery is available only when the customer and distributor share a district or the same city.",
      409,
      "SELF_DELIVERY_DISTRICT_MISMATCH",
    );
  }

  await getSafeNcmDraft(assignment, client);

  return client.$transaction(async (tx) => {
    const ncmDraft = await getSafeNcmDraft(assignment, tx);
    if (ncmDraft && ncmDraft.state !== "CANCELLED") {
      const deliveryUpdated = await tx.deliveryOrder.updateMany({
        where: { id: ncmDraft.id, state: ncmDraft.state, ncmOrderId: null },
        data: { state: "CANCELLED" },
      });
      if (deliveryUpdated.count !== 1) {
        throw fail("The NCM delivery draft changed while switching delivery methods. Refresh and retry.", 409, "DELIVERY_METHOD_CHANGED");
      }
      const now = new Date();
      await tx.deliveryEvent.create({
        data: {
          deliveryOrderId: ncmDraft.id,
          orderId: assignment.orderId,
          source: "DISTRIBUTOR",
          eventType: "LOCAL_NCM_DRAFT_CANCELLED_FOR_SELF_DELIVERY",
          fromState: ncmDraft.state,
          toState: "CANCELLED",
          actorId: actorContext.actorId || distributorId,
          idempotencyKey: `self-delivery-method-switch:${ncmDraft.id}:${now.getTime()}`,
        },
      });
    }
    const assignmentNotes = parseJSON(assignment.notes, {});
    const claimed = await tx.orderAssignment.updateMany({
      where: {
        id: assignment.id,
        status: assignment.status,
        deliveryType: assignment.deliveryType,
      },
      data: {
        deliveryType: "SELF_DELIVERY",
        status: "ready_for_pickup",
        ...(heldForDelivery ? {
          notes: JSON.stringify({
            ...assignmentNotes,
            deliveryOnHold: false,
            deliveryMethodChangedAt: new Date().toISOString(),
          }),
        } : {}),
      },
    });
    if (claimed.count !== 1) {
      throw fail("The delivery method changed while you were selecting self-delivery. Refresh and try again.", 409, "DELIVERY_METHOD_CHANGED");
    }

    const updatedAssignment = {
      ...assignment,
      deliveryType: "SELF_DELIVERY",
      status: "ready_for_pickup",
    };
    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: { fulfillmentStatus: "ready_for_pickup" },
    });

    await recordSystemAudit(
      {
        actorId: actorContext.actorId || distributorId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
        ...actorContext,
      },
      {
        action: "DISTRIBUTOR_SELF_DELIVERY_SELECTED",
        entityType: "Order",
        entityId: order.id,
        beforeState: { status: assignment.status, deliveryType: assignment.deliveryType },
        afterState: {
          status: updatedAssignment.status,
          deliveryType: updatedAssignment.deliveryType,
          cancelledLocalNcmDraft: Boolean(ncmDraft && ncmDraft.state !== "CANCELLED"),
        },
      },
      { client: tx },
    );

    return {
      success: true,
      message: "Order is ready for distributor self-delivery.",
      assignment: updatedAssignment,
      order: serializeOrder(updatedOrder),
    };
  });
};

/**
 * Update Self-Delivery Status sequentially (Dispatched -> On the Way -> Delivered)
 */
export const updateSelfDeliveryStatus = async ({
  distributorId,
  assignmentIdOrOrderId,
  status,
  otpCode = null,
  collectionAmount = null,
  collectionConfirmed = false,
  deliveredItems = null,
  idempotencyKey = null,
  paymentMethod = "CASH",
  deliveryContext = null,
  notificationConfig,
  notes = null,
  actorContext = {},
  accrueDeliveryEarning = accrueDistributorDeliveryEarning,
  accrueStockTransferEarning = accrueDistributorStockTransferEarning,
  client = prisma,
  executeInTransaction = false,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400);
  if (!assignmentIdOrOrderId) throw fail("Order or Assignment ID is required.", 400);
  if (!status) throw fail("Target status is required.", 400);
  if (normalize(status) === "delivered" && Array.isArray(deliveredItems)) {
    return recordDistributorDeliveryAttempt({
      distributorId,
      assignmentIdOrOrderId,
      deliveredItems,
      idempotencyKey,
      otpCode,
      collectionAmount,
      collectionConfirmed,
      paymentMethod,
      notificationConfig,
      notes,
      actorContext,
      accrueDeliveryEarning,
      accrueStockTransferEarning,
      client,
    });
  }

  const assignment = await client.orderAssignment.findFirst({
    where: {
      OR: [{ id: assignmentIdOrOrderId }, { orderId: assignmentIdOrOrderId }],
      distributorId,
    },
  });

  if (!assignment) {
    throw fail("Assigned order not found for this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
  }
  if (
    String(status).trim().toLowerCase() === "dispatched" &&
    assignment.paperBillStatus === "NOT_SELECTED"
  ) {
    throw fail("Record the customer's physical bill choice before dispatching this order.", 409, "PAPER_BILL_CHOICE_REQUIRED");
  }
  await ensureSelfDeliveryAssignment(assignment, client);

  const transition = validateSelfDeliveryTransition(assignment.status, status);
  if (!transition.valid) {
    throw fail(transition.message, 409, "INVALID_STATUS_TRANSITION");
  }

  const { canonicalStatus, internalStatus } = transition;
  const now = new Date();

  const execute = async (tx) => {
    let accountingStatus = null;
    const order = await tx.order.findUnique({
      where: { id: assignment.orderId },
    });
    if (!order) throw fail("Order not found.", 404);

    const assignmentUpdateData = {
      status: internalStatus,
    };
    const orderUpdateData = {
      fulfillmentStatus: internalStatus === "on_the_way" ? "out_for_delivery" : internalStatus,
      status: canonicalStatus,
    };

    if (notes) {
      const prevNotes = parseJSON(assignment.notes, {});
      assignmentUpdateData.notes = JSON.stringify(
        typeof prevNotes === "object" ? { ...prevNotes, statusNote: notes, updatedAt: now } : { note: notes }
      );
    }

    if (internalStatus === "dispatched") {
      assignmentUpdateData.dispatchedAt = now;
      const prevNotes = parseJSON(assignment.notes, {});
      assignmentUpdateData.notes = JSON.stringify({
        ...prevNotes,
        deliveryOnHold: false,
        deliveryDispatchedAt: now.toISOString(),
      });
    } else if (internalStatus === "on_the_way") {
      assignmentUpdateData.onTheWayAt = now;
    } else if (internalStatus === "delivered") {
      assignmentUpdateData.deliveredAt = now;
      const isUnpaidCod = String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment;
      let collectionVerified = false;
      if (isUnpaidCod) {
        const outstandingAmount = await getOrderOutstandingAmount(tx, order, {
          includeVerifiedCustomerCollections: true,
        });
        if (!outstandingAmount.greaterThan(0)) {
          throw fail("No COD balance remains for this order.", 409, "COD_BALANCE_ALREADY_SETTLED");
        }
        let collection;
        const otpRequired = isDistributorDeliveryOtpEnabled(notificationConfig);
        if (!otpRequired && collectionConfirmed !== true) {
          return {
            deliveryOtpError: fail(
              "Confirm that you collected the full COD amount before completing delivery.",
              400,
              "COD_COLLECTION_CONFIRMATION_REQUIRED",
            ),
          };
        }
        if (!actorContext.actorId) {
          throw fail("An authenticated collection actor is required.", 401, "COLLECTION_ACTOR_REQUIRED");
        }
        if (otpRequired) {
          collection = await verifyDistributorDeliveryOtp({
            tx,
            distributorId,
            order,
            code: otpCode,
            collectionAmount,
            paymentMethod,
            actorId: actorContext.actorId,
            now,
          });
          if (collection.error) return { deliveryOtpError: collection.error };
        } else {
          const normalizedPaymentMethod = String(paymentMethod || "").trim().toUpperCase();
          if (normalizedPaymentMethod !== "CASH") {
            return {
              deliveryOtpError: fail("COD collection at delivery must be recorded as cash.", 400, "INVALID_PAYMENT_METHOD"),
            };
          }
          collection = {
            collectionAmount: normalizeOrderCollectionAmount(order, collectionAmount),
            paymentMethod: normalizedPaymentMethod,
          };
        }
        if (!new Prisma.Decimal(String(collection.collectionAmount)).eq(outstandingAmount)) {
          throw fail("COD collection must match the remaining customer balance.", 400, "INVALID_COLLECTION_AMOUNT");
        }
        collectionVerified = otpRequired;
        const collectionIdempotencyKey = deliveryContext?.collectionIdempotencyKey ||
          `delivery-collection:${order.id}`;
        await tx.distributorCashEvent.create({
          data: {
            distributorId,
            orderId: order.id,
            deliveryManifestStopId: deliveryContext?.stopId || null,
            deliveryDriverId: deliveryContext?.driverId || null,
            eventType: "CUSTOMER_COLLECTION",
            amount: collection.collectionAmount,
            expectedAmount: outstandingAmount,
            status: otpRequired ? "VERIFIED" : "PENDING_VERIFICATION",
            paymentMethod: collection.paymentMethod,
            idempotencyKey: collectionIdempotencyKey,
            occurredAt: now,
            recordedByAccountId: actorContext.actorId || null,
            ...(otpRequired
              ? {
                  verifiedByAccountId: actorContext.actorId || null,
                  verifiedAt: now,
                }
              : {}),
            notes: otpRequired
              ? "Customer COD collection confirmed by delivery OTP."
              : "Customer COD collection declared by distributor; SMS OTP was disabled.",
          },
        });
      }
      const distributor = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: { id: true, name: true },
      });
      if (!distributor) throw fail("Distributor profile not found.", 404, "DISTRIBUTOR_NOT_FOUND");
      const orderItemsWithScannedUnits = await includeScannedOrderPickUnitIds({
        tx,
        distributorId,
        assignmentId: assignment.id,
        items: parseJSON(order.items, []),
      });
      const inventoryConsumption = await consumeDistributorOrderInventory({
        tx,
        orderId: order.id,
        distributorId,
        assignmentId: assignment.id,
        items: orderItemsWithScannedUnits,
        actorId: actorContext.actorId || distributorId,
      });
      orderUpdateData.items = inventoryConsumption.accountingItems;
      await accrueDeliveryEarning({
        distributorId: distributor.id,
        distributorName: distributor.name,
        assignmentId: assignment.id,
        orderId: order.id,
        inventoryItems: inventoryConsumption.accountingItems,
        effectiveAt: now,
        client: tx,
      });
      await accrueStockTransferEarning({
        distributorId: distributor.id,
        distributorName: distributor.name,
        assignmentId: assignment.id,
        orderId: order.id,
        items: inventoryConsumption.accountingItems,
        effectiveAt: now,
        client: tx,
      });
      if (collectionVerified) {
        const verifiedCollections = await tx.distributorCashEvent.aggregate({
          where: {
            orderId: order.id,
            eventType: "CUSTOMER_COLLECTION",
            status: { in: ["VERIFIED", "POSTED"] },
          },
          _sum: { amount: true },
        });
        const prepaidAmount = await getOrderPrepaidAmount(tx, order.id);
        const totalSettled = new Prisma.Decimal(String(verifiedCollections._sum.amount || 0)).plus(prepaidAmount);
        if (totalSettled.gte(getOrderGrossPayableAmount(order))) {
          orderUpdateData.payment = true;
        }
      }

      const accountingEvent = await enqueueDeliveredSaleAccounting(
        {
          order: {
            ...order,
            ...orderUpdateData,
            deliveredAt: now,
            collectionDistributorId: isUnpaidCod ? distributorId : null,
          },
        },
        { client: tx },
      );
      accountingStatus = accountingEvent.status;
    }

    const assignmentClaim = await tx.orderAssignment.updateMany({
      where: { id: assignment.id, status: assignment.status },
      data: assignmentUpdateData,
    });
    if (assignmentClaim.count !== 1) {
      throw fail("Order delivery status changed concurrently. Refresh and retry.", 409, "DELIVERY_STATUS_CONFLICT");
    }
    const updatedAssignment = { ...assignment, ...assignmentUpdateData };

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: orderUpdateData,
    });
    await resolvePurchaseRewardOutcomesForOrder(tx, order.id);
    if (order.userId) {
      await createCustomerOrderNotification(tx, {
        customerProfileId: order.userId,
        category: "ORDER_STATUS",
        title: "Order delivery update",
        message: `Your order ${order.orderReference || order.id} is now ${canonicalStatus.toLowerCase()}.`,
        href: "/orders",
        entityType: "Order",
        entityId: order.id,
        dedupeKey: `SELF_DELIVERY_STATUS:${order.id}:${internalStatus}`,
      });
    }

    await recordSystemAudit(
      {
        actorId: actorContext.actorId || distributorId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
        ...actorContext,
      },
      {
        action: `DISTRIBUTOR_SELF_DELIVERY_${internalStatus.toUpperCase()}`,
        entityType: "Order",
        entityId: order.id,
        beforeState: { status: assignment.status, fulfillmentStatus: order.fulfillmentStatus },
        afterState: { status: internalStatus, fulfillmentStatus: orderUpdateData.fulfillmentStatus },
      },
      { client: tx }
    );

    return {
      success: true,
      message: `Order status successfully updated to '${canonicalStatus}'.`,
      assignment: updatedAssignment,
      order: serializeOrder(updatedOrder),
      ...(accountingStatus ? { accountingStatus } : {}),
    };
  };
  const result = executeInTransaction
    ? await execute(client)
    : await runSerializableTransaction(client, execute);
  if (result?.deliveryOtpError) throw result.deliveryOtpError;
  if (!executeInTransaction && internalStatus === "delivered") {
    await invalidateCustomerStatusCaches();
  }
  return result;
};

export const dispatchDistributorSelfDeliveryOrders = async ({
  distributorId,
  assignmentIds,
  actorContext = {},
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400);
  if (!Array.isArray(assignmentIds) || assignmentIds.length === 0) {
    throw fail("Select at least one self-delivery order to dispatch.");
  }
  if (assignmentIds.length > 50) {
    throw fail("A maximum of 50 orders can be dispatched in one batch.");
  }

  const uniqueIds = [...new Set(assignmentIds.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!uniqueIds.length) throw fail("Select at least one valid order.");

  const results = [];
  for (const assignmentId of uniqueIds) {
    let orderId = null;
    try {
      const assignment = await client.orderAssignment.findFirst({
        where: { id: assignmentId, distributorId },
        select: { orderId: true },
      });
      if (!assignment) {
        throw fail("Order assignment not found in this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
      }
      orderId = assignment.orderId;
      const result = await updateSelfDeliveryStatus({
        distributorId,
        assignmentIdOrOrderId: assignmentId,
        status: "Dispatched",
        actorContext,
        client,
      });
      results.push({ assignmentId, orderId, success: true, status: result.assignment.status });
    } catch (error) {
      results.push({
        assignmentId,
        ...(orderId ? { orderId } : {}),
        success: false,
        code: error.code || "SELF_DELIVERY_DISPATCH_FAILED",
        message: error.message || "Self-delivery dispatch failed.",
      });
    }
  }

  const successful = results.filter((result) => result.success).length;
  return {
    success: successful === results.length,
    partial: successful > 0 && successful < results.length,
    message: successful === results.length
      ? `Dispatched ${successful} order${successful === 1 ? "" : "s"}.`
      : successful > 0
        ? `Dispatched ${successful} of ${results.length} orders. Review failed orders before retrying.`
        : "None of the selected orders could be dispatched.",
    results,
  };
};

/**
 * Process Self-Delivery Customer Return, QA, stock restocking/damage write-off, and notify Admin
 */
export const processSelfDeliveryReturn = async ({
  distributorId,
  assignmentIdOrOrderId,
  items,
  reason,
  notes = null,
  damageType = null,
  damageNotes = null,
  returnRequestId = null,
  refundPayer: requestedRefundPayer,
  inspectionEvidenceUrl,
  actorContext = {},
  client = prisma,
  accrueServiceCharge = accrueDistributorServiceCharge,
  postReturnInventoryAccounting = postDistributorReturnInventoryAccounting,
  postHubSaleReturnAccounting = postDistributorHubSaleReturnAccounting,
  reverseHubSaleEarnings = reverseDistributorHubSaleEarnings,
  postAdminCustomerRefund = postAdminCustomerRefundAccounting,
  createLogisticsPayable = createReturnExchangeSettlementPayable,
  postLogisticsAccounting = postReturnExchangeSettlementAccounting,
  applyReturnInventoryMovement = applyInventoryMovement,
  syncReturnProductStock = syncProductStock,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400);
  if (!assignmentIdOrOrderId) throw fail("Order or Assignment ID is required.", 400);
  if (!Array.isArray(items) || items.length === 0) {
    throw fail("At least one return item with quantity and inspection condition is required.", 400);
  }
  if (!reason || String(reason).trim().length < 3) {
    throw fail("A valid return reason (at least 3 characters) is required.", 400);
  }
  const assignment = await client.orderAssignment.findFirst({
    where: {
      OR: [{ id: assignmentIdOrOrderId }, { orderId: assignmentIdOrOrderId }],
      distributorId,
    },
  });

  if (!assignment) {
    throw fail("Assigned order not found for this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
  }
  await ensureSelfDeliveryAssignment(assignment, client);
  if (!returnRequestId) {
    throw fail("An admin-approved customer return request is required before distributor return processing.", 409, "RETURN_ADMIN_APPROVAL_REQUIRED");
  }
  const approvedReturn = await client.customerReturn.findFirst({
    where: {
      id: returnRequestId,
      orderId: assignment.orderId,
      distributorId,
      deliveryRoute: "DISTRIBUTOR",
      lifecycleStatus: "DISTRIBUTOR_RETURN_PENDING",
    },
  });
  if (!approvedReturn) {
    throw fail("This return request is not approved for this distributor or has already been processed.", 409, "RETURN_NOT_APPROVED_FOR_DISTRIBUTOR");
  }
  if (typeof inspectionEvidenceUrl !== "string" || !/^https:\/\//i.test(inspectionEvidenceUrl)) {
    throw fail("A JPG or PNG return-goods evidence image is required.", 400, "RETURN_EVIDENCE_REQUIRED");
  }

  const order = await client.order.findUnique({
    where: { id: assignment.orderId },
  });
  if (!order) throw fail("Order not found.", 404);
  const isHubSale = isDistributorHubSale(order);
  const approvedRefundPayer = String(
    isHubSale ? "DISTRIBUTOR" : approvedReturn.refundPayer || "ADMIN",
  ).trim().toUpperCase();
  const requestedPayer = String(requestedRefundPayer || "").trim().toUpperCase();
  if (!["ADMIN", "DISTRIBUTOR"].includes(approvedRefundPayer)) {
    throw fail("The approved return has an invalid refund payer. Contact Admin.", 409, "RETURN_REFUND_PAYER_INVALID");
  }
  if (requestedPayer && requestedPayer !== approvedRefundPayer) {
    throw fail("The refund payer is locked by Admin approval and cannot be changed during inspection.", 409, "RETURN_REFUND_PAYER_MISMATCH");
  }
  const refundPayer = approvedRefundPayer;
  if (isHubSale && refundPayer !== "DISTRIBUTOR") {
    throw fail(
      "For hub-sale returns the distributor refunds the customer; the company reduces the distributor receivable without a separate reimbursement.",
      409,
      "HUB_SALE_DISTRIBUTOR_REFUND_REQUIRED",
    );
  }

  const orderItems = parseJSON(order.items, []);
  const approvedItems = parseJSON(approvedReturn.items, []);
  const approvedQuantities = new Map(approvedItems.map((item) => [
    `${item.productId}|${normalizeSkuKey(item.size)}|${normalizeSkuKey(item.color)}`,
    Number(item.quantity || 0),
  ]));
  const submittedQuantities = new Map();
  for (const item of items) {
    const key = `${item.productId || item._id || item.id}|${normalizeSkuKey(item.size)}|${normalizeSkuKey(item.color)}`;
    submittedQuantities.set(key, (submittedQuantities.get(key) || 0) + Number(item.quantity || 0));
  }
  if (
    submittedQuantities.size !== approvedQuantities.size ||
    [...approvedQuantities].some(([key, quantity]) => submittedQuantities.get(key) !== quantity)
  ) {
    throw fail("Returned items and quantities must match the admin-approved request.", 409, "RETURN_ITEMS_NOT_APPROVED");
  }
  const customerAddress = parseJSON(order.address, {});
  const customerName = `${customerAddress.firstName || ""} ${customerAddress.lastName || ""}`.trim() || "Valued Customer";
  const customerPhone = customerAddress.phone || "";

  const result = await client.$transaction(async (tx) => {
    const scanProgress = await assertDistributorOrderScansComplete({
      tx,
      distributorId,
      contextType: "CUSTOMER_RETURN",
      contextId: approvedReturn.id,
      inspectedItems: items,
    });
    const inspectedItemsWithUnits = includeScannedUnitIds(scanProgress, items);
    await reconcileReturnedUnitsForOrder({
      tx,
      orderId: order.id,
      distributorId,
      items: inspectedItemsWithUnits,
    });
    const claimedReturn = await tx.customerReturn.updateMany({
      where: {
        id: approvedReturn.id,
        distributorId,
        lifecycleStatus: "DISTRIBUTOR_RETURN_PENDING",
      },
      data: { lifecycleStatus: "DISTRIBUTOR_RETURN_PROCESSING" },
    });
    if (claimedReturn.count !== 1) {
      throw fail("This approved return is already being processed or is no longer available.", 409, "RETURN_PROCESSING_CONFLICT");
    }
    if (refundPayer === "DISTRIBUTOR") {
      await cancelUnpaidCustomerRefundPayable({
        client: tx,
        returnId: approvedReturn.id,
        reason: "Cancelled because the approved return is distributor-funded.",
      });
    }
    const receivedAt = new Date();
    const policyOrder = isHubSale
      ? await tx.order.findUnique({
          where: { id: order.id },
          select: {
            id: true,
            date: true,
            orderType: true,
            directOrderType: true,
            distributorId: true,
            hubSaleReturnWindowDaysSnapshot: true,
          },
        })
      : order;
    const hubReturnPolicy = await assertHubSaleReturnWithinWindow({
      order: policyOrder,
      at: receivedAt,
      client: tx,
      allowAdminOverride: hasAdminReturnExchangeWindowOverride(approvedReturn.items),
    });
    const previousCompletedReturns = await tx.customerReturn.findMany({
      where: {
        orderId: order.id,
        id: { not: approvedReturn.id },
        OR: [
          { lifecycleStatus: "REFUNDED" },
          { requestKey: null, refundStatus: "COMPLETED" },
        ],
      },
      select: { items: true },
    });
    const isFullyReturned = hasFullyReturnedAllOrderItems(orderItems, [
      ...previousCompletedReturns.map((returnRecord) => returnRecord.items),
      approvedItems,
    ]);

    // 1. Ensure return, stock, and damaged locations exist
    let stockLocation = await tx.inventoryLocation.findFirst({
      where: { distributorId, kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", isActive: true },
    });
    if (!stockLocation) {
      stockLocation = await tx.inventoryLocation.create({
        data: {
          locationKey: `DIST_${distributorId}_STOCK`,
          name: `Distributor ${distributorId} stock`,
          kind: "DISTRIBUTOR",
          distributorId,
          inventoryOwner: "PLATFORM",
          isActive: true,
        },
      });
    }

    let damagedLocation = await tx.inventoryLocation.findFirst({
      where: { distributorId, kind: "DAMAGED", inventoryOwner: "PLATFORM", isActive: true },
    });
    if (!damagedLocation) {
      damagedLocation = await tx.inventoryLocation.create({
        data: {
          locationKey: `DIST_${distributorId}_DAMAGED`,
          name: `Distributor ${distributorId} damaged stock`,
          kind: "DAMAGED",
          distributorId,
          inventoryOwner: "PLATFORM",
          isActive: true,
        },
      });
    }
    const returnHoldLocation = await ensureInventoryLocation(tx, {
      kind: "RETURN_HOLD",
      distributorId,
      name: `Distributor ${distributorId} return inspection`,
    });

    const resolvedOrderItems = resolveOrderLineFinancialValues(order);
    const activeOrderItems = resolvedOrderItems.length ? resolvedOrderItems : orderItems;
    const orderNetValueBySku = new Map();
    for (const oItem of activeOrderItems) {
      const oProductId = oItem.productId || oItem._id || oItem.id;
      if (!oProductId) continue;
      const key = `${oProductId}|${normalizeSkuKey(oItem.size)}|${normalizeSkuKey(oItem.color)}`;
      const lineQty = Math.max(1, Number(oItem.quantity || 1));
      const lineNet = oItem.returnableNetLineTotal !== undefined && oItem.returnableNetLineTotal !== null
        ? new Prisma.Decimal(String(oItem.returnableNetLineTotal))
        : new Prisma.Decimal(String(oItem.purchasedUnitPrice ?? oItem.price ?? 0)).mul(lineQty);
      const current = orderNetValueBySku.get(key) || { quantity: 0, netTotal: new Prisma.Decimal(0) };
      current.quantity += lineQty;
      current.netTotal = current.netTotal.plus(lineNet);
      orderNetValueBySku.set(key, current);
    }
    const approvedValueBySku = new Map();
    for (const aItem of approvedItems) {
      const aProductId = aItem.productId || aItem._id || aItem.id;
      if (!aProductId) continue;
      const key = `${aProductId}|${normalizeSkuKey(aItem.size)}|${normalizeSkuKey(aItem.color)}`;
      const aQty = Math.max(1, Number(aItem.quantity || 1));
      const rawLineAmount = aItem.returnableNetAmount ?? aItem.refundAmount;
      const hasExplicitAmount = rawLineAmount !== undefined && rawLineAmount !== null && String(rawLineAmount).trim() !== "";
      const current = approvedValueBySku.get(key) || {
        quantity: 0,
        hasExplicitNetAmount: true,
        netTotal: new Prisma.Decimal(0),
      };
      current.quantity += aQty;
      if (hasExplicitAmount) {
        current.netTotal = current.netTotal.plus(new Prisma.Decimal(String(rawLineAmount)));
      } else {
        current.hasExplicitNetAmount = false;
      }
      approvedValueBySku.set(key, current);
    }

    let totalRefundDecimal = new Prisma.Decimal(0);
    const returnedOffsetBySku = new Map();
    const processedItems = [];
    const inventoryBySku = new Map();
    let hasDamagedItems = false;

    for (const returnItem of inspectedItemsWithUnits) {
      const productId = returnItem.productId || returnItem._id || returnItem.id;
      const size = String(returnItem.size || "Standard");
      const color = String(returnItem.color || "Standard");
      const quantity = Math.max(1, Number(returnItem.quantity || 1));
      const skuKey = `${productId}|${normalizeSkuKey(size)}|${normalizeSkuKey(color)}`;
      const normalizedCondition = normalizeReturnedItemCondition(returnItem.condition);
      const isDamaged = normalizedCondition === "DAMAGED";
      if (isDamaged) hasDamagedItems = true;

      // Find matching order line item
      const matchingOrderLine = activeOrderItems.find(
        (oItem) =>
          (oItem.productId === productId || oItem._id === productId || oItem.id === productId) &&
          normalizeSkuKey(oItem.size) === normalizeSkuKey(size) &&
          normalizeSkuKey(oItem.color) === normalizeSkuKey(color)
      ) || activeOrderItems.find(
        (oItem) => oItem.productId === productId || oItem._id === productId || oItem.id === productId
      ) || activeOrderItems[0] || {};
      const approvedReturnLine = approvedItems.find(
        (aItem) =>
          (aItem.productId === productId || aItem._id === productId || aItem.id === productId) &&
          normalizeSkuKey(aItem.size) === normalizeSkuKey(size) &&
          normalizeSkuKey(aItem.color) === normalizeSkuKey(color)
      ) || approvedItems.find(
        (aItem) => aItem.productId === productId || aItem._id === productId || aItem.id === productId
      ) || null;

      const unitPrice = Number(
        approvedReturnLine?.unitPrice ?? matchingOrderLine.purchasedUnitPrice ?? matchingOrderLine.price ?? 0,
      );
      const rawUnitCostPrice = await resolveReturnItemUnitCost({
        tx,
        orderId: order.id,
        orderLine: matchingOrderLine,
        returnItem,
        approvedReturnLine,
        productId,
        size,
        color,
      });
      const unitCostPrice = Number(rawUnitCostPrice);
      if (
        rawUnitCostPrice === undefined ||
        rawUnitCostPrice === null ||
        String(rawUnitCostPrice).trim() === "" ||
        !Number.isFinite(unitCostPrice) ||
        unitCostPrice < 0
      ) {
        throw fail(
          `A valid original unit cost is required for returned item ${matchingOrderLine.name || productId}.`,
          409,
          "RETURN_COST_INVALID",
        );
      }

      const offsetQuantity = returnedOffsetBySku.get(skuKey) || 0;
      const approvedMeta = approvedValueBySku.get(skuKey);
      const orderLineMeta = orderNetValueBySku.get(skuKey);
      let lineRefundDecimal;
      if (approvedMeta?.hasExplicitNetAmount && approvedMeta.quantity >= offsetQuantity + quantity) {
        lineRefundDecimal = allocateLineValueForQuantity({
          lineTotal: approvedMeta.netTotal.toString(),
          lineQuantity: approvedMeta.quantity,
          offsetQuantity,
          quantity,
        });
      } else if (orderLineMeta && orderLineMeta.quantity >= offsetQuantity + quantity) {
        lineRefundDecimal = allocateLineValueForQuantity({
          lineTotal: orderLineMeta.netTotal.toString(),
          lineQuantity: orderLineMeta.quantity,
          offsetQuantity,
          quantity,
        });
      } else {
        lineRefundDecimal = new Prisma.Decimal(String(unitPrice))
          .mul(quantity)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      }
      returnedOffsetBySku.set(skuKey, offsetQuantity + quantity);
      const lineRefund = Number(lineRefundDecimal.toString());
      totalRefundDecimal = totalRefundDecimal.plus(lineRefundDecimal);

      processedItems.push({
        productId,
        name: approvedReturnLine?.name || matchingOrderLine.name || "Returned Product",
        size,
        color,
        quantity,
        unitPrice,
        unitCostPrice,
        ...(approvedReturnLine?.returnableNetLineTotal !== undefined
          ? { returnableNetLineTotal: String(approvedReturnLine.returnableNetLineTotal) }
          : matchingOrderLine.returnableNetLineTotal !== undefined
            ? { returnableNetLineTotal: String(matchingOrderLine.returnableNetLineTotal) }
            : {}),
        returnableNetAmount: lineRefundDecimal.toFixed(2),
        refundAmount: lineRefund,
        condition: normalizedCondition,
        inventoryUnitIds: returnItem.inventoryUnitIds || [],
      });

      // Find SKU
      const sku = await tx.inventorySku.findFirst({
        where: { productId, sizeKey: normalizeSkuKey(size), colorKey: normalizeSkuKey(color), isActive: true },
      });
      if (!sku) {
        throw fail(
          `No active inventory SKU matches returned item ${size}/${color} for product ${productId}.`,
          409,
          "RETURN_INVENTORY_SKU_NOT_FOUND",
        );
      }
      const inventoryRecord = inventoryBySku.get(sku.id) || {
        productId,
        sku,
        quantity: 0,
        goodQuantity: 0,
        damagedQuantity: 0,
        goodUnitIds: [],
        damagedUnitIds: [],
      };
      inventoryRecord.quantity += quantity;
      if (isDamaged) {
        inventoryRecord.damagedQuantity += quantity;
        inventoryRecord.damagedUnitIds.push(...(returnItem.inventoryUnitIds || []));
      } else {
        inventoryRecord.goodQuantity += quantity;
        inventoryRecord.goodUnitIds.push(...(returnItem.inventoryUnitIds || []));
      }
      inventoryBySku.set(sku.id, inventoryRecord);
    }

    const totalRefundAmount = Number(
      totalRefundDecimal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toString(),
    );
    if (!approvedReturn.approvedRefundAmount || !approvedReturn.refundPolicySnapshot) {
      throw fail("This return has no approved refund-policy snapshot. Contact Admin before processing.", 409, "RETURN_REFUND_POLICY_MISSING");
    }
    const expectedApprovedTotal = new Prisma.Decimal(String(approvedReturn.totalRefundAmount ?? 0))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const computedRefundTotal = totalRefundDecimal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (!expectedApprovedTotal.equals(computedRefundTotal)) {
      throw fail("Returned product value differs from the Admin-approved return request.", 409, "RETURN_VALUE_MISMATCH");
    }

    const affectedProductIds = new Set();
    for (const [inventorySkuId, inventory] of inventoryBySku) {
      const actorId = actorContext.actorId || distributorId;
      const movementBase = {
        inventorySkuId,
        actorId,
        actorRole: "DISTRIBUTOR",
      };
      await applyReturnInventoryMovement(tx, {
        ...movementBase,
        destinationLocationId: returnHoldLocation.id,
        quantity: inventory.quantity,
        movementType: "RETURN",
        referenceType: "CUSTOMER_RETURN",
        referenceId: approvedReturn.id,
        inventoryUnitIds: [...inventory.goodUnitIds, ...inventory.damagedUnitIds],
        idempotencyKey: `self-delivery-return:${approvedReturn.id}:${inventorySkuId}:received`,
        reason: `Distributor received customer return for order ${order.id}: ${reason}`,
      });
      if (inventory.goodQuantity > 0) {
        await applyReturnInventoryMovement(tx, {
          ...movementBase,
          sourceLocationId: returnHoldLocation.id,
          destinationLocationId: stockLocation.id,
          quantity: inventory.goodQuantity,
          movementType: "TRANSFER_RECEIPT",
          referenceType: "CUSTOMER_RETURN",
          referenceId: approvedReturn.id,
          inventoryUnitIds: inventory.goodUnitIds,
          idempotencyKey: `self-delivery-return:${approvedReturn.id}:${inventorySkuId}:restocked`,
          reason: `Inspected-good customer return restocked for order ${order.id}.`,
        });
      }
      if (inventory.damagedQuantity > 0) {
        await applyReturnInventoryMovement(tx, {
          ...movementBase,
          sourceLocationId: returnHoldLocation.id,
          destinationLocationId: damagedLocation.id,
          quantity: inventory.damagedQuantity,
          movementType: "DAMAGE",
          referenceType: "CUSTOMER_RETURN",
          referenceId: approvedReturn.id,
          inventoryUnitIds: inventory.damagedUnitIds,
          idempotencyKey: `self-delivery-return:${approvedReturn.id}:${inventorySkuId}:damaged`,
          reason: `Distributor inspected customer return as damaged: ${reason} - ${damageNotes || ""}`,
        });
        await tx.inventoryDiscrepancy.create({
          data: {
            distributorId,
            inventoryLocationId: damagedLocation.id,
            inventorySkuId,
            discrepancyType: damageType || "DELIVERY_DAMAGE",
            custodyStage: "DISTRIBUTOR_RETURN",
            quantity: inventory.damagedQuantity,
            details: `Self-delivery customer return damage: ${reason}. Notes: ${damageNotes || notes || "No additional notes"}`,
            reportedBy: actorContext.actorId || null,
            reportedByRole: "DISTRIBUTOR",
            evidence: [inspectionEvidenceUrl],
            status: "OPEN",
            idempotencyKey: `DISTRIBUTOR_RETURN_DAMAGE:${approvedReturn.id}:${inventorySkuId}`,
          },
        });
      }
      affectedProductIds.add(inventory.productId);
    }
    for (const productId of affectedProductIds) {
      await syncReturnProductStock(productId, { client: tx, throwOnError: true });
    }

    // 2. Create CustomerReturn record
    const now = new Date();
    let customerReturn = await tx.customerReturn.update({
      where: { id: approvedReturn.id },
      data: {
        items: processedItems,
        totalRefundAmount,
        vatRefunded: Number(approvedReturn.vatRefunded || 0),
        refundPayer,
        refundMethod: refundPayer === "ADMIN" ? "PAYABLE" : "PENDING",
        refundStatus: "PENDING",
        inventoryAction: hasDamagedItems ? "DAMAGED_WRITE_OFF" : "RESTOCKED",
        inspectionEvidenceUrl,
        notes: [approvedReturn.adminNotes, notes ? String(notes).trim() : ""].filter(Boolean).join("\n") || null,
        lifecycleStatus: "REFUND_PENDING",
        inspectionResult: hasDamagedItems ? "PARTIAL" : "RESTOCKABLE",
        distributorReceivedAt: receivedAt,
        inspectedAt: now,
      },
    });
    await cancelUnfulfilledMarketingCardGiftForReturn(tx, {
      orderId: order.id,
      returnId: customerReturn.id,
    });
    const inventoryAccountingJournalEntry = await postReturnInventoryAccounting({
      returnRecord: customerReturn,
      client: tx,
    });
    if (inventoryAccountingJournalEntry) {
      customerReturn = await tx.customerReturn.update({
        where: { id: customerReturn.id },
        data: { inventoryAccountingJournalEntryId: inventoryAccountingJournalEntry.id },
      });
    }
    if (isHubSale) {
      const returnAccounting = await postHubSaleReturnAccounting({
        returnRecord: customerReturn,
        client: tx,
      });
      if (returnAccounting?.journalEntry) {
        customerReturn = await tx.customerReturn.update({
          where: { id: customerReturn.id },
          data: {
            accountingJournalEntryId: returnAccounting.journalEntry.id,
            taxCreditNoteNumber: `CN-${returnAccounting.journalEntry.journalNumber || returnAccounting.journalEntry.id}`,
          },
        });
      }
      await reverseHubSaleEarnings({
        returnRecord: customerReturn,
        distributorName: (await tx.distributor.findUnique({
          where: { id: distributorId },
          select: { name: true },
        }))?.name || `Distributor (${distributorId.slice(-6)})`,
        effectiveAt: now,
        client: tx,
      });
    }
    if (refundPayer === "ADMIN") {
      const refundAccounting = await postAdminCustomerRefund({
        client: tx,
        returnRecord: customerReturn,
      });
      if (refundAccounting.journalEntry) {
        customerReturn = await tx.customerReturn.update({
          where: { id: customerReturn.id },
          data: {
            accountingJournalEntryId: refundAccounting.journalEntry.id,
            ...(Number(approvedReturn.approvedRefundAmount ?? approvedReturn.totalRefundAmount ?? 0) > 0
              ? { taxCreditNoteNumber: `CN-${refundAccounting.journalEntry.journalNumber}` }
              : {}),
          },
        });
      }
    }
    if (isOnlineSelfDeliveryOrder(assignment, order)) {
      const distributorProfile = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: { id: true, name: true },
      });
      if (!distributorProfile) throw fail("Distributor profile not found while recording the return service charge.", 404);
      const returnRateCard = await resolveActiveRateCard({
        distributorId,
        effectiveAt: now,
        client: tx,
      });
      await accrueServiceCharge({
        distributorId,
        distributorName: distributorProfile.name,
        assignmentId: assignment.id,
        orderId: order.id,
        sourceId: customerReturn.id,
        rateCardId: returnRateCard.rateCardId || null,
        serviceType: "RETURN",
        chargeAmount: returnRateCard.returnCharge,
        vatRate: returnRateCard.vatRate,
        effectiveAt: now,
        client: tx,
      });
    }
    const logisticsPayable = await createLogisticsPayable(tx, {
      ...customerReturn,
      deliveryRoute: "DISTRIBUTOR",
      distributorId,
    }, "RETURN");
    if (logisticsPayable) {
      await postLogisticsAccounting({
        operation: "RETURN",
        requestId: customerReturn.id,
        payable: logisticsPayable,
        client: tx,
      });
    }
    await tx.customerReturnEvent.create({
      data: {
        customerReturnId: customerReturn.id,
        eventType: "DISTRIBUTOR_RETURN_RECEIVED_AND_INSPECTED",
        fromStatus: "DISTRIBUTOR_RETURN_PROCESSING",
        toStatus: "REFUND_PENDING",
        actorId: actorContext.actorId || distributorId,
        actorRole: "DISTRIBUTOR",
        reason: reason.trim(),
        metadata: {
          items: processedItems,
          damageType,
          damageNotes,
          refundPayer,
          approvedRefundAmount: approvedReturn.approvedRefundAmount.toString(),
          physicalReceiptAt: receivedAt.toISOString(),
          hubSaleReturnDeadline: hubReturnPolicy?.deadline.toISOString() || null,
          inventoryAccountingJournalEntryId: inventoryAccountingJournalEntry?.id || null,
        },
        idempotencyKey: `RETURN:${customerReturn.id}:DISTRIBUTOR_RECEIVED`,
      },
    });

    // 3. Update Order and Assignment status
    if (isFullyReturned) {
      await tx.orderAssignment.update({
        where: { id: assignment.id },
        data: {
          status: "returned",
          returnedAt: now,
        },
      });

      await tx.order.update({
        where: { id: order.id },
        data: {
          status: "Returned",
          fulfillmentStatus: "returned",
        },
      });
    }

    // 4. System Audit log to notify admin
    await recordSystemAudit(
      {
        actorId: actorContext.actorId || distributorId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
        ...actorContext,
      },
      {
        action: "DISTRIBUTOR_SELF_DELIVERY_RETURN_PROCESSED",
        entityType: "CustomerReturn",
        entityId: customerReturn.id,
        beforeState: { orderId: order.id, fulfillmentStatus: order.fulfillmentStatus },
        afterState: {
          customerReturnId: customerReturn.id,
          isFullyReturned,
          totalRefundAmount,
          approvedRefundAmount: approvedReturn.approvedRefundAmount.toString(),
          refundPayer,
          hasDamagedItems,
          inventoryAction: customerReturn.inventoryAction,
          inventoryAccountingJournalEntryId: inventoryAccountingJournalEntry?.id || null,
        },
      },
      { client: tx }
    );

    return {
      success: true,
      message: "Customer return and QA inspection recorded successfully.",
      customerReturn,
      hasDamagedItems,
      isFullyReturned,
      totalRefundAmount,
    };
  });
  return result;
};
