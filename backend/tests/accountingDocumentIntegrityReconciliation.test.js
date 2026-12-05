import assert from "node:assert/strict";
import test from "node:test";
import { buildAccountingDocumentIntegrityReconciliation } from "../services/accountingDocumentIntegrityReconciliationService.js";

const createDocument = (overrides = {}) => ({
  id: "document-1",
  documentType: "BILL",
  documentNumber: "BILL-001",
  side: "PAYABLE",
  sourceType: "SUPPLIER_INVOICE",
  sourceId: "invoice-1",
  currency: "NPR",
  originalAmount: "100.00",
  allocatedAmount: "25.00",
  remainingAmount: "75.00",
  status: "PARTIALLY_PAID",
  allocations: [
    {
      id: "allocation-1",
      documentId: "document-1",
      cashTransactionId: "cash-1",
      journalEntryId: "journal-1",
      allocationType: "CASH",
      amount: "25.00",
      reversesAllocationId: null,
    },
  ],
  ...overrides,
});

test("AccountingDocument integrity reconciles document balances and source groups", () => {
  const result = buildAccountingDocumentIntegrityReconciliation({
    documents: [createDocument()],
    journalEntryIds: ["journal-1"],
  });

  assert.equal(result.documentIntegrityStatus, "CONSISTENT");
  assert.equal(result.sourceCoverageStatus, "PARTIAL");
  assert.equal(result.bySide.PAYABLE.netOpenBalance, "75.00");
  assert.equal(result.bySource[0].sourceType, "SUPPLIER_INVOICE");
  assert.equal(result.bySource[0].allocatedAmount, "25.00");
  assert.equal(result.issueCount, 0);
});

test("AccountingDocument integrity treats a linked reversal as a negative allocation", () => {
  const document = createDocument({
    allocatedAmount: "0.00",
    remainingAmount: "100.00",
    status: "OPEN",
    allocations: [
      {
        id: "allocation-1",
        documentId: "document-1",
        cashTransactionId: "cash-1",
        journalEntryId: "journal-1",
        allocationType: "CASH",
        amount: "25.00",
        reversesAllocationId: null,
      },
      {
        id: "allocation-2",
        documentId: "document-1",
        cashTransactionId: null,
        journalEntryId: "journal-2",
        allocationType: "REVERSAL",
        amount: "25.00",
        reversesAllocationId: "allocation-1",
      },
    ],
  });
  const result = buildAccountingDocumentIntegrityReconciliation({
    documents: [document],
    journalEntryIds: ["journal-1", "journal-2"],
  });

  assert.equal(result.documentIntegrityStatus, "CONSISTENT");
  assert.equal(result.bySide.PAYABLE.allocatedAmount, "0.00");
  assert.equal(result.issueCount, 0);
});

test("AccountingDocument credit notes reduce net open balances", () => {
  const creditNote = createDocument({
    documentType: "CREDIT_NOTE",
    documentNumber: "CREDIT-001",
    originalAmount: "40.00",
    allocatedAmount: "0.00",
    remainingAmount: "40.00",
    status: "OPEN",
    allocations: [],
  });
  const result = buildAccountingDocumentIntegrityReconciliation({
    documents: [creditNote],
    journalEntryIds: [],
  });

  assert.equal(result.bySide.PAYABLE.grossOpenBalance, "40.00");
  assert.equal(result.bySide.PAYABLE.netOpenBalance, "-40.00");
  assert.equal(result.issueCount, 0);
});

test("AccountingDocument integrity reports stale balances and missing allocation journals", () => {
  const document = createDocument({
    allocatedAmount: "20.00",
    remainingAmount: "75.00",
    allocations: [
      {
        id: "allocation-1",
        documentId: "document-1",
        cashTransactionId: null,
        journalEntryId: null,
        allocationType: "CASH",
        amount: "25.00",
        reversesAllocationId: null,
      },
    ],
  });
  const result = buildAccountingDocumentIntegrityReconciliation({
    documents: [document],
    journalEntryIds: [],
  });

  assert.equal(result.documentIntegrityStatus, "EXCEPTIONS");
  assert.equal(result.exceptionDocumentCount, 1);
  assert.ok(result.exceptions[0].issueCodes.includes("DOCUMENT_BALANCE_MISMATCH"));
  assert.ok(result.exceptions[0].issueCodes.includes("ALLOCATION_TOTAL_MISMATCH"));
  assert.ok(result.exceptions[0].issueCodes.includes("ALLOCATION_JOURNAL_MISSING"));
});
