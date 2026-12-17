import assert from "node:assert/strict";
import test from "node:test";
import { getDistributorEarningReconciliationReport } from "../services/distributorEarningReconciliationReportService.js";

const earning = (overrides = {}) => ({
  id: "earning-1",
  distributorId: "dist-1",
  orderId: "order-1",
  assignmentId: "assignment-1",
  serviceType: "DELIVERY",
  effectiveAt: new Date("2026-01-01T00:00:00.000Z"),
  idempotencyKey: "earning-key-1",
  deliveryCharge: "125.00",
  incentiveAmount: "0.00",
  commissionAmount: "0.00",
  commissionEligibleAmount: "500.00",
  costAmount: "250.00",
  commissionRateSnapshot: "10.00",
  otherCharges: "0.00",
  vatRate: "0.00",
  vatAmount: "0.00",
  payableAmount: "125.00",
  accountingDocumentId: "document-1",
  journalEntryId: "journal-1",
  commissionBasis: "NET_PROFIT",
  snapshot: {
    commissionBasis: "NET_PROFIT",
    commissionRateSnapshot: "10.00",
    commissionEligibleAmount: "500.00",
    costAmount: "250.00",
    cogsSource: "FULFILLMENT_INVENTORY_COST",
  },
  ...overrides,
});

const sourceMocks = ({
  assignments = [],
  attempts = [],
  orders = [],
  deliveryOrders = [],
} = {}) => ({
  orderAssignment: { findMany: async () => assignments },
  distributorDeliveryFulfillmentAttempt: { findMany: async () => attempts },
  order: { findMany: async () => orders },
  deliveryOrder: { findMany: async () => deliveryOrders },
});

