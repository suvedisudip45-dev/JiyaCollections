import crypto from "node:crypto";
import { prisma } from "../config/db.js";
import { logger } from "../utils/logger.js";
import { postDeliveredOrderAccounting } from "./accountingPostingEngine.js";
import {
  effectiveOrderPricingSnapshot,
  pricingSnapshotAmounts,
} from "./checkoutPricingService.js";

const DELIVERY_SALE_SOURCE = "DELIVERY_SALE";
const SNAPSHOT_VERSION = 2;
const SUPPORTED_SNAPSHOT_VERSIONS = new Set([1, SNAPSHOT_VERSION]);
const BATCH_SIZE = 25;
const CLAIM_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_NCM_BACKFILL_ORDER_IDS = 25;
const NCM_BACKFILL_SCAN_LIMIT = 1000;
const NON_RETRYABLE_POSTING_CODES = new Set([
  "ACCOUNTING_POSTING_EMPTY",
  "DECIMAL_OUT_OF_RANGE",
  "DELIVERED_SALE_AMOUNT_INVALID",
  "DELIVERED_SALE_COST_INVALID",
  "DELIVERED_SALE_QUANTITY_INVALID",
  "DELIVERED_SALE_TAX_RATE_INVALID",
  "DELIVERED_SALE_TENDER_UNVERIFIED",
  "INVALID_ACCOUNTING_EVENT",
  "INVALID_DECIMAL_INPUT",
  "UNSUPPORTED_DECIMAL_PRECISION",
]);

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
};

const stableStringify = (value) => JSON.stringify(canonicalize(value));

const toIsoDate = (value, fallback) => {
  const date = value ? new Date(value) : fallback;
  if (Number.isNaN(date.getTime())) throw new Error("Delivered-sale accounting event has an invalid effective date.");
  return date.toISOString();
};

const snapshotItems = (items) => {
  const parsed = typeof items === "string" ? JSON.parse(items) : (items || []);
  if (!Array.isArray(parsed)) throw new Error("Delivered-sale accounting event requires an order item array.");
  return JSON.stringify(parsed);
};

const buildDeliverySaleSnapshot = ({ order, deliveryOrder, fulfillmentAttempt }) => {
  if (!order?.id) throw new Error("Delivered-sale accounting event requires an order ID.");
  const now = new Date();
  const effectiveAt = toIsoDate(deliveryOrder?.deliveredAt || order.deliveredAt, now);
  const pricingSnapshot = effectiveOrderPricingSnapshot(order);
  const payableAmount = pricingSnapshotAmounts(order).finalPayableTotal;
  const deliveryCharge = pricingSnapshot?.totals.deliveryFee ??
    String(order.deliveryCharge || order.deliveryFee || deliveryOrder?.customerDeliveryCharge || 0);
  const orderSnapshot = {
    id: String(order.id),
    orderReference: order.orderReference ? String(order.orderReference) : null,
    amount: payableAmount,
    deliveryCharge: String(deliveryCharge),
    ...(pricingSnapshot ? { pricingSnapshot } : {}),
    items: snapshotItems(order.items),
    payment: Boolean(order.payment),
    paymentMethod: String(order.paymentMethod || "COD"),
    collectionDistributorId: order.collectionDistributorId ? String(order.collectionDistributorId) : null,
    userId: order.userId ? String(order.userId) : null,
    customerName: order.customerName ? String(order.customerName) : null,
    manufacturerId: order.manufacturerId ? String(order.manufacturerId) : null,
    orderType: order.orderType ? String(order.orderType) : null,
    directOrderType: order.directOrderType ? String(order.directOrderType) : null,
    deliveredAt: effectiveAt,
  };
  const deliverySnapshot = deliveryOrder
    ? {
        id: String(deliveryOrder.id),
        manufacturerId: deliveryOrder.manufacturerId ? String(deliveryOrder.manufacturerId) : null,
        customerDeliveryCharge: String(deliveryOrder.customerDeliveryCharge ?? deliveryCharge),
        deliveredAt: effectiveAt,
      }
    : { deliveredAt: effectiveAt };
  const payload = {
    snapshotVersion: SNAPSHOT_VERSION,
    order: orderSnapshot,
    deliveryOrder: deliverySnapshot,
    ...(fulfillmentAttempt ? {
      fulfillmentAttempt: {
        id: String(fulfillmentAttempt.id),
        attemptNumber: Number(fulfillmentAttempt.attemptNumber),
      },
    } : {}),
  };

  return { payload, effectiveAt: new Date(effectiveAt) };
};

