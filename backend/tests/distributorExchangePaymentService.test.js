import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  reviewDistributorExchangePaymentEvidence,
  submitDistributorExchangePaymentEvidence,
} from "../services/distributorExchangePaymentService.js";

const createHarness = (priceDifference = "250.00", deliveryRoute = "NCM", customerExchangeCharge = "0.00") => {
  const state = {
    request: {
      id: "exchange-1",
      deliveryRoute,
      distributorId: deliveryRoute === "DISTRIBUTOR" ? "dist-1" : null,
      settlementDistributorId: deliveryRoute === "NCM" ? "dist-1" : null,
      status: deliveryRoute === "DISTRIBUTOR" ? "APPROVED_FOR_DISTRIBUTOR" : "NCM_CREATED",
      priceDifference: new Prisma.Decimal(priceDifference),
      customerExchangeCharge: new Prisma.Decimal(customerExchangeCharge),
      exchangeJournalEntryId: "journal-1",
    },
    cashEvents: [],
    exchangeEvents: [],
    audits: [],
  };
  const matches = (record, where) => Object.entries(where).every(([key, value]) => {
    if (key === "OR") return value.some((condition) => matches(record, condition));
    return value?.in ? value.in.includes(record[key]) : record[key] === value;
  });
  const tx = {
    orderExchangeRequest: {
      findFirst: async ({ where }) => matches(state.request, where) ? state.request : null,
    },
    distributorCashEvent: {
      findUnique: async ({ where }) => state.cashEvents.find((event) => event.idempotencyKey === where.idempotencyKey) || null,
      findFirst: async ({ where }) => state.cashEvents.find((event) => matches(event, where)) || null,
      create: async ({ data }) => {
        const event = { id: `cash-${state.cashEvents.length + 1}`, ...data };
        state.cashEvents.push(event);
        return event;
      },
      updateMany: async ({ where, data }) => {
        const event = state.cashEvents.find((candidate) => matches(candidate, where));
        if (!event) return { count: 0 };
        Object.assign(event, data);
        return { count: 1 };
      },
    },
    accountingDocument: {
      findUnique: async ({ where }) => ({ id: `document-${where.idempotencyKey}` }),
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        state.exchangeEvents.push(data);
        return data;
      },
    },
    systemAuditOutbox: {
      create: async ({ data }) => {
        state.audits.push(data);
        return { id: `audit-${state.audits.length}` };
      },
    },
  };
  return { state, client: { $transaction: async (callback) => callback(tx) } };
};

const submit = (client, overrides = {}) => submitDistributorExchangePaymentEvidence({
  distributorId: "dist-1",
  requestId: "exchange-1",
  amount: "250.00",
  paymentMethod: "MOBILE_WALLET",
  externalReference: "wallet-tx-1",
  evidenceUrl: "https://res.cloudinary.com/test/payment.png",
  idempotencyKey: "exchange-payment-1",
  recordedByAccountId: "account-1",
  client,
  now: new Date("2026-10-10T10:00:00.000Z"),
  ...overrides,
});

test("NCM exchange upgrade evidence is rejected because NCM collects the difference as COD", async () => {
  const { state, client } = createHarness("250.00", "NCM", "25.00");
  await assert.rejects(
    () => submit(client, { amount: "275.00" }),
    (error) => error.code === "EXCHANGE_UPGRADE_COLLECTED_BY_NCM",
  );
  assert.equal(state.cashEvents.length, 0);
  assert.equal(state.audits.length, 0);
});

test("NCM exchange downgrade evidence records a distributor-paid customer refund", async () => {
  const { state, client } = createHarness("-175.50", "NCM", "25.50");
  const result = await submit(client, { amount: "150.00" });
  assert.equal(result.cashEvent.eventType, "EXCHANGE_DOWNGRADE_REFUND");
  assert.equal(result.cashEvent.amount.toFixed(2), "150.00");
  assert.equal(state.request.settlementDistributorId, "dist-1");
});

