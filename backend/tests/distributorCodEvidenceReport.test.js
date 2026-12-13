import assert from "node:assert/strict";
import test from "node:test";
import { getDistributorCodEvidenceReport } from "../services/distributorCashSettlementService.js";

const createHarness = ({ documents = [], collections = [], remittances = [], settlements = [], allocations = [] } = {}) => ({
  accountingParty: {
    findUnique: async () => ({ id: "party-1" }),
  },
  accountingDocument: {
    findMany: async () => documents,
  },
  distributorCashEvent: {
    findMany: async () => collections,
  },
  distributorRemittanceBatch: {
    findMany: async () => remittances,
  },
  distributorBalanceSettlement: {
    findMany: async () => settlements,
  },
  accountingAllocation: {
    findMany: async () => allocations,
  },
});

test("COD evidence report separates gross, collected, pending, and treasury receipt", async () => {
  const client = createHarness({
    documents: [{
      id: "cod-doc-1",
      sourceId: "order-1",
      documentNumber: "COD-1",
      originalAmount: "5000",
      allocatedAmount: "2000",
      remainingAmount: "3000",
      status: "PARTIALLY_PAID",
      issueDate: new Date(),
    }],
    collections: [{
      id: "collection-1",
      orderId: "order-1",
      amount: "5000",
      status: "VERIFIED",
      occurredAt: new Date(),
    }],
    remittances: [{
      id: "remit-1",
      amount: "2000",
      status: "VERIFIED",
      receivedAt: new Date(),
      events: [{ id: "event-1", status: "POSTED", journalEntryId: "journal-1", cashTransactionId: "cash-1" }],
    }],
    allocations: [{
      id: "allocation-1",
      documentId: "cod-doc-1",
      amount: "2000",
      allocationType: null,
      reversesAllocationId: null,
      journalEntryId: "journal-1",
      settlementBatchId: null,
    }],
  });
  const report = await getDistributorCodEvidenceReport({ distributorId: "dist-1", client });
  assert.equal(report.grossCod, "5000.00");
  assert.equal(report.collectedCod, "5000.00");
  assert.equal(report.verifiedRemittance, "2000.00");
  assert.equal(report.openCodReceivable, "3000.00");
  assert.equal(report.treasuryReceiptRecorded, "2000.00");
});

test("COD evidence report excludes receipts allocated to hub-sale invoices", async () => {
  const report = await getDistributorCodEvidenceReport({
    distributorId: "dist-1",
    client: createHarness({
      documents: [{
        id: "cod-doc",
        sourceId: "cod-order",
        documentNumber: "COD-1",
        originalAmount: "500",
        remainingAmount: "500",
        status: "OPEN",
        issueDate: new Date(),
      }],
      collections: [{
        id: "collection-1",
        orderId: "cod-order",
        amount: "500",
        status: "VERIFIED",
      }],
      settlements: [{
        id: "hub-settlement",
        cashAmount: "200",
        postedAt: new Date(),
      }],
      allocations: [{
        id: "hub-allocation",
        documentId: "hub-doc",
        amount: "200",
        allocationType: "CASH",
        reversesAllocationId: null,
        journalEntryId: "hub-journal",
        settlementBatchId: "hub-settlement",
      }],
    }),
  });

  assert.equal(report.treasuryReceiptRecorded, "0.00");
  assert.equal(report.settlementReceipt, "0.00");
  assert.equal(report.collectedButUnremitted, "500.00");
  assert.equal(report.variance, "0.00");
});

test("pending remittance remains unresolved and is not counted as treasury receipt", async () => {
  const client = createHarness({
    documents: [{ originalAmount: "1000", remainingAmount: "1000", status: "OPEN" }],
    collections: [{ amount: "1000", status: "VERIFIED" }],
    remittances: [{ id: "remit-pending", amount: "1000", status: "PENDING_REVIEW", receivedAt: new Date(), events: [] }],
  });
  const report = await getDistributorCodEvidenceReport({ distributorId: "dist-1", client });
  assert.equal(report.pendingRemittance, "1000.00");
  assert.equal(report.treasuryReceiptRecorded, "0.00");
  assert.equal(report.status, "PENDING_REMITTANCE_REVIEW");
});

test("ambiguous COD evidence produces reconciliation status", async () => {
  const client = createHarness({
    documents: [{ originalAmount: "3000", remainingAmount: "3000", status: "OPEN" }],
    collections: [{ amount: "1000", status: "VERIFIED" }],
  });
  const report = await getDistributorCodEvidenceReport({ distributorId: "dist-1", client });
  assert.equal(report.grossCod, "3000.00");
  assert.equal(report.collectedCod, "1000.00");
  assert.equal(report.status, "REQUIRES_RECONCILIATION");
});