export const enqueueDeliveredSaleAccounting = async (
  { order, deliveryOrder = null, fulfillmentAttempt = null },
  { client = prisma } = {},
) => {
  const { payload, effectiveAt } = buildDeliverySaleSnapshot({ order, deliveryOrder, fulfillmentAttempt });
  const sourceId = fulfillmentAttempt?.id || order.id;
  const idempotencyKey = `${DELIVERY_SALE_SOURCE}:${sourceId}`;
  const payloadHash = crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
  const event = await client.accountingEvent.upsert({
    where: { idempotencyKey },
    create: {
      idempotencyKey,
      sourceType: DELIVERY_SALE_SOURCE,
      sourceId: String(sourceId),
      sourceVersion: SNAPSHOT_VERSION,
      eventType: DELIVERY_SALE_SOURCE,
      effectiveAt,
      status: "PENDING",
      payload,
      payloadHash,
      nextAttemptAt: new Date(),
    },
    update: {},
  });

  if (
    event.sourceType !== DELIVERY_SALE_SOURCE ||
    event.sourceId !== String(sourceId) ||
    event.eventType !== DELIVERY_SALE_SOURCE
  ) {
    throw new Error(`Accounting event key ${idempotencyKey} is already bound to a different source.`);
  }
  return event;
};

const isValidSnapshot = (event) => {
  const payload = event?.payload;
  return event?.sourceType === DELIVERY_SALE_SOURCE &&
    event?.eventType === DELIVERY_SALE_SOURCE &&
    event?.idempotencyKey === `${DELIVERY_SALE_SOURCE}:${event.sourceId}` &&
    SUPPORTED_SNAPSHOT_VERSIONS.has(payload?.snapshotVersion) &&
    (payload?.fulfillmentAttempt?.id || payload?.order?.id) === event.sourceId &&
    typeof payload.order.items === "string" &&
    event.payloadHash === crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
};

const retryDelay = (attemptCount) =>
  Math.min(MAX_RETRY_DELAY_MS, 1000 * (2 ** Math.min(attemptCount, 12)));

const processEvent = async (eventId, { client, poster, now }) => {
  const claimed = await client.accountingEvent.updateMany({
    where: {
      id: eventId,
      status: { in: ["PENDING", "FAILED"] },
      nextAttemptAt: { lte: now },
    },
    data: {
      status: "PROCESSING",
      claimedAt: now,
      attemptCount: { increment: 1 },
    },
  });
  if (claimed.count !== 1) return "skipped";

  const event = await client.accountingEvent.findUnique({ where: { id: eventId } });
  if (!event) return "skipped";

  try {
    if (!isValidSnapshot(event)) {
      const error = new Error("Delivered-sale accounting event payload is invalid or unsupported.");
      error.code = "INVALID_ACCOUNTING_EVENT";
      throw error;
    }

    const journalEntry = await poster(
      {
        order: event.payload.order,
        deliveryOrder: event.payload.deliveryOrder,
        fulfillmentAttempt: event.payload.fulfillmentAttempt || null,
      },
      { client, accountingEventId: event.id },
    );
    if (!journalEntry) {
      const error = new Error("Delivered-sale accounting poster did not create a journal entry.");
      error.code = "ACCOUNTING_POSTING_EMPTY";
      throw error;
    }

    await client.accountingEvent.updateMany({
      where: { id: event.id, status: "PROCESSING" },
      data: {
        status: "POSTED",
        processedAt: new Date(),
        claimedAt: null,
        nextAttemptAt: null,
        lastError: null,
      },
    });
    return "posted";
  } catch (error) {
    const blocked = NON_RETRYABLE_POSTING_CODES.has(error.code);
    const retryAt = new Date(now.getTime() + retryDelay(event.attemptCount));
    await client.accountingEvent.updateMany({
      where: { id: event.id, status: "PROCESSING" },
      data: {
        status: blocked ? "BLOCKED" : "FAILED",
        claimedAt: null,
        nextAttemptAt: blocked ? null : retryAt,
        lastError: String(error.message || error).slice(0, 2000),
      },
    });
    logger.error("Delivered-sale accounting outbox event could not be posted.", {
      eventId: event.id,
      orderId: event.sourceId,
      attemptCount: event.attemptCount,
      blocked,
      error: error.message || error,
    });
    return blocked ? "blocked" : "failed";
  }
};

