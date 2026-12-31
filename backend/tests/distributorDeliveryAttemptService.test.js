import assert from "node:assert/strict";
import test from "node:test";
import { recordDistributorDeliveryAttempt } from "../services/distributorDeliveryAttemptService.js";
import { hashDistributorDeliveryAttemptRequest } from "../services/distributorDeliveryAttemptPricing.js";

const createHarness = () => {
  const state = { prepayments: [], collections: [] };
  const calls = {
    inventory: [],
    earnings: [],
    stockTransfers: [],
    accounting: [],
    audits: [],
    assignmentUpdate: null,
    orderUpdate: null,
  };
  const order = {
    id: "order-partial-service",
    orderReference: "ORD123",
    userId: null,
    amount: 200,
    deliveryFee: 20,
    paymentMethod: "CARD",
    payment: false,
    items: [{ productId: "shirt", size: "M", color: "Blue", quantity: 2, purchasedUnitPrice: 100, costPrice: 20 }],
    locationPricingSnapshot: null,
  };
  const assignment = {
    id: "assignment-1",
    orderId: order.id,
    distributorId: "dist-1",
    deliveryType: "SELF_DELIVERY",
    status: "on_the_way",
    paperBillStatus: "NO_PHYSICAL_COPY",
  };
  let createdAttempt = null;
  const tx = {
    distributorDeliveryFulfillmentAttempt: {
      findUnique: async () => createdAttempt,
      findMany: async () => [],
      create: async ({ data }) => {
        createdAttempt = { ...data };
        return createdAttempt;
      },
    },
    orderAssignment: {
      findFirst: async () => assignment,
      updateMany: async ({ data }) => {
        calls.assignmentUpdate = data;
        return { count: 1 };
      },
    },
    deliveryOrder: { findUnique: async () => null },
    order: {
      findUnique: async () => order,
      update: async ({ data }) => {
        calls.orderUpdate = data;
        return { ...order, ...data };
      },
    },
    distributor: { findUnique: async () => ({ id: "dist-1", name: "Distributor" }) },
    orderAdminPaymentReceipt: {
      aggregate: async () => ({
        _sum: { amount: state.prepayments.reduce((total, receipt) => total + Number(receipt.amount), 0) },
      }),
    },
    distributorCashEvent: {
      aggregate: async () => ({
        _sum: { amount: state.collections.reduce((total, event) => total + Number(event.amount), 0) },
      }),
      create: async ({ data }) => {
        const event = { id: `collection-${state.collections.length + 1}`, ...data };
        state.collections.push(event);
        return event;
      },
    },
  };
  return {
    calls,
    tx,
    state,
    getAttempt: () => createdAttempt,
    input: {
      distributorId: "dist-1",
      assignmentIdOrOrderId: assignment.id,
      deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 1 }],
      idempotencyKey: "attempt-key-1",
      notificationConfig: { enabled: false, sms: { enabled: false } },
      client: {
        $transaction: async (callback) => callback(tx),
      },
      consumeInventory: async (input) => {
        calls.inventory.push(input);
        return { accountingItems: input.items.map((item) => ({ ...item })) };
      },
      accrueDeliveryEarning: async (input) => calls.earnings.push(input),
      accrueStockTransferEarning: async (input) => calls.stockTransfers.push(input),
      enqueueSale: async (input) => {
        calls.accounting.push(input);
        return { status: "PENDING" };
      },
      writeAudit: async (input) => calls.audits.push(input),
    },
  };
};

test("partial delivery persists per-attempt quantity and queues only that attempt's sale", async () => {
  const harness = createHarness();
  const result = await recordDistributorDeliveryAttempt(harness.input);

  assert.equal(result.attempt.outcome, "PARTIAL");
  assert.equal(result.attempt.attemptNumber, 1);
  assert.equal(result.attempt.deliveredQuantity, 1);
  assert.equal(String(result.attempt.merchandiseAmount), "100");
  assert.equal(String(result.attempt.deliveryFeeAmount), "10");
  assert.equal(String(result.attempt.totalAmount), "110");
  assert.equal(harness.calls.assignmentUpdate.status, "partially_delivered");
  assert.equal(harness.calls.orderUpdate.fulfillmentStatus, "PARTIALLY_DELIVERED");
  assert.equal(harness.calls.inventory[0].items[0].quantity, 1);
  assert.equal(harness.calls.inventory[0].fulfillmentAttemptId, result.attempt.id);
  assert.equal(harness.calls.earnings[0].fulfillmentAttemptId, result.attempt.id);
  assert.equal(harness.calls.earnings[0].deliveryChargeOverride, undefined);
  assert.equal(harness.calls.stockTransfers[0].fulfillmentAttemptId, result.attempt.id);
  assert.equal(harness.calls.accounting[0].fulfillmentAttempt.id, result.attempt.id);
});

test("partial delivery applies a verified installment before calculating remaining COD", async () => {
  const harness = createHarness();
  const findOrder = harness.tx.order.findUnique;
  harness.tx.order.findUnique = async () => {
    const order = await findOrder();
    return { ...order, paymentMethod: "COD" };
  };
  harness.state.prepayments.push({ amount: "50.00" });
  await recordDistributorDeliveryAttempt({
    ...harness.input,
    collectionAmount: "60.00",
    collectionConfirmed: true,
    actorContext: { actorId: "distributor-user-1" },
  });

  assert.equal(String(harness.getAttempt().totalAmount), "110");
  assert.equal(String(harness.getAttempt().collectionAmount), "60.00");
  assert.equal(String(harness.state.collections[0].amount), "60.00");
  assert.equal(String(harness.calls.accounting[0].order.paymentAdvanceAmount), "50");
});