test("earning reconciliation report flags missing snapshots and detached payable documents without mutating records", async () => {
  const rows = [
    earning({ id: "earning-incomplete", snapshot: {} }),
    earning({
      id: "earning-detached",
      accountingDocumentId: null,
      journalEntryId: null,
    }),
  ];
  const client = {
    ...sourceMocks(),
    distributorServiceEarning: {
      findMany: async ({ where }) => (where.idempotencyKey
        ? rows.filter((row) => where.idempotencyKey.in.includes(row.idempotencyKey))
        : rows),
    },
    accountingDocument: {
      findMany: async () => [{
        id: "document-1",
        sourceId: "earning-incomplete",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        originalAmount: "125.00",
        side: "PAYABLE",
      }],
    },
    journalEntry: {
      findMany: async () => [{
        id: "journal-1",
        sourceId: "earning-1",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        idempotencyKey: "earning-key-1",
        status: "POSTED",
        totalDebit: "125.00",
        totalCredit: "125.00",
      }],
    },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.equal(report.scannedCount, 2);
  assert.equal(report.exceptionCount, 2);
  assert.ok(report.cases.find((row) => row.earningId === "earning-incomplete").reasons.includes("EARNING_SNAPSHOT_INCOMPLETE"));
  const detached = report.cases.find((row) => row.earningId === "earning-detached");
  assert.ok(detached.reasons.includes("PAYABLE_DOCUMENT_MISSING"));
  assert.ok(detached.reasons.includes("JOURNAL_ENTRY_MISSING"));
  assert.deepEqual(rows[0].snapshot, {});
});

test("earning reconciliation report treats complete historical basis and matched accounting documents as reconciled", async () => {
  const client = {
    ...sourceMocks(),
    distributorServiceEarning: { findMany: async () => [earning()] },
    accountingDocument: {
      findMany: async () => [{
        id: "document-1",
        sourceId: "earning-1",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        originalAmount: "125.00",
        side: "PAYABLE",
      }],
    },
    journalEntry: {
      findMany: async () => [{
        id: "journal-1",
        sourceId: "earning-1",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        idempotencyKey: "earning-key-1",
        status: "POSTED",
        totalDebit: "125.00",
        totalCredit: "125.00",
      }],
    },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.equal(report.exceptionCount, 0);
  assert.deepEqual(report.cases, []);
});

test("reconciliation finds completed self-deliveries missing their earning", async () => {
  const client = {
    ...sourceMocks({
      assignments: [{ id: "assignment-missing", orderId: "order-missing", status: "delivered" }],
      orders: [{ id: "order-missing", orderType: "ONLINE_STORE", directOrderType: null }],
    }),
    distributorServiceEarning: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    journalEntry: { findMany: async () => [] },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.equal(report.scannedDeliveryAssignments, 1);
  assert.equal(report.exceptionCount, 1);
  assert.equal(report.cases[0].sourceKey, "DISTRIBUTOR_DELIVERY_EARNING:assignment-missing");
  assert.ok(report.cases[0].reasons.includes("DELIVERY_EARNING_MISSING"));
});

test("reconciliation finds delivered NCM orders missing per-unit stock-transfer earnings", async () => {
  const client = {
    ...sourceMocks({
      assignments: [{
        id: "assignment-ncm",
        orderId: "order-ncm",
        status: "delivered",
        deliveryType: "NCM",
      }],
      orders: [{ id: "order-ncm", orderType: "ONLINE_STORE", directOrderType: null }],
      deliveryOrders: [{
        orderId: "order-ncm",
        state: "DELIVERED",
        ncmOrderId: 12345,
      }],
    }),
    distributorServiceEarning: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    journalEntry: { findMany: async () => [] },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.equal(report.exceptionCount, 1);
  assert.equal(report.cases[0].sourceKey, "DISTRIBUTOR_STOCK_TRANSFER_EARNING:order-ncm");
  assert.equal(report.cases[0].serviceType, "STOCK_TRANSFER");
  assert.ok(report.cases[0].reasons.includes("NCM_STOCK_TRANSFER_EARNING_MISSING"));
  assert.equal(report.cases[0].payableAmount, "0.00");
});

test("reconciliation checks each persisted attempt and reports missing partial-attempt history", async () => {
  const assignment = { id: "assignment-partial", orderId: "order-partial", status: "partially_delivered" };
  const client = {
    ...sourceMocks({
      assignments: [assignment],
      attempts: [{
        id: "attempt-1",
        assignmentId: assignment.id,
        orderId: assignment.orderId,
        attemptNumber: 1,
      }],
      orders: [{ id: assignment.orderId, orderType: "ONLINE_STORE", directOrderType: null }],
    }),
    distributorServiceEarning: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    journalEntry: { findMany: async () => [] },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.equal(report.scannedDeliveryAttempts, 1);
  assert.ok(report.cases.some((row) => row.sourceKey === "DISTRIBUTOR_DELIVERY_EARNING:assignment-partial:ATTEMPT:attempt-1"));

  const noAttemptClient = {
    ...sourceMocks({
      assignments: [assignment],
      orders: [{ id: assignment.orderId, orderType: "ONLINE_STORE", directOrderType: null }],
    }),
    distributorServiceEarning: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    journalEntry: { findMany: async () => [] },
  };
  const missingHistory = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client: noAttemptClient,
  });

  assert.ok(missingHistory.cases.some((row) =>
    row.reasons.includes("PARTIAL_DELIVERY_ATTEMPT_HISTORY_MISSING")));
});

test("reconciliation fails explicitly when a source required for coverage is unavailable", async () => {
  await assert.rejects(() => getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client: { distributorServiceEarning: { findMany: async () => [] } },
  }), { code: "EARNING_RECONCILIATION_UNAVAILABLE" });
});

test("reconciliation catches snapshot/component drift and invalid linked journals", async () => {
  const mismatchedEarning = earning({
    commissionAmount: "5.00",
    snapshot: {
      ...earning().snapshot,
      costAmount: "999.00",
    },
  });
  const client = {
    ...sourceMocks(),
    distributorServiceEarning: { findMany: async () => [mismatchedEarning] },
    accountingDocument: {
      findMany: async () => [{
        id: "document-1",
        sourceId: "earning-1",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        originalAmount: "125.00",
        side: "PAYABLE",
      }],
    },
    journalEntry: {
      findMany: async () => [{
        id: "journal-1",
        sourceId: "earning-1",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING",
        idempotencyKey: "wrong-key",
        status: "VOID",
        totalDebit: "125.00",
        totalCredit: "124.00",
      }],
    },
  };

  const report = await getDistributorEarningReconciliationReport({
    distributorId: "dist-1",
    client,
  });

  assert.ok(report.cases[0].reasons.includes("EARNING_PAYABLE_COMPONENTS_MISMATCH"));
  assert.ok(report.cases[0].reasons.includes("EARNING_SNAPSHOT_VALUE_MISMATCH"));
  assert.ok(report.cases[0].reasons.includes("JOURNAL_ENTRY_SOURCE_MISMATCH"));
  assert.ok(report.cases[0].reasons.includes("JOURNAL_STATUS_OR_BALANCE_INVALID"));
});
