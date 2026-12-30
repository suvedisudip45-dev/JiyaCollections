import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import {
  applyNcmStatus,
  cancelPendingNcmDeliveryReturn,
  requestDeliveryReturn,
  suspendDeliveryReturnMarketingCardReward,
} from "../services/deliveryService.js";

const stubMethods = (t, replacements) => {
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, implementation] of replacements) target[key] = implementation;
  t.after(() => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  });
};

const makeHarness = () => {
  const returnRecord = { id: "delivery-return-1", state: "RETURN_REQUESTED" };
  const deliveryEvents = [];
  const cardEvents = [];
  let redemption = {
    id: "redemption-1",
    status: "CLAIMED",
    claimedAt: new Date("2026-10-01T10:00:00.000Z"),
    redeemedAt: null,
    suspendedFromStatus: null,
    suspendedAt: null,
    suspensionReason: null,
    suspendedForReturnId: null,
  };
  const card = {
    id: "card-1",
    cardCode: "CARD-1",
    physicalStatus: "ATTACHED",
    exchangeLockRequestId: null,
    hasBenefit: true,
    benefitId: "benefit-1",
    benefit: { id: "benefit-1", name: "Store discount", benefitType: "DISCOUNT", status: "ACTIVE" },
    campaign: { name: "Partner campaign", isOwnStore: false },
  };
  const tx = {
    marketingCardOrder: { findFirst: async () => ({ cardId: card.id }) },
    marketingCard: { findUnique: async () => card },
    marketingBenefitRedemption: {
      findUnique: async () => redemption,
      updateMany: async ({ where, data }) => {
        if (where.id !== redemption.id || where.status !== redemption.status) return { count: 0 };
        redemption = { ...redemption, ...data };
        return { count: 1 };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        cardEvents.push(data);
        return data;
      },
    },
    deliveryEvent: {
      findFirst: async ({ where }) => where.idempotencyKey
        ? deliveryEvents.find((event) => event.idempotencyKey === where.idempotencyKey) || null
        : { fromState: "DELIVERED" },
      create: async ({ data }) => {
        deliveryEvents.push(data);
        return data;
      },
    },
    deliveryReturn: {
      findUnique: async () => returnRecord,
      upsert: async () => returnRecord,
      updateMany: async ({ where, data }) => {
        if (where.id !== returnRecord.id || where.state !== returnRecord.state) return { count: 0 };
        Object.assign(returnRecord, data);
        return { count: 1 };
      },
    },
    deliveryOrder: {
      update: async ({ data }) => {
        tx.deliveryUpdate = data;
        return data;
      },
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: "delivery-1", state: "RETURN_REQUESTED" });
        tx.deliveryUpdate = data;
        return { count: 1 };
      },
    },
    order: {
      update: async ({ data }) => {
        tx.orderUpdate = data;
        return data;
      },
    },
    orderAssignment: {
      updateMany: async ({ data }) => {
        tx.assignmentUpdate = data;
        return { count: 1 };
      },
    },
    deliveryFinancialSettlement: {
      findUnique: async () => null,
      create: async ({ data }) => data,
    },
  };

  return {
    tx,
    returnRecord,
    deliveryEvents,
    cardEvents,
    getRedemption: () => redemption,
  };
};

test("NCM webhook return suspends a delivered order reward and cancellation restores it", async (t) => {
  const harness = makeHarness();
  const delivery = {
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 123,
    state: "DELIVERED",
    deliveredAt: new Date("2026-10-01T10:00:00.000Z"),
    codAmount: 0,
    customerDeliveryCharge: 0,
    order: {
      id: "order-1",
      userId: "customer-1",
      items: [],
      status: "Delivered",
      paymentMethod: "COD",
      payment: true,
      address: {},
    },
    events: [],
  };
  stubMethods(t, [
    [prisma, "$transaction", async (callback) => callback(harness.tx)],
    [prisma.stockTransferShipment, "findMany", async () => []],
    [prisma.customerReturn, "findFirst", async () => null],
    [prisma.deliveryOrder, "findMany", async () => [delivery]],
    [prisma.deliveryReturn, "findUnique", async () => harness.returnRecord],
  ]);
  harness.tx.deliveryOrder.update = async ({ data }) => {
    Object.assign(delivery, data);
    return delivery;
  };
  harness.tx.deliveryOrder.updateMany = async ({ data }) => {
    Object.assign(delivery, data);
    return { count: 1 };
  };

  const [returnResult] = await applyNcmStatus({
    payload: { order_id: 123, status: "Returned", timestamp: "2026-10-02T10:00:00.000Z" },
  });
  assert.equal(returnResult.deliveryState, "RETURN_REQUESTED");
  assert.equal(harness.getRedemption().status, "SUSPENDED");
  assert.equal(harness.deliveryEvents.some((event) => (
    event.eventType === "MARKETING_CARD_RETURN_REWARD_SUSPENDED"
  )), true);

  const [cancelResult] = await applyNcmStatus({
    payload: { order_id: 123, status: "Return Rejected", timestamp: "2026-10-03T10:00:00.000Z" },
  });
  assert.equal(cancelResult.cancelled, true);
  assert.equal(harness.getRedemption().status, "CLAIMED");
  assert.equal(harness.returnRecord.state, "RETURN_CANCELLED");
  assert.equal(delivery.state, "DELIVERED");
  assert.equal(harness.tx.orderUpdate.fulfillmentStatus, "delivered");
});