test("delivery attempt replay is idempotent and a reused key with changed quantities conflicts", async () => {
  const harness = createHarness();
  const first = await recordDistributorDeliveryAttempt(harness.input);
  const replay = await recordDistributorDeliveryAttempt(harness.input);

  assert.equal(replay.duplicate, true);
  assert.equal(replay.attempt.id, first.attempt.id);
  assert.equal(harness.calls.inventory.length, 1);
  await assert.rejects(() => recordDistributorDeliveryAttempt({
    ...harness.input,
    deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 2 }],
  }), { code: "IDEMPOTENCY_KEY_REUSED" });
});

test("failed OTP attempts commit their retry counter without consuming stock", async () => {
  const harness = createHarness();
  const previousSecret = process.env.OTP_SERVER_SECRET;
  process.env.OTP_SERVER_SECRET = "delivery-otp-attempt-test-secret-with-at-least-32-characters";
  harness.tx.order.findUnique = async () => ({
    ...harness.tx.order.order,
    id: "order-partial-service",
    amount: 200,
    deliveryFee: 20,
    paymentMethod: "COD",
    payment: false,
    items: [{ productId: "shirt", size: "M", color: "Blue", quantity: 2, purchasedUnitPrice: 100 }],
    locationPricingSnapshot: null,
  });
  const order = await harness.tx.order.findUnique();
  const deliveredItems = harness.input.deliveredItems;
  const challenge = {
    id: "challenge-1",
    distributorId: "dist-1",
    status: "PENDING",
    activeOrderKey: `${order.id}:ACTIVE`,
    collectionAmount: "110.00",
    deliveryAttemptRequestHash: hashDistributorDeliveryAttemptRequest({
      deliveredItems,
      collectionAmount: "110.00",
      paymentMethod: "CASH",
    }),
    codeHash: "0".repeat(64),
    attemptCount: 0,
    maxAttempts: 5,
    expiresAt: new Date(Date.now() + 60_000),
  };
  harness.tx.deliveryOtpChallenge = {
    findUnique: async () => challenge,
    updateMany: async ({ data }) => {
      if (data.attemptCount?.increment) challenge.attemptCount += data.attemptCount.increment;
      if (data.status) challenge.status = data.status;
      if ("activeOrderKey" in data) challenge.activeOrderKey = data.activeOrderKey;
      return { count: 1 };
    },
  };
  harness.input.collectionAmount = "110.00";
  harness.input.otpCode = "000000";
  harness.input.actorContext = { actorId: "account-1" };
  harness.input.notificationConfig = { enabled: true, sms: { enabled: true } };
  harness.input.client.$transaction = async (callback) => {
    const before = { ...challenge };
    try {
      return await callback(harness.tx);
    } catch (error) {
      Object.assign(challenge, before);
      throw error;
    }
  };

  try {
    await assert.rejects(() => recordDistributorDeliveryAttempt(harness.input), {
      code: "INVALID_DELIVERY_OTP",
    });
    assert.equal(challenge.attemptCount, 1);
    assert.equal(harness.calls.inventory.length, 0);
    assert.equal(harness.getAttempt(), null);
  } finally {
    if (previousSecret === undefined) delete process.env.OTP_SERVER_SECRET;
    else process.env.OTP_SERVER_SECRET = previousSecret;
  }
});

test("delivery attempt attaches scanned ORDER_PICK unit IDs to inventory consumption and order items", async () => {
  const harness = createHarness();
  harness.tx.inventorySku = {
    findMany: async () => [{
      id: "sku-shirt-m-blue",
      productId: "shirt",
      size: "M",
      color: "Blue",
      sizeKey: "m",
      colorKey: "blue",
      product: { name: "Shirt" },
    }],
  };
  harness.tx.warehouseScanEvent = {
    findMany: async () => [
      {
        id: "scan-1",
        inventorySkuId: "sku-shirt-m-blue",
        inventoryUnitId: "unit-scanned-1",
        scanCode: "QR-SHIRT-001",
        operation: "PICK",
        quantity: 1,
        matched: true,
        details: {},
        createdAt: new Date(),
        inventoryUnit: { unitCode: "QR-SHIRT-001" },
      },
      {
        id: "scan-2",
        inventorySkuId: "sku-shirt-m-blue",
        inventoryUnitId: "unit-scanned-2",
        scanCode: "QR-SHIRT-002",
        operation: "PICK",
        quantity: 1,
        matched: true,
        details: {},
        createdAt: new Date(),
        inventoryUnit: { unitCode: "QR-SHIRT-002" },
      },
    ],
  };

  await recordDistributorDeliveryAttempt(harness.input);

  assert.deepEqual(harness.calls.inventory[0].items[0].inventoryUnitIds, ["unit-scanned-1"]);
  assert.deepEqual(harness.calls.orderUpdate.items[0].inventoryUnitIds, ["unit-scanned-1"]);
});

test("delivery attempt persists productionCostAllocations onto order items", async () => {
  const harness = createHarness();
  harness.input.deliveredItems = [{ productId: "shirt", size: "M", color: "Blue", quantity: 2 }];
  harness.input.consumeInventory = async (input) => {
    harness.calls.inventory.push(input);
    return {
      accountingItems: input.items.map((item) => ({
        ...item,
        productionCostAllocations: [{ quantity: 2, costLayerId: "layer-1", unitCogs: "420.00" }],
        legacyCostQuantity: 0,
      })),
    };
  };

  await recordDistributorDeliveryAttempt(harness.input);

  assert.deepEqual(harness.calls.orderUpdate.items[0].productionCostAllocations, [
    { quantity: 2, costLayerId: "layer-1", unitCogs: "420.00" },
  ]);
  assert.equal(harness.calls.orderUpdate.items[0].legacyCostQuantity, 0);
});
