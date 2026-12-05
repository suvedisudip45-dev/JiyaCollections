import assert from "node:assert/strict";
import test from "node:test";
import accountingRouter from "../routes/accountingRoute.js";
import {
  buildCustomerReceivableCoverage,
  getCustomerReceivableCoverage,
} from "../services/customerReceivableCoverageService.js";
import { getCustomerReceivableCoverage as getCustomerReceivableCoverageController } from "../controllers/accountingController.js";

const party = {
  id: "party-1",
  sourceEntityId: "customer-1",
  displayName: "Customer One",
  partyType: "CUSTOMER",
  status: "ACTIVE",
};

const invoice = ({
  id,
  sourceId,
  customerParty = party,
  originalAmount = "100.00",
  allocatedAmount = "0.00",
  remainingAmount = originalAmount,
  status = "OPEN",
  allocations = [],
}) => ({
  id,
  documentType: "INVOICE",
  documentNumber: `INV-${id}`,
  partyId: customerParty.id,
  party: customerParty,
  side: "RECEIVABLE",
  sourceType: "DIRECT_ORDER_RECEIVABLE",
  sourceId,
  currency: "NPR",
  originalAmount,
  allocatedAmount,
  remainingAmount,
  status,
  issueDate: new Date("2026-01-01T12:00:00.000Z"),
  allocations,
});

const saleJournal = ({
  id,
  sourceId,
  customerParty = party,
  customerId = customerParty.sourceEntityId,
  debit = "100.00",
  credit = "0.00",
  status = "POSTED",
}) => ({
  id,
  sourceId,
  status,
  lines: [{
    debit,
    credit,
    accountingPartyId: customerParty.id,
    customerId,
    accountingParty: customerParty,
  }],
});

test("customer coverage matches posted delivery receivables to stable customer invoices and keeps legacy AR separate", () => {
  const result = buildCustomerReceivableCoverage({
    customerParties: [party],
    customerDocuments: [invoice({ id: "invoice-1", sourceId: "order-1" })],
    customerGlGroups: [
      { accountingPartyId: "party-1", _sum: { debit: "100.00", credit: "0.00" } },
      { accountingPartyId: null, _sum: { debit: "20.00", credit: "0.00" } },
    ],
    deliverySaleJournals: [saleJournal({ id: "journal-1", sourceId: "order-1" })],
    legacyReceivableAggregate: {
      _count: { _all: 1 },
      _sum: { totalAmount: "9.00", receivedAmount: "5.00", remainingBalance: "4.00" },
    },
    legacyReceivableSamples: [{
      id: "legacy-1",
      referenceType: "MANUAL",
      referenceId: "free-form-not-a-customer-id",
      totalAmount: "9.00",
      receivedAmount: "5.00",
      remainingBalance: "4.00",
      status: "PARTIALLY_RECEIVED",
    }],
    receivableControlAccount: { id: "ar-1130", currentBalance: "120.00" },
  });

  assert.equal(result.isFullyReconciled, false);
  assert.equal(result.summary.matchedDeliverySaleInvoiceCount, 1);
  assert.equal(result.summary.deliverySaleSourceExceptionCount, 0);
  assert.equal(result.summary.customerDocumentOpenBalance, "100.00");
  assert.equal(result.summary.customerPartyGlBalance, "100.00");
  assert.equal(result.summary.customerPartyGlVariance, "0.00");
  assert.equal(result.summary.nonCustomerOrUnattributedGlBalance, "20.00");
  assert.equal(result.summary.controlToPostedJournalVariance, "0.00");
  assert.equal(result.summary.legacyCustomerReceivableOpen, "4.00");
  assert.equal(result.legacyReceivables.matchingStatus, "NOT_LINKED_TO_CUSTOMER_PARTIES");
  assert.equal(result.legacyReceivables.examples[0].referenceId, null);
});

test("customer coverage identifies missing, duplicate, mismatched and reversed delivery sources", () => {
  const otherParty = { ...party, id: "party-2", sourceEntityId: "customer-2", displayName: "Customer Two" };
  const result = buildCustomerReceivableCoverage({
    customerParties: [party, otherParty],
    customerDocuments: [
      invoice({ id: "order-1-invoice-a", sourceId: "order-1", originalAmount: "100.00" }),
      invoice({ id: "order-1-invoice-b", sourceId: "order-1", originalAmount: "100.00" }),
      invoice({ id: "order-3-invoice", sourceId: "order-3" }),
      invoice({ id: "order-4-invoice", sourceId: "order-4", customerParty: otherParty }),
      invoice({ id: "order-5-invoice", sourceId: "order-5", status: "OPEN" }),
      invoice({ id: "order-6-invoice", sourceId: "order-6" }),
    ],
    deliverySaleJournals: [
      saleJournal({ id: "journal-1a", sourceId: "order-1" }),
      saleJournal({ id: "journal-1b", sourceId: "order-1" }),
      saleJournal({ id: "journal-2", sourceId: "order-2" }),
      saleJournal({ id: "journal-4", sourceId: "order-4" }),
      saleJournal({ id: "journal-5", sourceId: "order-5", status: "REVERSED" }),
      saleJournal({ id: "journal-6a", sourceId: "order-6" }),
      saleJournal({ id: "journal-6b", sourceId: "order-6" }),
    ],
  });
  const codes = new Set(result.sourceDocumentExceptions.map((exception) => exception.code));

  assert.ok(codes.has("DUPLICATE_DELIVERY_SOURCE_INVOICES"));
  assert.ok(codes.has("DUPLICATE_DELIVERY_SOURCE_JOURNALS"));
  assert.ok(codes.has("DELIVERY_SOURCE_INVOICE_MISSING"));
  assert.ok(codes.has("DELIVERY_SOURCE_JOURNAL_MISSING"));
  assert.ok(codes.has("DELIVERY_SOURCE_PARTY_MISMATCH"));
  assert.ok(codes.has("REVERSED_DELIVERY_WITH_ACTIVE_INVOICE"));
});

