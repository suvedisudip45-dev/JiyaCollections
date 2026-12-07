import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  enqueueDeliveredSaleAccounting,
  getDeliveryAccountingOutboxStatus,
  processDeliveryAccountingOutbox,
  queueNcmDeliveryAccountingBackfill,
} from "../services/accountingOutboxService.js";
import {
  createOrderPricingSnapshotV3,
  withOrderPricingSnapshot,
} from "../services/checkoutPricingService.js";

const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const makeOrder = () => ({
  id: "order-1",
  orderReference: "ORD123456",
  amount: 226,
  deliveryFee: 22.6,
  items: [{ productId: "product-1", quantity: 1, agreedUnitCogsVatInclusiveAtAcceptance: 100 }],
  payment: false,
  paymentMethod: "COD",
  userId: "customer-1",
  customerName: "Customer One",
  manufacturerId: "manufacturer-1",
  orderType: "DIRECT_MANUFACTURER",
  directOrderType: "PHONE_ORDER",
  address: { phone: "not-part-of-accounting-snapshot" },
});

const makeEvent = () => {
  const order = {
    id: "order-1",
    amount: "226",
    deliveryCharge: "22.6",
    items: JSON.stringify([{ productId: "product-1", quantity: 1 }]),
    paymentMethod: "COD",
    userId: "customer-1",
    customerName: "Customer One",
    manufacturerId: "manufacturer-1",
    orderType: "DIRECT_MANUFACTURER",
    directOrderType: "PHONE_ORDER",
    deliveredAt: "2026-10-16T10:00:00.000Z",
  };
  const payload = {
    snapshotVersion: 1,
    order,
    deliveryOrder: { deliveredAt: order.deliveredAt },
  };

  return {
    id: "event-1",
    idempotencyKey: "DELIVERY_SALE:order-1",
    sourceType: "DELIVERY_SALE",
    sourceId: "order-1",
    sourceVersion: 1,
    eventType: "DELIVERY_SALE",
    effectiveAt: new Date(order.deliveredAt),
    status: "PENDING",
    payload,
    payloadHash: crypto.createHash("sha256").update(stableStringify(payload)).digest("hex"),
    attemptCount: 0,
    nextAttemptAt: new Date("2026-10-16T10:00:00.000Z"),
    claimedAt: null,
    lastError: null,
    processedAt: null,
    createdAt: new Date("2026-10-16T10:00:00.000Z"),
    updatedAt: new Date("2026-10-16T10:00:00.000Z"),
  };
};

const makeWorkerClient = (event) => ({
  accountingEvent: {
    updateMany: async ({ where, data }) => {
      if (where.id && where.id !== event.id) return { count: 0 };
      if (where.status === "PROCESSING" && where.claimedAt?.lt) return { count: 0 };
      if (where.status?.in && !where.status.in.includes(event.status)) return { count: 0 };
      if (typeof where.status === "string" && where.status !== event.status) return { count: 0 };
      if (where.nextAttemptAt?.lte && event.nextAttemptAt > where.nextAttemptAt.lte) return { count: 0 };

      for (const [key, value] of Object.entries(data)) {
        if (key === "attemptCount" && value.increment) event.attemptCount += value.increment;
        else event[key] = value;
      }
      return { count: 1 };
    },
    findMany: async () => event.status === "PENDING" || event.status === "FAILED" ? [{ id: event.id }] : [],
    findUnique: async () => event,
    groupBy: async () => [],
  },
});

