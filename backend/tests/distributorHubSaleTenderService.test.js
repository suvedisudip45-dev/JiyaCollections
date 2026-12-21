import assert from "node:assert/strict";
import test from "node:test";
import {
  getDistributorHubSaleDailySummary,
  getKathmanduDayRange,
  normalizeDistributorDirectTender,
  recordDistributorHubSaleTender,
} from "../services/distributorHubSaleTenderService.js";

test("walk-in tender requires full supported tender but treats references as optional", () => {
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "cash",
  }), {
    paymentMethod: "CASH",
    externalReference: null,
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "QR_PAYMENT",
  }), {
    paymentMethod: "QR_PAYMENT",
    externalReference: null,
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "CARD",
  }), {
    paymentMethod: "CARD",
    externalReference: null,
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "QR_PAYMENT",
    tenderReference: "QR-123",
  }), {
    paymentMethod: "QR_PAYMENT",
    externalReference: "QR-123",
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "QR_PAYMENT",
    tenderReference: 123456,
  }), {
    paymentMethod: "QR_PAYMENT",
    externalReference: "123456",
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod: "CASH",
    tenderReference: null,
  }), {
    paymentMethod: "CASH",
    externalReference: null,
  });
  assert.deepEqual(normalizeDistributorDirectTender({
    directOrderType: "PHONE_ORDER",
    paymentMethod: "COD",
  }), {
    paymentMethod: "COD",
    externalReference: null,
  });
  assert.throws(
    () => normalizeDistributorDirectTender({ directOrderType: "HUB_VISIT", paymentMethod: "COD" }),
    { code: "HUB_SALE_TENDER_REQUIRED", statusCode: 400 },
  );
  assert.throws(
    () => normalizeDistributorDirectTender({
      directOrderType: "HUB_VISIT",
      paymentMethod: "CASH",
      tenderReference: { value: "invalid" },
    }),
    { code: "INVALID_TENDER_REFERENCE", statusCode: 400 },
  );
});

test("Kathmandu daily summary uses local midnight boundaries and rejects invalid dates", () => {
  const { start, end } = getKathmanduDayRange("2026-12-15");
  assert.equal(start.toISOString(), "2026-12-14T18:15:00.000Z");
  assert.equal(end.toISOString(), "2026-12-15T18:15:00.000Z");
  assert.throws(() => getKathmanduDayRange("2026-02-30"), { code: "INVALID_DATE" });
});

test("shop tender is recorded separately from company remittance", async () => {
  let created;
  const event = await recordDistributorHubSaleTender({
    client: {
      distributorCashEvent: {
        create: async ({ data }) => {
          created = data;
          return { id: "tender-1", ...data };
        },
      },
    },
    distributorId: "distributor-1",
    orderId: "order-1",
    amount: "250.00",
    paymentMethod: "QR_PAYMENT",
    externalReference: "QR-123",
    recordedByAccountId: "account-1",
    occurredAt: new Date("2026-12-15T10:00:00+05:45"),
  });

  assert.equal(event.id, "tender-1");
  assert.equal(created.eventType, "HUB_SALE_CUSTOMER_TENDER");
  assert.equal(created.status, "RECORDED");
  assert.equal(created.orderId, "order-1");
  assert.equal(created.amount.toFixed(2), "250.00");
  assert.equal(created.expectedAmount.toFixed(2), "250.00");
  assert.equal(created.externalReference, "QR-123");
  assert.match(created.notes, /excluded from online COD reconciliation/);
});

test("daily hub tender summary excludes rejected records without requiring tender verification", async () => {
  let query;
  const summary = await getDistributorHubSaleDailySummary({
    client: {
      distributorCashEvent: {
        groupBy: async (args) => {
          query = args;
          return [
            {
              paymentMethod: "CASH",
              status: "PENDING_VERIFICATION",
              _sum: { amount: "110.50" },
              _count: { _all: 2 },
            },
            {
              paymentMethod: "QR_PAYMENT",
              status: "VERIFIED",
              _sum: { amount: "50.25" },
              _count: { _all: 1 },
            },
            {
              paymentMethod: "CARD",
              status: "REJECTED",
              _sum: { amount: "999.00" },
              _count: { _all: 1 },
            },
          ];
        },
      },
    },
    distributorId: "distributor-1",
    date: "2026-12-15",
  });

  assert.equal(query.where.distributorId, "distributor-1");
  assert.equal(query.where.occurredAt.gte.toISOString(), "2026-12-14T18:15:00.000Z");
  assert.equal(summary.totalAmount, "160.75");
  assert.equal(summary.pendingVerificationAmount, "0.00");
  assert.equal(summary.receiptCount, 3);
  assert.deepEqual(summary.paymentMethods, [
    { method: "CASH", amount: "110.50", count: 2 },
    { method: "QR_PAYMENT", amount: "50.25", count: 1 },
  ]);
});
