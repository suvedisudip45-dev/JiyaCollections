import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { syncProductStock } from "./stockSyncService.js";
import { transitionOrderProductionAllocations } from "./manufacturerProductionService.js";
import { releaseGiftRewardOnOrderCancellation } from "./giftService.js";
import { invalidateCustomerStatusCaches } from "./storefrontRedisCache.js";
import { reconcilePurchaseRewardsForOrderChange } from "./purchaseRewardService.js";
import {
  createAdminPortalNotifications,
  createCustomerOrderNotification,
  createPortalNotificationForProfile,
} from "./portalNotificationService.js";

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const normalize = (value) => String(value || "").trim().toLowerCase();
const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const DISTRIBUTOR_POST_PACKING_STATUSES = new Set([
  "packed",
  "package_details_complete",
  "ready_for_pickup",
  "picked_up",
  "dispatched",
  "on_the_way",
  "out_for_delivery",
  "customer_not_found",
  "undelivered",
  "delivered",
  "returned",
  "return_requested",
]);

const cancelledError = (message, code, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });

export const isBeforeDistributorPacking = ({ order, assignment }) => {
  if (!assignment?.distributorId) return true;
  return !assignment.packedAt &&
    !DISTRIBUTOR_POST_PACKING_STATUSES.has(normalize(assignment.status)) &&
    !DISTRIBUTOR_POST_PACKING_STATUSES.has(normalize(order?.fulfillmentStatus));
};

export const isBeforeNcmHandoff = ({ order, delivery, submissionAttempt, assignment }) => {
  const attemptMayHaveReachedCarrier = submissionAttempt && (
    ["STARTED", "UNKNOWN", "SUCCESS"].includes(submissionAttempt.result) ||
    (submissionAttempt.result === "FAILED" && (!submissionAttempt.httpStatus || Number(submissionAttempt.httpStatus) >= 500))
  );
  const handedToCarrier = Boolean(
    delivery?.ncmOrderId || attemptMayHaveReachedCarrier ||
    ["NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED", "RETURN_REQUESTED"].includes(delivery?.state)
  );
  const shippedStatus = ["shipped", "delivered", "returned"].includes(normalize(order?.status)) ||
    ["ncm_submission_started", "ncm_created", "picked_up", "in_transit", "arrived_at_destination", "out_for_delivery", "delivered", "return_requested"].includes(normalize(order?.fulfillmentStatus));
  const selfDeliveryDispatched = Boolean(assignment?.dispatchedAt) ||
    ["dispatched", "on_the_way", "out_for_delivery", "customer_not_found", "undelivered", "delivered", "returned"].includes(normalize(assignment?.status));
  return !handedToCarrier && !shippedStatus && !selfDeliveryDispatched;
};

const aggregateOrderItems = (items) => {
  const quantities = new Map();
  for (const item of parseJsonArray(items)) {
    const productId = String(item.productId || item._id || item.id || "");
    const quantity = Math.max(0, Number(item.quantity || 0));
    if (!productId || !Number.isFinite(quantity) || quantity <= 0) continue;
    const size = String(item.size || "");
    const color = String(item.color || "");
    const key = `${productId}\u0000${normalize(size)}\u0000${normalize(color)}`;
    const existing = quantities.get(key);
    if (existing) existing.quantity += quantity;
    else quantities.set(key, { productId, size, color, quantity });
  }
  return [...quantities.values()];
};

const releaseManufacturerReservation = async (tx, manufacturerId, item) => {
  const inventory = await tx.manufacturerInventory.findUnique({
    where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
  });
  if (!inventory) return false;

  const variantsStock = parseJsonArray(inventory.variantsStock);
  const matchingVariants = variantsStock.filter((variant) =>
    normalize(variant.size || "Standard") === normalize(item.size || "Standard") &&
    normalize(variant.color || "Standard") === normalize(item.color || "Standard")
  );
  const nextVariantsStock = variantsStock.map((variant) => {
    if (
      normalize(variant.size || "Standard") !== normalize(item.size || "Standard") ||
      normalize(variant.color || "Standard") !== normalize(item.color || "Standard")
    ) return variant;
    return { ...variant, reservedQty: Math.max(0, Number(variant.reservedQty || 0) - item.quantity) };
  });

  await tx.manufacturerInventory.update({
    where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
    data: {
      reservedQty: Math.max(0, Number(inventory.reservedQty || 0) - item.quantity),
      ...(variantsStock.length > 0 && matchingVariants.length > 0 ? { variantsStock: nextVariantsStock } : {}),
    },
  });
  return true;
};