test("enqueueDeliveredSaleAccounting stores a minimal immutable snapshot with an idempotent key", async () => {
  let upsertArgs;
  const client = {
    accountingEvent: {
      upsert: async (args) => {
        upsertArgs = args;
        return { id: "event-1", ...args.create };
      },
    },
  };

  const event = await enqueueDeliveredSaleAccounting({
    order: makeOrder(),
    deliveryOrder: { id: "delivery-1", deliveredAt: new Date("2026-10-16T10:00:00.000Z"), customerDeliveryCharge: 22.6 },
  }, { client });

  assert.equal(upsertArgs.where.idempotencyKey, "DELIVERY_SALE:order-1");
  assert.deepEqual(upsertArgs.update, {});
  assert.equal(event.status, "PENDING");
  assert.equal(event.payload.order.amount, "226");
  assert.equal(event.payload.order.deliveryCharge, "22.6");
  assert.deepEqual(JSON.parse(event.payload.order.items), makeOrder().items);
  assert.equal("address" in event.payload.order, false);
  assert.equal(event.payload.deliveryOrder.id, "delivery-1");
});

test("delivery outbox freezes the exact accepted checkout amounts from its versioned snapshot", async () => {
  const pricingSnapshot = createOrderPricingSnapshotV3({
    lines: [{
      productId: "product-1",
      catalogUnitPrice: "100.25",
      unitPrice: "100.25",
      quantity: "1",
      lineTotal: "100.25",
      discountSource: "BASE",
      priceSteps: [{
        source: "BASE",
        unitPriceBefore: "100.25",
        unitPriceAfter: "100.25",
      }],
    }],
    subtotal: "100.25",
    deliveryFee: "2.50",
    preCommercialRoundingTotal: "102.75",
    finalPayableTotal: "102.75",
    source: "CHECKOUT",
  });
  let created;
  const client = {
    accountingEvent: {
      upsert: async (args) => {
        created = args.create;
        return { id: "event-snapshot", ...args.create };
      },
    },
  };

  await enqueueDeliveredSaleAccounting({
    order: {
      ...makeOrder(),
      amount: 100,
      deliveryFee: 2,
      locationPricingSnapshot: withOrderPricingSnapshot(null, pricingSnapshot),
    },
  }, { client });

  assert.equal(created.payload.order.amount, "102.75");
  assert.equal(created.payload.order.deliveryCharge, "2.5");
  assert.equal(created.payload.order.pricingSnapshot.version, 3);
  assert.equal(created.payload.order.pricingSnapshot.totals.finalPayableTotal, "102.75");
});

test("delivery outbox preserves bank/QR payment state and order reference for advance application", async () => {
  let created;
  const client = {
    accountingEvent: {
      upsert: async (args) => {
        created = args.create;
        return { id: "event-prepaid", ...args.create };
      },
    },
  };

  await enqueueDeliveredSaleAccounting({
    order: {
      ...makeOrder(),
      orderReference: "ORDPAID123",
      payment: true,
      paymentMethod: "QR_PAYMENT",
    },
  }, { client });

  assert.equal(created.sourceVersion, 2);
  assert.equal(created.payload.snapshotVersion, 2);
  assert.equal(created.payload.order.orderReference, "ORDPAID123");
  assert.equal(created.payload.order.payment, true);
  assert.equal(created.payload.order.paymentMethod, "QR_PAYMENT");
});

test("delivery accounting worker posts claimed events and marks them posted", async () => {
  const event = makeEvent();
  const now = new Date("2026-10-16T10:00:01.000Z");
  const client = makeWorkerClient(event);
  let posterArgs;

  const result = await processDeliveryAccountingOutbox({
    client,
    now,
    poster: async (orderData, options) => {
      posterArgs = { orderData, options };
      return { id: "journal-1" };
    },
  });

  assert.deepEqual(result, { posted: 1, failed: 0, blocked: 0, skipped: 0 });
  assert.equal(posterArgs.options.accountingEventId, event.id);
  assert.equal(posterArgs.orderData.order.id, "order-1");
  assert.equal(event.status, "POSTED");
  assert.equal(event.attemptCount, 1);
  assert.equal(event.claimedAt, null);
  assert.equal(event.nextAttemptAt, null);
});

