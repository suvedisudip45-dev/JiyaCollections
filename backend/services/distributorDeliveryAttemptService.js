import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { enqueueDeliveredSaleAccounting } from "./accountingOutboxService.js";
import { consumeDistributorOrderInventory } from "./distributorOrderInventoryService.js";
import { includeScannedOrderPickUnitIds } from "./distributorOrderScanService.js";
import { createCustomerOrderNotification } from "./portalNotificationService.js";
import { invalidateCustomerStatusCaches } from "./storefrontRedisCache.js";
import { resolvePurchaseRewardOutcomesForOrder } from "./purchaseRewardService.js";
import {
  accrueDistributorDeliveryEarning,
  accrueDistributorStockTransferEarning,
} from "./distributorServiceEarningService.js";
import {
  isDistributorDeliveryOtpEnabled,
  normalizeOrderCollectionAmount,
  verifyDistributorDeliveryOtp,
} from "./distributorDeliveryOtpService.js";
import {
  hashDistributorDeliveryAttemptRequest,
  normalizeDeliveredItems,
  quoteDistributorDeliveryAttempt,
} from "./distributorDeliveryAttemptPricing.js";
import {
  getOrderGrossPayableAmount,
  getOrderOutstandingAmount,
  getOrderPrepaidAmount,
} from "./orderPaymentBalanceService.js";
import { runSerializableTransaction } from "../utils/serializableTransaction.js";