test("manual NCM return request suspends the linked marketing-card reward", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const restoreEnv = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const replacements = [
    [prisma, "$transaction", async (callback) => callback(tx)],
    [prisma.deliveryOrder, "findUnique", async () => delivery],
    [prisma.deliveryReturn, "findUnique", async () => null],
  ];
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  const returnEvents = [];
  let redemption = null;
  const returnRecord = { id: "delivery-return-1", state: "RETURN_REQUESTED" };
  const delivery = {
    id: "delivery-1",
    orderId: "order-1",
    manufacturerId: null,
    distributorId: "distributor-1",
    state: "IN_TRANSIT",
    ncmOrderId: 123,
    deliveredAt: null,
    order: { userId: "customer-1", paymentMethod: "COD", payment: false },
  };
  const card = {
    id: "card-1",
    cardCode: "CARD-1",
    physicalStatus: "ATTACHED",
    exchangeLockRequestId: null,
    hasBenefit: true,
    benefitId: "benefit-1",
    benefit: { id: "benefit-1", name: "Store discount", benefitType: "DISCOUNT", status: "ACTIVE" },
    campaign: { name: "Partner campaign", isOwnStore: false },
  };
  const tx = {
    deliveryReturn: {
      create: async () => returnRecord,
    },
    deliveryOrder: {
      update: async () => delivery,
    },
    order: {
      update: async () => delivery.order,
    },
    deliveryFinancialSettlement: {
      findUnique: async () => null,
      create: async ({ data }) => data,
    },
    deliveryEvent: {
      create: async ({ data }) => {
        returnEvents.push(data);
        return data;
      },
    },
    marketingCardOrder: { findFirst: async () => ({ cardId: card.id }) },
    marketingCard: { findUnique: async () => card },
    marketingBenefitRedemption: {
      findUnique: async () => redemption,
      create: async ({ data }) => {
        redemption = { id: "redemption-1", ...data };
        return redemption;
      },
    },
    marketingCardEvent: { create: async ({ data }) => data },
  };

  for (const [target, key, implementation] of replacements) target[key] = implementation;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async () => new Response(JSON.stringify({ data: { success: true } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  t.after(() => {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  });

  const result = await requestDeliveryReturn({
    deliveryId: delivery.id,
    distributorId: delivery.distributorId,
    reason: "Carrier return requested",
  });

  assert.equal(result.id, returnRecord.id);
  assert.equal(redemption.status, "SUSPENDED");
  assert.equal(returnEvents.some((event) => (
    event.eventType === "MARKETING_CARD_RETURN_REWARD_SUSPENDED" &&
    event.payloadJson.returnId === returnRecord.id
  )), true);
});

test("pending NCM return suspends the linked reward and cancellation restores it", async () => {
  const harness = makeHarness();
  const { tx, returnRecord } = harness;
  const delivery = {
    id: "delivery-1",
    orderId: "order-1",
    state: "RETURN_REQUESTED",
    order: { userId: "customer-1" },
  };

  await suspendDeliveryReturnMarketingCardReward(tx, delivery, returnRecord);
  assert.equal(harness.getRedemption().status, "SUSPENDED");
  assert.equal(harness.deliveryEvents[0].eventType, "MARKETING_CARD_RETURN_REWARD_SUSPENDED");
  assert.equal(harness.deliveryEvents[0].payloadJson.returnId, returnRecord.id);
  assert.equal(harness.cardEvents[0].eventType, "CARD_REWARD_SUSPENDED_AFTER_RETURN_REQUEST");

  const result = await cancelPendingNcmDeliveryReturn({
    tx,
    delivery,
    returnRecord,
    payload: { status: "Return Cancelled" },
    source: "NCM_WEBHOOK",
    actorId: null,
    eventKey: "ncm-return-cancelled",
  });

  assert.equal(result.previousState, "DELIVERED");
  assert.equal(harness.getRedemption().status, "CLAIMED");
  assert.equal(returnRecord.state, "RETURN_CANCELLED");
  assert.equal(tx.deliveryUpdate.state, "DELIVERED");
  assert.equal(tx.orderUpdate.fulfillmentStatus, "delivered");
  assert.equal(tx.assignmentUpdate.status, "delivered");
  assert.equal(harness.cardEvents[1].eventType, "CARD_REWARD_RESTORED_AFTER_RETURN_REJECTION");
});