test("delivery accounting worker retains failed events and schedules retry", async () => {
  const event = makeEvent();
  const now = new Date("2026-10-16T10:00:01.000Z");
  const client = makeWorkerClient(event);

  const result = await processDeliveryAccountingOutbox({
    client,
    now,
    poster: async () => {
      throw new Error("Temporary database error");
    },
  });

  assert.deepEqual(result, { posted: 0, failed: 1, blocked: 0, skipped: 0 });
  assert.equal(event.status, "FAILED");
  assert.equal(event.lastError, "Temporary database error");
  assert.equal(event.claimedAt, null);
  assert.ok(event.nextAttemptAt > now);
});

test("delivery accounting worker blocks permanent source-value failures without retry", async () => {
  const event = makeEvent();
  const now = new Date("2026-10-16T10:00:01.000Z");
  const client = makeWorkerClient(event);

  const result = await processDeliveryAccountingOutbox({
    client,
    now,
    poster: async () => {
      throw Object.assign(new Error("Delivered sale contains invalid COGS."), {
        code: "DELIVERED_SALE_COST_INVALID",
      });
    },
  });

  assert.deepEqual(result, { posted: 0, failed: 0, blocked: 1, skipped: 0 });
  assert.equal(event.status, "BLOCKED");
  assert.equal(event.nextAttemptAt, null);
});

test("delivery accounting worker blocks unlinked payment-state assertions", async () => {
  const event = makeEvent();
  const client = makeWorkerClient(event);

  const result = await processDeliveryAccountingOutbox({
    client,
    now: new Date("2026-10-16T10:00:01.000Z"),
    poster: async () => {
      throw Object.assign(new Error("Paid status has no source-linked customer receipt."), {
        code: "DELIVERED_SALE_TENDER_UNVERIFIED",
      });
    },
  });

  assert.deepEqual(result, { posted: 0, failed: 0, blocked: 1, skipped: 0 });
  assert.equal(event.status, "BLOCKED");
  assert.equal(event.nextAttemptAt, null);
});

test("delivery accounting worker blocks invalid or tampered snapshots", async () => {
  const event = makeEvent();
  event.payload.order.amount = "999";
  const client = makeWorkerClient(event);
  let posterCalled = false;

  const result = await processDeliveryAccountingOutbox({
    client,
    now: new Date("2026-10-16T10:00:01.000Z"),
    poster: async () => {
      posterCalled = true;
      return { id: "journal-1" };
    },
  });

  assert.deepEqual(result, { posted: 0, failed: 0, blocked: 1, skipped: 0 });
  assert.equal(posterCalled, false);
  assert.equal(event.status, "BLOCKED");
  assert.equal(event.nextAttemptAt, null);
});

test("delivery accounting status reports unresolved states and gross amounts", async () => {
  const client = {
    accountingEvent: {
      groupBy: async () => [
        { status: "PENDING", _count: { _all: 1 } },
        { status: "FAILED", _count: { _all: 1 } },
      ],
      findMany: async () => [{
        id: "event-1",
        sourceId: "order-1",
        status: "FAILED",
        effectiveAt: new Date("2026-10-16T10:00:00.000Z"),
        attemptCount: 3,
        lastError: "Mapping unavailable",
        nextAttemptAt: new Date("2026-10-16T10:05:00.000Z"),
        updatedAt: new Date("2026-10-16T10:00:00.000Z"),
        payload: { order: { amount: "226.00" } },
      }],
    },
    deliveryOrder: { findMany: async () => [] },
    journalEntry: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
  };

  const status = await getDeliveryAccountingOutboxStatus(client);

  assert.equal(status.unpostedCount, 2);
  assert.equal(status.pendingCount, 1);
  assert.equal(status.failedCount, 1);
  assert.equal(status.events[0].grossAmount, "226.00");
  assert.equal(status.untrackedCount, 0);
});