const fail = (message, statusCode = 400, code = "DELIVERY_ATTEMPT_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });
const normalize = (value) => String(value || "").trim().toLowerCase();
const parseItems = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
const toSkuKey = (item) => [
  String(item.productId || item._id || item.id || ""),
  String(item.size || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
  String(item.color || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
].join("|");
const exactAmount = (value) => new Prisma.Decimal(String(value ?? 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

const makeAttemptOrder = (order, accountingItems, quote, effectiveAt, isCod, distributorId, advanceAmount) => ({
  ...order,
  amount: quote.totalAmount.toNumber(),
  deliveryFee: quote.deliveryFeeAmount.toNumber(),
  locationPricingSnapshot: null,
  payment: false,
  items: accountingItems,
  deliveredAt: effectiveAt,
  collectionDistributorId: isCod ? distributorId : null,
  paymentAdvanceAmount: advanceAmount,
});

export const recordDistributorDeliveryAttempt = async ({
  distributorId,
  assignmentIdOrOrderId,
  deliveredItems,
  idempotencyKey,
  otpCode = null,
  collectionAmount = null,
  collectionConfirmed = false,
  paymentMethod = "CASH",
  notificationConfig,
  notes = null,
  actorContext = {},
  accrueDeliveryEarning,
  accrueStockTransferEarning,
  consumeInventory = consumeDistributorOrderInventory,
  enqueueSale = enqueueDeliveredSaleAccounting,
  writeAudit = recordSystemAudit,
  createNotification = createCustomerOrderNotification,
  client = prisma,
} = {}) => {
  if (!distributorId || !assignmentIdOrOrderId) {
    throw fail("Distributor and assignment IDs are required.", 400, "ASSIGNMENT_REQUIRED");
  }
  const key = String(idempotencyKey || "").trim();
  if (!key || key.length > 191) {
    throw fail("A delivery-attempt idempotency key is required.", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }
  const normalizedItems = normalizeDeliveredItems(deliveredItems);
  const normalizedPaymentMethod = String(paymentMethod || "CASH").trim().toUpperCase();
  const normalizedCollectionAmount = collectionAmount == null || collectionAmount === ""
    ? null
    : exactAmount(collectionAmount).toFixed(2);
  const requestHash = hashDistributorDeliveryAttemptRequest({
    deliveredItems: normalizedItems,
    collectionAmount: normalizedCollectionAmount,
    paymentMethod: normalizedPaymentMethod,
  });
  const persistedKey = `DISTRIBUTOR_DELIVERY_ATTEMPT:${distributorId}:${key}`;

  const execute = async (tx) => {
    const prior = await tx.distributorDeliveryFulfillmentAttempt.findUnique({
      where: { idempotencyKey: persistedKey },
    });
    if (prior) {
      if (prior.requestHash !== requestHash ||
        (prior.assignmentId !== assignmentIdOrOrderId && prior.orderId !== assignmentIdOrOrderId)) {
        throw fail("This delivery-attempt key was already used for a different request.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      return { success: true, duplicate: true, attempt: prior };
    }

    const assignment = await tx.orderAssignment.findFirst({
      where: {
        OR: [{ id: assignmentIdOrOrderId }, { orderId: assignmentIdOrOrderId }],
        distributorId,
      },
    });
    if (!assignment) throw fail("Assigned order not found for this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
    if (normalize(assignment.deliveryType || "SELF_DELIVERY") !== "self_delivery") {
      throw fail("This order is not assigned to distributor self-delivery.", 409, "NOT_SELF_DELIVERY");
    }
    if (assignment.paperBillStatus === "NOT_SELECTED") {
      throw fail("Record the customer's physical bill choice before confirming delivery.", 409, "PAPER_BILL_CHOICE_REQUIRED");
    }
    if (!["dispatched", "on_the_way", "customer_not_found", "undelivered", "partially_delivered"].includes(normalize(assignment.status))) {
      throw fail("Only a dispatched order with remaining items can record another delivery attempt.", 409, "INVALID_DELIVERY_ATTEMPT_STATE");
    }
    const ncmDelivery = await tx.deliveryOrder.findUnique({
      where: { orderId: assignment.orderId },
      select: { state: true, ncmOrderId: true },
    });
    if (ncmDelivery && (
      ncmDelivery.ncmOrderId != null ||
      String(ncmDelivery.state || "").toUpperCase() !== "CANCELLED"
    )) {
      throw fail("This order is managed by NCM delivery.", 409, "NCM_DELIVERY_EXISTS");
    }
    const order = await tx.order.findUnique({ where: { id: assignment.orderId } });
    if (!order) throw fail("Order not found.", 404, "ORDER_NOT_FOUND");
    const attempts = await tx.distributorDeliveryFulfillmentAttempt.findMany({
      where: { assignmentId: assignment.id },
      orderBy: { attemptNumber: "asc" },
      select: { id: true, deliveredItems: true, attemptNumber: true, totalAmount: true },
    });
    const quote = quoteDistributorDeliveryAttempt({ order, deliveredItems: normalizedItems, attempts });
    const isCod = String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment;
    const prepaidAmount = await getOrderPrepaidAmount(tx, order.id);
    const previousAttemptGross = attempts.reduce(
      (total, attempt) => total.plus(new Prisma.Decimal(String(attempt.totalAmount || 0))),
      new Prisma.Decimal(0),
    );
    const unusedPrepayment = Prisma.Decimal.max(prepaidAmount.minus(previousAttemptGross), 0);
    const advanceAmount = isCod
      ? Prisma.Decimal.min(unusedPrepayment, quote.totalAmount)
      : new Prisma.Decimal(0);
    const currentOutstanding = isCod
      ? await getOrderOutstandingAmount(tx, order, { includeVerifiedCustomerCollections: true })
      : new Prisma.Decimal(0);
    const expectedCollection = isCod
      ? Prisma.Decimal.min(
          Prisma.Decimal.max(quote.totalAmount.minus(advanceAmount), 0),
          currentOutstanding,
        ).toDecimalPlaces(2)
      : new Prisma.Decimal(0);
    let collection = null;
    let collectionVerified = false;
    const now = new Date();
    const attemptId = crypto.randomUUID();
    const attemptNumber = attempts.length + 1;
    const collectionKey = `delivery-collection:${attemptId}`;
    if (isCod && expectedCollection.greaterThan(0)) {
      const submittedAmount = normalizeOrderCollectionAmount(order, collectionAmount);
      if (submittedAmount !== expectedCollection.toFixed(2)) {
        throw fail("COD collection amount must exactly match the items and delivery fee for this attempt.", 400, "DELIVERY_ATTEMPT_AMOUNT_MISMATCH");
      }
      if (!actorContext.actorId) throw fail("An authenticated collection actor is required.", 401, "COLLECTION_ACTOR_REQUIRED");
      if (isDistributorDeliveryOtpEnabled(notificationConfig)) {
        collection = await verifyDistributorDeliveryOtp({
          tx,
          distributorId,
          order,
          code: otpCode,
          collectionAmount: submittedAmount,
          deliveredItems: normalizedItems,
          paymentMethod: normalizedPaymentMethod,
          actorId: actorContext.actorId,
          now,
        });
        if (collection.error) return { deliveryOtpError: collection.error };
        collectionVerified = true;
      } else {
        if (collectionConfirmed !== true) {
          throw fail("Confirm that you collected the attempt's full COD amount before completing delivery.", 400, "COD_COLLECTION_CONFIRMATION_REQUIRED");
        }
        if (normalizedPaymentMethod !== "CASH") {
          throw fail("COD collection at delivery must be recorded as cash when OTP is disabled.", 400, "INVALID_PAYMENT_METHOD");
        }
        collection = { collectionAmount: submittedAmount, paymentMethod: normalizedPaymentMethod };
      }
    }

    const quantityBySku = new Map(normalizedItems.map((item) => [toSkuKey(item), item.quantity]));
    const parsedOrderItems = parseItems(order.items);
    const inventoryItems = parsedOrderItems.flatMap((item) => {
      const quantity = quantityBySku.get(toSkuKey(item)) || 0;
      return quantity ? [{ ...item, quantity }] : [];
    });
    if (!inventoryItems.length) throw fail("No accepted order items match the delivered quantities.", 400, "DELIVERY_ITEMS_NOT_IN_ORDER");

    const priorSoldUnitIds = new Set([
      ...attempts.flatMap((entry) => parseItems(entry.accountingItems).flatMap((item) => (
        Array.isArray(item.inventoryUnitIds) ? item.inventoryUnitIds.map(String) : []
      ))),
      ...(typeof tx.inventoryUnitSale?.findMany === "function"
        ? (await tx.inventoryUnitSale.findMany({
            where: { orderId: order.id },
            select: { inventoryUnitId: true },
          })).map((sale) => String(sale.inventoryUnitId))
        : []),
    ]);
    const itemsForConsumption = (
      typeof tx.warehouseScanEvent?.findMany === "function" &&
      typeof tx.inventorySku?.findMany === "function"
    )
      ? await includeScannedOrderPickUnitIds({
          tx,
          distributorId,
          assignmentId: assignment.id,
          items: inventoryItems,
          excludeUnitIds: [...priorSoldUnitIds],
        })
      : inventoryItems;

    const inventoryConsumption = await consumeInventory({
      tx,
      orderId: order.id,
      distributorId,
      assignmentId: assignment.id,
      fulfillmentAttemptId: attemptId,
      items: itemsForConsumption,
      actorId: actorContext.actorId || distributorId,
    });
    const accountingItems = inventoryConsumption.accountingItems;
    const attempt = await tx.distributorDeliveryFulfillmentAttempt.create({
      data: {
        id: attemptId,
        assignmentId: assignment.id,
        orderId: order.id,
        attemptNumber,
        idempotencyKey: persistedKey,
        requestHash,
        outcome: quote.complete ? "DELIVERED" : "PARTIAL",
        deliveredItems: normalizedItems,
        accountingItems,
        deliveredQuantity: quote.deliveredQuantity,
        merchandiseAmount: quote.merchandiseAmount,
        deliveryFeeAmount: quote.deliveryFeeAmount,
        totalAmount: quote.totalAmount,
        collectionAmount: isCod ? collection?.collectionAmount || "0.00" : "0.00",
        collectionPaymentMethod: isCod ? collection?.paymentMethod || null : null,
        effectiveAt: now,
        actorAccountId: actorContext.actorId || null,
        notes: notes ? String(notes).slice(0, 2000) : null,
      },
    });

    if (isCod && collection) {
      await tx.distributorCashEvent.create({
        data: {
          distributorId,
          orderId: order.id,
          deliveryFulfillmentAttemptId: attempt.id,
          eventType: "CUSTOMER_COLLECTION",
          amount: collection.collectionAmount,
          expectedAmount: expectedCollection,
          status: collectionVerified ? "VERIFIED" : "PENDING_VERIFICATION",
          paymentMethod: collection.paymentMethod,
          idempotencyKey: collectionKey,
          occurredAt: now,
          recordedByAccountId: actorContext.actorId,
          ...(collectionVerified ? { verifiedByAccountId: actorContext.actorId, verifiedAt: now } : {}),
          notes: collectionVerified
            ? "Attempt COD collection confirmed by delivery OTP."
            : "Attempt COD collection declared by distributor; SMS OTP was disabled.",
        },
      });
    }

    const distributor = await tx.distributor.findUnique({
      where: { id: distributorId },
      select: { id: true, name: true },
    });
    if (!distributor) throw fail("Distributor profile not found.", 404, "DISTRIBUTOR_NOT_FOUND");
    const accrueDelivery = accrueDeliveryEarning || accrueDistributorDeliveryEarning;
    const accrueStockTransfer = accrueStockTransferEarning || accrueDistributorStockTransferEarning;
    await accrueDelivery({
      distributorId: distributor.id,
      distributorName: distributor.name,
      assignmentId: assignment.id,
      orderId: order.id,
      fulfillmentAttemptId: attempt.id,
      saleBaseAmount: quote.merchandiseAmount,
      inventoryItems: accountingItems,
      deliveryChargeOverride: attemptNumber === 1 ? undefined : 0,
      effectiveAt: now,
      client: tx,
    });
    await accrueStockTransfer({
      distributorId: distributor.id,
      distributorName: distributor.name,
      assignmentId: assignment.id,
      orderId: order.id,
      fulfillmentAttemptId: attempt.id,
      items: accountingItems,
      effectiveAt: now,
      client: tx,
    });

    const assignmentStatus = quote.complete ? "delivered" : "partially_delivered";
    const orderStatus = quote.complete ? "Delivered" : "Partially Delivered";
    const assignmentUpdate = await tx.orderAssignment.updateMany({
      where: { id: assignment.id, status: assignment.status },
      data: {
        status: assignmentStatus,
        ...(quote.complete ? { deliveredAt: now } : {}),
        ...(assignment.status === "dispatched" ? { onTheWayAt: now } : {}),
      },
    });
    if (assignmentUpdate.count !== 1) {
      throw fail("Delivery status changed concurrently. Refresh and retry.", 409, "DELIVERY_STATUS_CONFLICT");
    }

    const newlyConsumedUnitIdsBySku = new Map();
    const newAllocationsBySku = new Map();
    for (const item of accountingItems) {
      const key = toSkuKey(item);
      if (Array.isArray(item.inventoryUnitIds) && item.inventoryUnitIds.length) {
        const list = newlyConsumedUnitIdsBySku.get(key) || [];
        list.push(...item.inventoryUnitIds.map(String));
        newlyConsumedUnitIdsBySku.set(key, list);
      }
      if (Array.isArray(item.productionCostAllocations) && item.productionCostAllocations.length) {
        const list = newAllocationsBySku.get(key) || [];
        list.push(...item.productionCostAllocations);
        newAllocationsBySku.set(key, list);
      }
    }
    const orderUpdateData = {
      fulfillmentStatus: quote.complete ? "DELIVERED" : "PARTIALLY_DELIVERED",
      status: orderStatus,
      ...(newlyConsumedUnitIdsBySku.size > 0 || newAllocationsBySku.size > 0
        ? {
            items: parsedOrderItems.map((item) => {
              const key = toSkuKey(item);
              const addedIds = newlyConsumedUnitIdsBySku.get(key) || [];
              const addedAllocations = newAllocationsBySku.get(key) || [];
              if (!addedIds.length && !addedAllocations.length) return item;
              const existingIds = Array.isArray(item.inventoryUnitIds) ? item.inventoryUnitIds.map(String) : [];
              const existingAllocations = Array.isArray(item.productionCostAllocations) ? item.productionCostAllocations : [];
              const mergedAllocations = addedAllocations.length
                ? [...existingAllocations, ...addedAllocations]
                : item.productionCostAllocations;
              const lineQty = Number(item.quantity ?? 1);
              const allocatedQty = Array.isArray(mergedAllocations)
                ? mergedAllocations.reduce((sum, entry) => sum + Number(entry?.quantity || 0), 0)
                : 0;
              return {
                ...item,
                ...(addedIds.length ? { inventoryUnitIds: [...new Set([...existingIds, ...addedIds])] } : {}),
                ...(addedAllocations.length
                  ? {
                      productionCostAllocations: mergedAllocations,
                      ...(quote.complete ? { legacyCostQuantity: Math.max(0, lineQty - allocatedQty) } : {}),
                    }
                  : {}),
              };
            }),
          }
        : {}),
    };
    if (isCod && collectionVerified) {
      const collected = await tx.distributorCashEvent.aggregate({
        where: {
          orderId: order.id,
          eventType: "CUSTOMER_COLLECTION",
          status: { in: ["VERIFIED", "POSTED"] },
        },
        _sum: { amount: true },
      });
      const verifiedCollections = new Prisma.Decimal(String(collected._sum.amount || 0));
      if (verifiedCollections.plus(prepaidAmount).gte(getOrderGrossPayableAmount(order))) {
        orderUpdateData.payment = true;
      }
    }
    const updatedOrder = await tx.order.update({ where: { id: order.id }, data: orderUpdateData });
    await resolvePurchaseRewardOutcomesForOrder(tx, order.id);
    const attemptOrder = makeAttemptOrder(order, accountingItems, quote, now, isCod, distributorId, advanceAmount);
    const accountingEvent = await enqueueSale(
      { order: attemptOrder, fulfillmentAttempt: attempt },
      { client: tx },
    );
    if (order.userId) {
      await createNotification(tx, {
        customerProfileId: order.userId,
        category: "ORDER_STATUS",
        title: quote.complete ? "Order delivered" : "Partial order delivery",
        message: quote.complete
          ? `Your order ${order.orderReference || order.id} has been delivered.`
          : `${quote.deliveredQuantity} item${quote.deliveredQuantity === 1 ? "" : "s"} from order ${order.orderReference || order.id} were delivered. The remaining items are scheduled for another attempt.`,
        href: "/orders",
        entityType: "Order",
        entityId: order.id,
        dedupeKey: `SELF_DELIVERY_ATTEMPT:${attempt.id}`,
      });
    }
    await writeAudit(
      {
        actorId: actorContext.actorId || distributorId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
        ...actorContext,
      },
      {
        action: "DISTRIBUTOR_SELF_DELIVERY_ATTEMPT_RECORDED",
        entityType: "Order",
        entityId: order.id,
        beforeState: { status: assignment.status, fulfillmentStatus: order.fulfillmentStatus },
        afterState: {
          status: assignmentStatus,
          fulfillmentStatus: orderUpdateData.fulfillmentStatus,
          attemptId: attempt.id,
          attemptNumber,
          deliveredItems: normalizedItems,
          totalAmount: quote.totalAmount.toFixed(2),
        },
      },
      { client: tx },
    );
    return {
      success: true,
      message: quote.complete ? "Delivery attempt recorded; all order items are delivered." : "Partial delivery recorded; remaining items can be delivered on a later attempt.",
      attempt,
      assignment: { ...assignment, status: assignmentStatus, ...(quote.complete ? { deliveredAt: now } : {}) },
      order: updatedOrder,
      accountingStatus: accountingEvent.status,
    };
  };
  try {
    const result = await runSerializableTransaction(client, execute);
    if (result?.deliveryOtpError) throw result.deliveryOtpError;
    if (result?.order?.status === "Delivered") await invalidateCustomerStatusCaches();
    return result;
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const replay = await client.distributorDeliveryFulfillmentAttempt.findUnique({
      where: { idempotencyKey: persistedKey },
    });
    if (!replay) throw error;
    if (replay.requestHash !== requestHash ||
      (replay.assignmentId !== assignmentIdOrOrderId && replay.orderId !== assignmentIdOrOrderId)) {
      throw fail("This delivery-attempt key was already used for a different request.", 409, "IDEMPOTENCY_KEY_REUSED");
    }
    return { success: true, duplicate: true, attempt: replay };
  }
};