export const processDeliveryAccountingOutbox = async ({
  client = prisma,
  poster = postDeliveredOrderAccounting,
  now = new Date(),
} = {}) => {
  const staleBefore = new Date(now.getTime() - CLAIM_TIMEOUT_MS);
  await client.accountingEvent.updateMany({
    where: {
      sourceType: DELIVERY_SALE_SOURCE,
      eventType: DELIVERY_SALE_SOURCE,
      status: "PROCESSING",
      claimedAt: { lt: staleBefore },
    },
    data: {
      status: "FAILED",
      claimedAt: null,
      nextAttemptAt: now,
      lastError: "Accounting worker claim expired; retrying.",
    },
  });

  const pending = await client.accountingEvent.findMany({
    where: {
      sourceType: DELIVERY_SALE_SOURCE,
      eventType: DELIVERY_SALE_SOURCE,
      status: { in: ["PENDING", "FAILED"] },
      nextAttemptAt: { lte: now },
    },
    orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
    take: BATCH_SIZE,
    select: { id: true },
  });

  const counts = { posted: 0, failed: 0, blocked: 0, skipped: 0 };
  for (const event of pending) {
    const result = await processEvent(event.id, { client, poster, now });
    counts[result] += 1;
  }
  return counts;
};

const isEligibleNcmDelivery = (delivery) =>
  delivery?.state === "DELIVERED" &&
  Number.isSafeInteger(delivery?.ncmOrderId) &&
  delivery.ncmOrderId > 0 &&
  delivery?.deliveredAt &&
  !delivery?.ncmReconciliationRequired &&
  delivery?.order?.status === "Delivered" &&
  String(delivery?.order?.fulfillmentStatus || "").toLowerCase() === "delivered" &&
  !delivery?.order?.cancelledAt;

const assertNcmDeliveryCanBeBackfilled = async (client, orderId) => {
  const delivery = await client.deliveryOrder.findUnique({
    where: { orderId },
    include: { order: true },
  });
  if (!isEligibleNcmDelivery(delivery)) {
    const error = new Error(`Order ${orderId} is not a confirmed, unreconciled NCM delivery eligible for accounting recovery.`);
    error.statusCode = 409;
    error.code = "NCM_DELIVERY_BACKFILL_NOT_ELIGIBLE";
    throw error;
  }

  const idempotencyKey = `${DELIVERY_SALE_SOURCE}:${orderId}`;
  const [event, eventBySource, journalByKey, legacyJournal, document] = await Promise.all([
    client.accountingEvent.findUnique({ where: { idempotencyKey }, select: { id: true } }),
    client.accountingEvent.findFirst({
      where: { sourceType: DELIVERY_SALE_SOURCE, sourceId: orderId },
      select: { id: true },
    }),
    client.journalEntry.findUnique({ where: { idempotencyKey }, select: { id: true } }),
    client.journalEntry.findFirst({
      where: { sourceType: DELIVERY_SALE_SOURCE, sourceId: orderId },
      select: { id: true },
    }),
    client.accountingDocument.findFirst({
      where: {
        sourceType: { in: ["NCM_COD_SALE", "DISTRIBUTOR_COD_SALE"] },
        sourceId: orderId,
      },
      select: { id: true },
    }),
  ]);
  if (event || eventBySource || journalByKey || legacyJournal || document) {
    const error = new Error(`Order ${orderId} already has delivery accounting evidence; it must not be backfilled.`);
    error.statusCode = 409;
    error.code = "NCM_DELIVERY_BACKFILL_ALREADY_ACCOUNTED";
    throw error;
  }
  return delivery;
};

