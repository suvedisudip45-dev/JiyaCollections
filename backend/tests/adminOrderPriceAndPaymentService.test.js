import assert from "node:assert/strict";
import test from "node:test";
import {
  adjustAdminOrderPrice,
  recordAdminOrderBankPayment,
  recordAdminOrderCodReceipt,
} from "../services/adminOrderPriceAndPaymentService.js";

const makeOrder = (overrides = {}) => ({
  id: "order-1",
  orderReference: "ORD12345",
  userId: "customer-1",
  orderType: "ONLINE_STORE",
  status: "Order Placed",
  paymentMethod: "COD",
  payment: false,
  amount: 100,
  deliveryFee: 0,
  locationPricingSnapshot: {
    pricingSnapshot: {
      version: 2,
      currency: "NPR",
      lines: [],
      totals: {
        subtotal: "100",
        discountTotal: "0",
        deliveryFee: "0",
        otherAdjustments: "0",
        preCommercialRoundingTotal: "100",
        finalPayableTotal: "100",
      },
    },
  },
  deliveryOrder: null,
  adminPaymentReceipt: null,
  ...overrides,
});

const makeTransaction = (order, calls = {}) => {
  let createdAdjustment = null;
  let createdReceipt = null;
  const tx = {
    order: {
      findUnique: async () => order,
      update: async ({ data }) => {
        calls.orderUpdate = data;
        Object.assign(order, data);
        return order;
      },
    },
    orderAssignment: { findUnique: async () => null },
    ncmRequestAttempt: { findFirst: async () => null },
    orderPriceAdjustment: {
      findUnique: async () => null,
      create: async ({ data }) => {
        createdAdjustment = { id: "adjustment-1", createdAt: new Date("2026-12-03T00:00:00Z"), ...data };
        calls.adjustment = createdAdjustment;
        return createdAdjustment;
      },
    },
    orderAdminPaymentReceipt: {
      findUnique: async () => null,
      create: async ({ data }) => {
        createdReceipt = { id: "receipt-1", ...data };
        calls.receipt = createdReceipt;
        return createdReceipt;
      },
    },
    deliveryOrder: {
      updateMany: async (args) => {
        calls.deliveryUpdate = args;
        return { count: 1 };
      },
    },
    financialAccount: {
      findUnique: async ({ where }) => ({
        id: where.id,
        status: "ACTIVE",
        accountType: where.id === "cash-treasury" ? "CASH" : "BANK",
        currency: "NPR",
        accountingAccount: {
          id: "gl-1",
          accountCode: where.id === "cash-treasury" ? "1110" : "1120",
          isActive: true,
        },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    user: {
      findUnique: async () => ({ name: "Customer One", firstName: null, lastName: null }),
    },
    cashTransaction: {
      create: async ({ data }) => {
        calls.cashTransaction = data;
        return { id: "cash-1", ...data };
      },
    },
  };
  return {
    tx,
    client: {
      $transaction: async (callback, options) => {
        assert.equal(options.isolationLevel, "Serializable");
        return callback(tx);
      },
    },
    get createdAdjustment() { return createdAdjustment; },
    get createdReceipt() { return createdReceipt; },
  };
};

test("Admin order discount records an audited adjustment and updates only the payable snapshot", async () => {
  const order = makeOrder();
  const calls = {};
  const { client } = makeTransaction(order, calls);
  const result = await adjustAdminOrderPrice({
    orderId: order.id,
    kind: "DISCOUNT",
    amount: "15.00",
    reason: "Approved discount for this customer.",
    idempotencyKey: "discount-request-1",
    actorId: "admin-1",
    client,
    writeAudit: async (_actor, event) => { calls.audit = event; },
  });

  assert.equal(result.previousTotal, "100.00");
  assert.equal(result.adjustedTotal, "85.00");
  assert.equal(calls.orderUpdate.locationPricingSnapshot.adminPriceAdjustments[0].kind, "DISCOUNT");
  assert.equal(calls.audit.action, "ORDER_ADMIN_PRICE_ADJUSTED");
  assert.equal(calls.audit.afterState.total, "85.00");
});

test("Admin bank/QR receipt records a full customer advance and clears COD without changing delivery state", async () => {
  const order = makeOrder({
    deliveryOrder: { id: "delivery-1", state: "READY_TO_DELIVER", ncmOrderId: null },
  });
  const calls = {};
  const { client } = makeTransaction(order, calls);
  const result = await recordAdminOrderBankPayment({
    orderId: order.id,
    tenderMethod: "QR_PAYMENT",
    financialAccountId: "treasury-1",
    evidenceReference: "QR-TXN-2026-001",
    idempotencyKey: "bank-receipt-request-1",
    actorId: "admin-1",
    client,
    ensureParty: async () => ({ id: "party-1" }),
    postJournal: async (entry) => {
      calls.journal = entry;
      return { id: "journal-1" };
    },
    writeAudit: async (_actor, event) => { calls.audit = event; },
  });

  assert.equal(result.receipt.amount.toString(), "100");
  assert.equal(calls.cashTransaction.toAccountId, "treasury-1");
  assert.equal(calls.journal.lines[1].accountCode, "2140");
  assert.equal(calls.orderUpdate.payment, true);
  assert.equal(calls.orderUpdate.paymentMethod, "QR_PAYMENT");
  assert.equal(calls.deliveryUpdate.data.codAmount, 0);
  assert.equal(calls.audit.action, "ORDER_ADMIN_BANK_PAYMENT_RECORDED");
  assert.equal(order.status, "Order Placed");
});

test("Admin cannot record a QR payment after carrier handoff", async () => {
  const order = makeOrder({
    deliveryOrder: { id: "delivery-1", state: "IN_TRANSIT", ncmOrderId: 77 },
  });
  const { client } = makeTransaction(order);

  await assert.rejects(recordAdminOrderBankPayment({
    orderId: order.id,
    tenderMethod: "QR_PAYMENT",
    financialAccountId: "treasury-1",
    evidenceReference: "QR-TXN-2026-002",
    idempotencyKey: "bank-receipt-request-2",
    actorId: "admin-1",
    client,
  }), { code: "ORDER_HANDOFF_LOCKED", statusCode: 409 });
});

test("Admin COD receipt posts to the selected cash account and clears self-delivery COD", async () => {
  const order = makeOrder({
    orderType: "ADMIN_DIRECT",
    deliveryOrder: { id: "delivery-1", state: "READY_TO_DELIVER", ncmOrderId: null },
  });
  const calls = {};
  const { client } = makeTransaction(order, calls);
  const result = await recordAdminOrderCodReceipt({
    orderId: order.id,
    tenderMethod: "CASH",
    financialAccountId: "cash-treasury",
    evidenceReference: "CASH-RECEIPT-001",
    idempotencyKey: "cod-receipt-request-1",
    actorId: "admin-1",
    client,
    ensureParty: async () => ({ id: "party-1" }),
    postJournal: async (entry) => {
      calls.journal = entry;
      return { id: "journal-1" };
    },
    writeAudit: async (_actor, event) => { calls.audit = event; },
  });

  assert.equal(result.alreadyProcessed, false);
  assert.equal(calls.cashTransaction.toAccountId, "cash-treasury");
  assert.equal(calls.journal.lines[0].accountCode, "1110");
  assert.equal(calls.orderUpdate.payment, true);
  assert.equal(calls.orderUpdate.paymentMethod, "CASH");
  assert.equal(calls.deliveryUpdate.data.codAmount, 0);
  assert.equal(calls.audit.action, "ORDER_ADMIN_COD_RECEIPT_RECORDED");
});

test("Admin COD receipt clears linked NCM COD before out-for-delivery and verifies through the injected carrier updater", async () => {
  const order = makeOrder({
    deliveryOrder: {
      id: "delivery-1",
      state: "ARRIVED_AT_DESTINATION",
      ncmStatus: "Arrived",
      ncmOrderId: 77,
    },
  });
  const calls = {};
  const { client } = makeTransaction(order, calls);
  const result = await recordAdminOrderCodReceipt({
    orderId: order.id,
    tenderMethod: "QR_PAYMENT",
    financialAccountId: "treasury-1",
    evidenceReference: "QR-RECEIPT-001",
    idempotencyKey: "cod-receipt-request-2",
    actorId: "admin-1",
    client,
    verifyNcmReceiptWindow: async (request) => { calls.ncmWindowCheck = request; },
    updateNcmCod: async (request) => { calls.ncmUpdate = request; },
    ensureParty: async () => ({ id: "party-1" }),
    postJournal: async () => ({ id: "journal-1" }),
    writeAudit: async () => {},
  });

  assert.deepEqual(calls.ncmWindowCheck, { ncmOrderId: 77 });
  assert.deepEqual(calls.ncmUpdate, { ncmOrderId: 77, expectedCod: 0 });
  assert.equal(result.ncmCodUpdated, true);
  assert.equal(calls.deliveryUpdate.where.ncmOrderId, 77);
  assert.equal(calls.deliveryUpdate.data.codAmount, 0);
});

test("Admin cannot record COD after an NCM parcel is sent out for delivery", async () => {
  const order = makeOrder({
    deliveryOrder: {
      id: "delivery-1",
      state: "OUT_FOR_DELIVERY",
      ncmStatus: "Sent for Delivery",
      ncmOrderId: 77,
    },
  });
  const { client } = makeTransaction(order);
  let carrierUpdateCalled = false;

  await assert.rejects(recordAdminOrderCodReceipt({
    orderId: order.id,
    tenderMethod: "CASH",
    financialAccountId: "cash-treasury",
    evidenceReference: "CASH-RECEIPT-002",
    idempotencyKey: "cod-receipt-request-3",
    actorId: "admin-1",
    client,
    updateNcmCod: async () => { carrierUpdateCalled = true; },
  }), { code: "NCM_COD_RECEIPT_LOCKED", statusCode: 409 });
  assert.equal(carrierUpdateCalled, false);
});