const releaseDistributorReservation = async (tx, distributorId, item) => {
  const balances = await tx.inventoryBalance.findMany({
    where: {
      location: {
        distributorId,
        kind: "DISTRIBUTOR",
        inventoryOwner: "PLATFORM",
      },
      inventorySku: {
        productId: item.productId,
        sizeKey: normalizeSkuKey(item.size),
        colorKey: normalizeSkuKey(item.color),
      },
    },
    orderBy: { id: "asc" },
  });
  let remaining = item.quantity;
  for (const balance of balances) {
    const releaseQuantity = Math.min(remaining, balance.reservedQuantity);
    if (!releaseQuantity) continue;
    const updated = await tx.inventoryBalance.updateMany({
      where: {
        id: balance.id,
        reservedQuantity: balance.reservedQuantity,
        quantityOnHand: { gte: balance.reservedQuantity },
      },
      data: { reservedQuantity: { decrement: releaseQuantity } },
    });
    if (updated.count !== 1) {
      throw cancelledError("Distributor stock changed during cancellation. Refresh and try again.", "CANCELLATION_STOCK_CONFLICT");
    }
    remaining -= releaseQuantity;
    if (!remaining) break;
  }
  if (remaining) {
    throw cancelledError("The distributor reservation could not be fully released. Contact support before retrying.", "CANCELLATION_RESERVATION_MISMATCH");
  }
};