export const validateNcmDeliveryAccountingBackfill = async (orderIds, client = prisma) => {
  if (!Array.isArray(orderIds) || orderIds.length < 1 || orderIds.length > MAX_NCM_BACKFILL_ORDER_IDS) {
    const error = new Error(`Select between 1 and ${MAX_NCM_BACKFILL_ORDER_IDS} NCM deliveries.`);
    error.statusCode = 400;
    error.code = "INVALID_NCM_DELIVERY_BACKFILL_SELECTION";
    throw error;
  }
  const normalizedIds = orderIds.map((value) => typeof value === "string" ? value.trim() : "");
  if (normalizedIds.some((id) => !id) || new Set(normalizedIds).size !== normalizedIds.length) {
    const error = new Error("NCM delivery order IDs must be non-empty and unique.");
    error.statusCode = 400;
    error.code = "INVALID_NCM_DELIVERY_BACKFILL_SELECTION";
    throw error;
  }
  const deliveries = [];
  for (const orderId of normalizedIds) {
    deliveries.push(await assertNcmDeliveryCanBeBackfilled(client, orderId));
  }
  return deliveries;
};

export const queueNcmDeliveryAccountingBackfill = async (orderIds, client = prisma) => {
  const deliveries = await validateNcmDeliveryAccountingBackfill(orderIds, client);
  const events = [];
  for (const delivery of deliveries) {
    events.push(await enqueueDeliveredSaleAccounting({
      order: delivery.order,
      deliveryOrder: delivery,
    }, { client }));
  }
  return events;
};

const getUntrackedNcmDeliverySales = async (client) => {
  const deliveries = await client.deliveryOrder.findMany({
    where: {
      state: "DELIVERED",
      ncmOrderId: { not: null },
      deliveredAt: { not: null },
      ncmReconciliationRequired: false,
      order: {
        status: "Delivered",
        fulfillmentStatus: "delivered",
        cancelledAt: null,
      },
    },
    orderBy: [{ deliveredAt: "asc" }, { id: "asc" }],
    take: NCM_BACKFILL_SCAN_LIMIT,
    select: {
      id: true,
      orderId: true,
      ncmOrderId: true,
      deliveredAt: true,
      codAmount: true,
      order: {
        select: {
          id: true,
          orderReference: true,
          amount: true,
        },
      },
    },
  });
  if (deliveries.length === 0) {
    return {
      untrackedCount: 0,
      untrackedDeliverySales: [],
      reviewRequiredCount: 0,
      reviewRequiredDeliverySales: [],
      scanTruncated: false,
    };
  }

  const orderIds = deliveries.map(({ orderId }) => orderId);
  const idempotencyKeys = orderIds.map((orderId) => `${DELIVERY_SALE_SOURCE}:${orderId}`);
  const [events, journals, documents] = await Promise.all([
    client.accountingEvent.findMany({
      where: { sourceType: DELIVERY_SALE_SOURCE, sourceId: { in: orderIds } },
      select: { sourceId: true },
    }),
    client.journalEntry.findMany({
      where: {
        OR: [
          { idempotencyKey: { in: idempotencyKeys } },
          { sourceType: DELIVERY_SALE_SOURCE, sourceId: { in: orderIds } },
        ],
      },
      select: { sourceId: true, idempotencyKey: true },
    }),
    client.accountingDocument.findMany({
      where: {
        sourceType: { in: ["NCM_COD_SALE", "DISTRIBUTOR_COD_SALE"] },
        sourceId: { in: orderIds },
      },
      select: { sourceId: true },
    }),
  ]);
  const eventOrderIds = new Set(events.map(({ sourceId }) => sourceId));
  const journalOrderIds = new Set(journals.flatMap(({ sourceId, idempotencyKey }) => [
    sourceId,
    String(idempotencyKey || "").startsWith(`${DELIVERY_SALE_SOURCE}:`)
      ? String(idempotencyKey).slice(`${DELIVERY_SALE_SOURCE}:`.length)
      : null,
  ]));
  const documentOrderIds = new Set(documents.map(({ sourceId }) => sourceId));
  const hasSaleEntry = (orderId) => eventOrderIds.has(orderId) || journalOrderIds.has(orderId);
  const untrackedDeliverySales = deliveries
    .filter(({ orderId }) => !hasSaleEntry(orderId) && !documentOrderIds.has(orderId))
    .slice(0, 20)
    .map((delivery) => ({
      deliveryOrderId: delivery.id,
      orderId: delivery.orderId,
      orderReference: delivery.order?.orderReference || delivery.orderId,
      ncmOrderId: delivery.ncmOrderId,
      deliveredAt: delivery.deliveredAt,
      codAmount: delivery.codAmount,
      orderAmount: delivery.order?.amount ?? null,
    }));
  const reviewRequiredDeliverySales = deliveries
    .filter(({ orderId }) => !hasSaleEntry(orderId) && documentOrderIds.has(orderId))
    .slice(0, 20)
    .map((delivery) => ({
      orderId: delivery.orderId,
      orderReference: delivery.order?.orderReference || delivery.orderId,
      ncmOrderId: delivery.ncmOrderId,
      deliveredAt: delivery.deliveredAt,
    }));
  const untrackedCount = deliveries.filter(({ orderId }) =>
    !hasSaleEntry(orderId) && !documentOrderIds.has(orderId)).length;
  const reviewRequiredCount = deliveries.filter(({ orderId }) =>
    !hasSaleEntry(orderId) && documentOrderIds.has(orderId)).length;

  return {
    untrackedCount,
    untrackedDeliverySales,
    reviewRequiredCount,
    reviewRequiredDeliverySales,
    scanTruncated: deliveries.length === NCM_BACKFILL_SCAN_LIMIT,
  };
};