test("self-delivery exchange price-difference evidence is exact, audited, and Admin-verifiable", async () => {
  const { state, client } = createHarness("75.00", "DISTRIBUTOR", "25.00");
  const submitted = await submit(client, {
    amount: "100.00",
    idempotencyKey: "self-delivery-exchange-payment",
  });
  assert.equal(submitted.cashEvent.eventType, "EXCHANGE_UPGRADE_COLLECTION");
  assert.equal(submitted.cashEvent.amount.toFixed(2), "100.00");
  assert.equal(submitted.cashEvent.status, "PENDING_VERIFICATION");
  assert.equal(state.request.distributorId, "dist-1");

  const reviewed = await reviewDistributorExchangePaymentEvidence({
    requestId: "exchange-1",
    cashEventId: submitted.cashEvent.id,
    decision: "VERIFY",
    reviewerAccountId: "admin-1",
    client,
  });
  assert.equal(reviewed.decision, "VERIFIED");
  assert.equal(state.cashEvents[0].status, "VERIFIED");
});

test("exchange charge offsets downgrade refunds and is included in the exact distributor payout amount", async () => {
  const { state, client } = createHarness("-175.50", "DISTRIBUTOR", "25.50");
  const result = await submit(client, {
    amount: "150.00",
    idempotencyKey: "self-delivery-net-refund",
  });

  assert.equal(result.cashEvent.eventType, "EXCHANGE_DOWNGRADE_REFUND");
  assert.equal(result.cashEvent.amount.toFixed(2), "150.00");
  assert.equal(state.cashEvents.length, 1);
});

test("Admin can verify distributor payment evidence and link an existing accounting document", async () => {
  const { state, client } = createHarness("-175.50");
  const submitted = await submit(client, {
    amount: "175.50",
    idempotencyKey: "exchange-refund-1",
  });
  const result = await reviewDistributorExchangePaymentEvidence({
    requestId: "exchange-1",
    cashEventId: submitted.cashEvent.id,
    decision: "VERIFY",
    reviewerAccountId: "admin-1",
    actorContext: { ipAddress: "127.0.0.1" },
    client,
    now: new Date("2026-10-11T10:00:00.000Z"),
  });

  assert.equal(result.decision, "VERIFIED");
  assert.equal(state.cashEvents[0].status, "VERIFIED");
  assert.equal(state.cashEvents[0].accountingDocumentId, "document-DISTRIBUTOR_CUSTOMER_REFUND:EXCHANGE-exchange-1");
  assert.equal(state.cashEvents[0].journalEntryId, "journal-1");
});

test("verifying NCM exchange refund evidence submits the approved exchange after commit", async () => {
  const { state, client } = createHarness("-250.00");
  state.request.status = "APPROVED";
  const submitted = await submit(client, { amount: "250.00" });
  const originalTransaction = client.$transaction;
  let reviewCommitted = false;
  client.$transaction = async (callback) => {
    const result = await originalTransaction(callback);
    reviewCommitted = true;
    return result;
  };
  let submissionCount = 0;
  const result = await reviewDistributorExchangePaymentEvidence({
    requestId: "exchange-1",
    cashEventId: submitted.cashEvent.id,
    decision: "VERIFY",
    reviewerAccountId: "admin-1",
    client,
    submitNcmExchange: async (requestId) => {
      assert.equal(reviewCommitted, true);
      assert.equal(requestId, "exchange-1");
      submissionCount += 1;
      state.request.status = "NCM_CREATED";
      return { status: "NCM_CREATED" };
    },
  });

  assert.equal(result.decision, "VERIFIED");
  assert.equal(result.ncmSubmission, "NCM_CREATED");
  assert.equal(submissionCount, 1);
});

test("Admin rejection allows corrected NCM exchange refund evidence", async () => {
  const { state, client } = createHarness("-250.00");
  const submitted = await submit(client, { amount: "250.00" });
  const result = await reviewDistributorExchangePaymentEvidence({
    requestId: "exchange-1",
    cashEventId: submitted.cashEvent.id,
    decision: "REJECT",
    reviewNotes: "Screenshot does not show the transaction",
    reviewerAccountId: "admin-1",
    client,
  });
  assert.equal(result.decision, "REJECTED");
  assert.equal(state.cashEvents[0].status, "REJECTED");

  const corrected = await submit(client, { amount: "250.00", idempotencyKey: "exchange-payment-2" });
  assert.equal(corrected.isReplay, false);
  assert.equal(state.cashEvents.length, 2);
});