test("delivery accounting status identifies delivered NCM sales with no ledger evidence", async () => {
  const missing = {
    id: "delivery-missing",
    orderId: "order-missing",
    ncmOrderId: 401,
    state: "DELIVERED",
    deliveredAt: new Date("2026-10-16T10:00:00.000Z"),
    codAmount: 226,
    ncmReconciliationRequired: false,
    order: { id: "order-missing", orderReference: "ORD-MISSING", amount: 226 },
  };
  const accounted = {
    ...missing,
    id: "delivery-accounted",
    orderId: "order-accounted",
    order: { ...missing.order, id: "order-accounted", orderReference: "ORD-ACCOUNTED" },
  };
  const documentOnly = {
    ...missing,
    id: "delivery-document-only",
    orderId: "order-document-only",
    order: { ...missing.order, id: "order-document-only", orderReference: "ORD-DOCUMENT" },
  };
  const client = {
    accountingEvent: {
      groupBy: async () => [],
      findMany: async () => [{ sourceId: "order-accounted" }],
    },
    deliveryOrder: { findMany: async () => [missing, accounted, documentOnly] },
    journalEntry: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [{ sourceId: "order-document-only" }] },
  };

  const status = await getDeliveryAccountingOutboxStatus(client, { includeLegacyReconciliation: true });

  assert.equal(status.untrackedCount, 1);
  assert.equal(status.untrackedDeliverySales[0].orderId, "order-missing");
  assert.equal(status.untrackedDeliverySales[0].ncmOrderId, 401);
  assert.equal(status.reviewRequiredCount, 1);
  assert.equal(status.reviewRequiredDeliverySales[0].orderId, "order-document-only");
});

test("NCM delivery recovery queues a normal sale event only for fully eligible, unaccounted deliveries", async () => {
  const order = {
    ...makeOrder(),
    status: "Delivered",
    fulfillmentStatus: "delivered",
    cancelledAt: null,
  };
  const delivery = {
    id: "delivery-1",
    orderId: order.id,
    ncmOrderId: 401,
    state: "DELIVERED",
    deliveredAt: new Date("2026-10-16T10:00:00.000Z"),
    ncmReconciliationRequired: false,
    customerDeliveryCharge: 22.6,
    order,
  };
  let createdEvent;
  const client = {
    deliveryOrder: { findUnique: async () => delivery },
    accountingEvent: {
      findUnique: async () => null,
      findFirst: async () => null,
      upsert: async (args) => {
        createdEvent = args.create;
        return { id: "event-backfill", ...args.create };
      },
    },
    journalEntry: {
      findUnique: async () => null,
      findFirst: async () => null,
    },
    accountingDocument: { findFirst: async () => null },
  };

  const events = await queueNcmDeliveryAccountingBackfill([order.id], client);

  assert.equal(events.length, 1);
  assert.equal(events[0].idempotencyKey, `DELIVERY_SALE:${order.id}`);
  assert.equal(createdEvent.effectiveAt.toISOString(), delivery.deliveredAt.toISOString());
  assert.equal(createdEvent.payload.order.id, order.id);
});

test("NCM delivery recovery refuses orders that already have a sale journal", async () => {
  const order = {
    ...makeOrder(),
    status: "Delivered",
    fulfillmentStatus: "delivered",
    cancelledAt: null,
  };
  const delivery = {
    orderId: order.id,
    ncmOrderId: 401,
    state: "DELIVERED",
    deliveredAt: new Date("2026-10-16T10:00:00.000Z"),
    ncmReconciliationRequired: false,
    order,
  };
  const client = {
    deliveryOrder: { findUnique: async () => delivery },
    accountingEvent: { findUnique: async () => null, findFirst: async () => null },
    journalEntry: {
      findUnique: async () => ({ id: "existing-journal" }),
      findFirst: async () => null,
    },
    accountingDocument: { findFirst: async () => null },
  };

  await assert.rejects(
    queueNcmDeliveryAccountingBackfill([order.id], client),
    (error) => error.code === "NCM_DELIVERY_BACKFILL_ALREADY_ACCOUNTED",
  );
});