export const getDeliveryAccountingOutboxStatus = async (
  client = prisma,
  { includeLegacyReconciliation = false } = {},
) => {
  const where = {
    sourceType: DELIVERY_SALE_SOURCE,
    eventType: DELIVERY_SALE_SOURCE,
    status: { in: ["PENDING", "PROCESSING", "FAILED", "BLOCKED"] },
  };
  const [groupedCounts, events, untrackedSales] = await Promise.all([
    client.accountingEvent.groupBy({
      by: ["status"],
      where,
      _count: { _all: true },
    }),
    client.accountingEvent.findMany({
      where,
      orderBy: [{ status: "asc" }, { updatedAt: "asc" }],
      take: 20,
      select: {
        id: true,
        sourceId: true,
        status: true,
        effectiveAt: true,
        attemptCount: true,
        lastError: true,
        nextAttemptAt: true,
        updatedAt: true,
        payload: true,
      },
    }),
    includeLegacyReconciliation
      ? getUntrackedNcmDeliverySales(client)
      : Promise.resolve({
          untrackedCount: 0,
          untrackedDeliverySales: [],
          reviewRequiredCount: 0,
          reviewRequiredDeliverySales: [],
          scanTruncated: false,
        }),
  ]);
  const counts = Object.fromEntries(groupedCounts.map((row) => [row.status, row._count._all]));
  const listedEvents = events.map((event) => ({
    id: event.id,
    orderId: event.sourceId,
    status: event.status,
    effectiveAt: event.effectiveAt,
    attemptCount: event.attemptCount,
    lastError: event.lastError,
    nextAttemptAt: event.nextAttemptAt,
    updatedAt: event.updatedAt,
    grossAmount: event.payload?.order?.amount ?? null,
  }));

  return {
    pendingCount: counts.PENDING || 0,
    processingCount: counts.PROCESSING || 0,
    failedCount: counts.FAILED || 0,
    blockedCount: counts.BLOCKED || 0,
    unpostedCount: groupedCounts.reduce((total, row) => total + row._count._all, 0),
    events: listedEvents,
    legacyReconciliationScanned: includeLegacyReconciliation,
    ...untrackedSales,
  };
};

let workerTimer = null;
let workerCyclePromise = null;

const runWorkerCycle = () => {
  if (workerCyclePromise) return workerCyclePromise;
  workerCyclePromise = processDeliveryAccountingOutbox()
    .catch((error) => {
      logger.error("Delivered-sale accounting outbox polling failed.", { error: error.message || error });
    })
    .finally(() => {
      workerCyclePromise = null;
    });
  return workerCyclePromise;
};

export const startDeliveryAccountingOutboxWorker = (intervalMs = 1000) => {
  if (workerTimer) return;
  workerTimer = setInterval(() => { void runWorkerCycle(); }, Math.max(250, intervalMs));
  workerTimer.unref?.();
  void runWorkerCycle();
};

export const stopDeliveryAccountingOutboxWorker = () => {
  if (!workerTimer) return;
  clearInterval(workerTimer);
  workerTimer = null;
  return workerCyclePromise || Promise.resolve();
};