test("customer coverage compares credit-note net balances with party-tagged 1130 activity", () => {
  const creditNote = {
    ...invoice({ id: "credit-1", sourceId: "return-1", originalAmount: "10.00", remainingAmount: "10.00" }),
    documentType: "CREDIT_NOTE",
    sourceType: "CUSTOMER_RETURN",
  };
  const result = buildCustomerReceivableCoverage({
    customerParties: [party],
    customerDocuments: [
      invoice({
        id: "invoice-1",
        sourceId: "order-1",
        originalAmount: "100.00",
        allocatedAmount: "0.00",
        remainingAmount: "100.00",
        allocations: [{
          id: "allocation-1",
          allocationType: "CASH",
          amount: "5.00",
        }],
      }),
      invoice({
        id: "invoice-2",
        sourceId: "order-2",
        originalAmount: "20.00",
        allocatedAmount: "0.00",
        remainingAmount: "20.00",
        allocations: [{
          id: "reversal-1",
          allocationType: "REVERSAL",
          amount: "5.00",
          reversesAllocationId: "missing-original",
        }],
      }),
      creditNote,
    ],
    customerGlGroups: [{
      accountingPartyId: party.id,
      _sum: { debit: "80.00", credit: "0.00" },
    }],
  });
  const variance = result.partyBalanceExceptions.find(
    (exception) => exception.code === "CUSTOMER_PARTY_GL_DOCUMENT_VARIANCE",
  );

  assert.equal(result.summary.customerDocumentOpenBalance, "110.00");
  assert.equal(result.summary.customerPartyGlBalance, "80.00");
  assert.equal(variance.variance, "-30.00");
  assert.ok(result.documentIntegrityExceptions.some(
    (exception) => exception.code === "CUSTOMER_DOCUMENT_ALLOCATION_MISMATCH",
  ));
  assert.ok(result.documentIntegrityExceptions.some(
    (exception) => exception.code === "CUSTOMER_ALLOCATION_REVERSAL_MISMATCH",
  ));
});

test("customer coverage distinguishes zero balances from a missing control account", () => {
  const result = buildCustomerReceivableCoverage({
    customerParties: [party],
    receivableControlAccount: null,
  });

  assert.equal(result.summary.receivableControlAccountBalance, null);
  assert.equal(result.summary.controlToPostedJournalVariance, null);
  assert.equal(result.coverageStatus, "PARTIAL");
  assert.equal(result.isFullyReconciled, false);
});

test("customer coverage queries the NPR customer receivable population and keeps legacy rows unlinked", async () => {
  const queries = {};
  const empty = [];
  const result = await getCustomerReceivableCoverage({
    client: {
      accountingParty: { findMany: async (query) => { queries.parties = query; return [party]; } },
      accountingDocument: { findMany: async (query) => { queries.documents = query; return empty; } },
      journalLine: { groupBy: async (query) => { queries.lines = query; return empty; } },
      journalEntry: { findMany: async (query) => { queries.journals = query; return empty; } },
      accountReceivable: {
        aggregate: async (query) => { queries.legacyAggregate = query; return { _count: { _all: 0 }, _sum: {} }; },
        findMany: async (query) => { queries.legacySamples = query; return empty; },
      },
      account: { findUnique: async (query) => { queries.account = query; return null; } },
    },
  });

  assert.equal(result.isFullyReconciled, false);
  assert.equal(queries.parties.where.partyType, "CUSTOMER");
  assert.equal(queries.documents.where.side, "RECEIVABLE");
  assert.equal(queries.documents.where.currency, "NPR");
  assert.equal(queries.lines.where.account.is.accountCode, "1130");
  assert.equal(queries.journals.where.sourceType, "DELIVERY_SALE");
  assert.equal(queries.legacyAggregate.where.category, "CUSTOMER_RECEIVABLE");
  assert.deepEqual(queries.legacyAggregate.where.OR, [
    { referenceType: { not: "MANUFACTURER_DIRECT" } },
    { referenceType: null },
  ]);
  assert.equal(queries.legacySamples.take, 50);
  assert.equal(queries.account.where.accountCode, "1130");
});

test("accounting subledger route mounts the customer receivable coverage report behind read permission", () => {
  const route = accountingRouter.stack.find(
    (layer) => layer.route?.path === "/customer-receivable-coverage",
  );

  assert.ok(route);
  assert.equal(route.route.methods.get, true);
  assert.equal(route.route.stack.length, 3);
  assert.equal(route.route.stack.at(-1).handle, getCustomerReceivableCoverageController);
});