const cancelOrderBeforeHandoff = async ({
  orderId,
  customerId = null,
  actorId,
  actorRole,
  reason,
}) => {
  const cancellationReason = String(reason || "").trim();
  if (!orderId || !actorId || cancellationReason.length < 3) {
    throw cancelledError("Order ID and a cancellation reason are required.", "INVALID_CANCELLATION");
  }
  const orderWhere = { id: orderId, ...(customerId ? { userId: customerId } : {}) };

  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: orderWhere,
      include: { deliveryOrder: true },
    });
    if (!order) throw cancelledError("Order not found.", "ORDER_NOT_FOUND", 404);
    if (order.status === "Cancelled") {
      return { alreadyCancelled: true, order };
    }
    const assignment = await tx.orderAssignment.findUnique({ where: { orderId: order.id } });
    if (actorRole === "CUSTOMER" && !isBeforeDistributorPacking({ order, assignment })) {
      throw cancelledError(
        "This order can no longer be cancelled because the distributor has packed it or handed it to the delivery partner.",
        "CANCELLATION_CUTOFF_PASSED",
        409,
      );
    }
    const [journalEntry, accountingDocument, cashTransaction, distributorCashEvent] = await Promise.all([
      tx.journalEntry.findFirst({ where: { sourceId: order.id }, select: { id: true } }),
      tx.accountingDocument.findFirst({ where: { sourceId: order.id }, select: { id: true } }),
      tx.cashTransaction.findFirst({ where: { referenceId: order.id }, select: { id: true } }),
      tx.distributorCashEvent.findFirst({ where: { orderId: order.id }, select: { id: true } }),
    ]);
    if (order.payment || journalEntry || accountingDocument || cashTransaction || distributorCashEvent) {
      throw cancelledError(
        "This order has payment or financial activity and requires the approved refund workflow before it can be cancelled.",
        "PAID_ORDER_REFUND_REQUIRED",
        409,
      );
    }

    const delivery = order.deliveryOrder;
    const submissionAttempt = delivery
      ? await tx.ncmRequestAttempt.findFirst({
          where: {
            deliveryOrderId: delivery.id,
            OR: [
              { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
              {
                result: "FAILED",
                OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }],
              },
            ],
          },
          select: { result: true, httpStatus: true },
        })
      : null;
    if (!isBeforeNcmHandoff({ order, delivery, submissionAttempt, assignment })) {
      throw cancelledError("This order can no longer be cancelled because it has been handed to the delivery partner. Submit an exchange request instead.", "CANCELLATION_CUTOFF_PASSED", 409);
    }

    const customerDistributorAssignment = actorRole === "CUSTOMER" && assignment?.distributorId;
    if (customerDistributorAssignment) {
      const assignmentChanged = await tx.orderAssignment.updateMany({
        where: {
          orderId: order.id,
          status: assignment.status,
          packedAt: assignment.packedAt,
        },
        data: { status: "cancelled", rejectionReason: cancellationReason },
      });
      if (assignmentChanged.count !== 1) {
        throw cancelledError(
          "The order changed while cancellation was being processed. Refresh and try again.",
          "CANCELLATION_CONFLICT",
          409,
        );
      }
    }

    const changed = await tx.order.updateMany({
      where: { ...orderWhere, status: { not: "Cancelled" } },
      data: {
        status: "Cancelled",
        fulfillmentStatus: "cancelled",
        cancelledAt: new Date(),
        cancellationReason,
        cancelledByUserId: customerId || null,
      },
    });
    if (changed.count !== 1) {
      throw cancelledError("The order changed while cancellation was being processed. Refresh and try again.", "CANCELLATION_CONFLICT", 409);
    }
    await reconcilePurchaseRewardsForOrderChange(tx, order.id);
    await releaseGiftRewardOnOrderCancellation(tx, order.id);

    const itemLines = aggregateOrderItems(order.items);
    const productLines = new Map();
    for (const item of itemLines) {
      if (assignment?.manufacturerId && !order.specialOrder) {
        await releaseManufacturerReservation(tx, assignment.manufacturerId, item);
      }
      if (assignment?.distributorId) {
        await releaseDistributorReservation(tx, assignment.distributorId, item);
      }
      const lines = productLines.get(item.productId) || [];
      lines.push(item);
      productLines.set(item.productId, lines);
    }
    if (assignment?.manufacturerId) {
      await transitionOrderProductionAllocations({
        tx,
        orderId: order.id,
        fromState: "RESERVED",
        toState: "RELEASED",
      });
    }

    if (assignment && !customerDistributorAssignment) {
      await tx.orderAssignment.updateMany({
        where: { orderId: order.id },
        data: { status: "cancelled", rejectionReason: cancellationReason },
      });
    }

    if (delivery) {
      await tx.deliveryOrder.update({ where: { id: delivery.id }, data: { state: "CANCELLED" } });
    }

    const cardLink = await tx.marketingCardOrder.findUnique({
      where: { orderId: order.id },
      include: { card: true },
    });
    if (cardLink?.card && cardLink.card.physicalStatus === "ATTACHED") {
      await tx.marketingCard.update({
        where: { id: cardLink.cardId },
        data: { physicalStatus: "AVAILABLE", reservedAt: null, attachedAt: null },
      });
      await tx.marketingCardEvent.create({
        data: {
          cardId: cardLink.cardId,
          eventType: "CARD_RELEASED_AFTER_ORDER_CANCELLATION",
          actorId,
          actorRole,
          fromStatus: "ATTACHED",
          toStatus: "AVAILABLE",
          referenceId: order.id,
          metadata: { reason: cancellationReason },
        },
      });
      await tx.marketingCardOrder.delete({ where: { id: cardLink.id } });
    }

    const rewardData = typeof order.rewardApplied === "string"
      ? (() => { try { return JSON.parse(order.rewardApplied); } catch { return null; } })()
      : order.rewardApplied;
    if (rewardData?.source === "MARKETING_CARD" && rewardData.cardId) {
      await tx.marketingBenefitRedemption.updateMany({
        where: {
          cardId: rewardData.cardId,
          ...(rewardData.benefitId ? { benefitId: rewardData.benefitId } : {}),
          customerId: order.userId,
          status: "REDEEMED",
        },
        data: {
          status: "CLAIMED",
          redeemedAt: null,
        },
      });
      await tx.marketingCardEvent.create({
        data: {
          cardId: rewardData.cardId,
          eventType: "BENEFIT_RESTORED_ON_ORDER_CANCELLATION",
          actorId,
          actorRole,
          referenceId: order.id,
          metadata: { benefitId: rewardData.benefitId, reason: cancellationReason },
        },
      });
    }

    for (const [productId, lines] of productLines) {
      const before = await tx.product.findUnique({ where: { id: productId }, select: { stockQuantity: true, name: true } });
      const stockChange = await syncProductStock(productId, { client: tx, throwOnError: true });
      if (stockChange) {
        await tx.stockLog.create({
          data: {
            productId,
            productName: before?.name || stockChange.name || stockChange.productName,
            previousQty: Number(before?.stockQuantity || 0),
            newQty: Number(stockChange.stockQuantity ?? stockChange.newQty ?? 0),
            changeQty: lines.reduce((sum, item) => sum + item.quantity, 0),
            reason: `${actorRole === "ADMIN" ? "Admin" : "Customer"} cancelled order before NCM handoff (${order.id})`,
            source: actorRole === "ADMIN" ? "admin_cancel" : "customer_cancel",
            orderId: order.id,
          },
        });
      }
    }
    if (actorRole === "ADMIN") {
      if (order.userId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: order.userId,
          category: "ORDER_CANCELLATION",
          title: "Order cancelled",
          message: `Your order ${order.orderReference || order.id} was cancelled by Admin.`,
          href: "/orders",
          entityType: "Order",
          entityId: order.id,
          dedupeKey: `ADMIN_ORDER_CANCELLED:${order.id}`,
        });
      }
      await recordSystemAudit({
        actorId,
        actorRole,
        portalSource: "ADMIN",
      }, {
        action: "ORDER_CANCELLED_BY_ADMIN",
        entityType: "Order",
        entityId: order.id,
        beforeState: {
          status: order.status,
          fulfillmentStatus: order.fulfillmentStatus,
          payment: order.payment,
          assignmentId: order.assignmentId,
        },
        afterState: {
          status: "Cancelled",
          fulfillmentStatus: "cancelled",
          cancellationReason,
        },
      }, { client: tx });
    }

    if (actorRole === "CUSTOMER") {
      await createAdminPortalNotifications(tx, {
        category: "ORDER_CANCELLATION",
        title: "Customer cancelled an order",
        message: `Order ${order.id} was cancelled by the customer.`,
        href: `/orders/${encodeURIComponent(order.id)}`,
        entityType: "Order",
        entityId: order.id,
        dedupeKey: `CUSTOMER_ORDER_CANCELLED:${order.id}`,
      });
      if (assignment?.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: assignment.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "ORDER_CANCELLATION",
          title: "Customer cancelled an order",
          message: `Order ${order.id} was cancelled by the customer.`,
          href: `/orders/${encodeURIComponent(order.id)}`,
          entityType: "Order",
          entityId: order.id,
          dedupeKey: `CUSTOMER_ORDER_CANCELLED:${order.id}:${assignment.distributorId}`,
        });
      }
    }

    return {
      alreadyCancelled: false,
      order: await tx.order.findUnique({ where: { id: order.id } }),
    };
  }, { isolationLevel: "Serializable" });
  if (!result.alreadyCancelled && result.order?.userId) {
    await invalidateCustomerStatusCaches();
  }
  return result;
};

export const cancelCustomerOrder = ({ orderId, customerId, reason }) =>
  cancelOrderBeforeHandoff({
    orderId,
    customerId,
    actorId: customerId,
    actorRole: "CUSTOMER",
    reason,
  });

export const cancelAdminOrder = ({ orderId, actorId, reason }) =>
  cancelOrderBeforeHandoff({
    orderId,
    actorId,
    actorRole: "ADMIN",
    reason,
  });