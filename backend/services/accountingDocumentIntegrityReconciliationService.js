import {
  accountingDecimal,
  addDecimals,
} from "./accountingDecimal.js";

const OPEN_STATUSES = new Set(["OPEN", "PARTIALLY_PAID"]);
const VALID_STATUSES = new Set(["OPEN", "PARTIALLY_PAID", "PAID", "CANCELLED"]);
const REVERSAL_TYPE = "REVERSAL";
const EXCEPTION_SAMPLE_LIMIT = 50;

const signedDocumentAmount = (document, amount) =>
  document.documentType === "CREDIT_NOTE" ? amount.negated() : amount;

const normalizedAllocationAmount = (allocation) => {
  const amount = accountingDecimal(allocation.amount, "Allocation amount");
  return allocation.allocationType === REVERSAL_TYPE ? amount.abs().negated() : amount;
};

const emptyGroup = (side, sourceType) => ({
  side,
  sourceType,
  documentCount: 0,
  openDocumentCount: 0,
  exceptionDocumentCount: 0,
  originalAmount: accountingDecimal("0"),
  allocatedAmount: accountingDecimal("0"),
  grossOpenBalance: accountingDecimal("0"),
  netOpenBalance: accountingDecimal("0"),
});

const expectedStatusIssues = (document, allocated, remaining, issues) => {
  if (!VALID_STATUSES.has(document.status)) {
    issues.add("UNKNOWN_DOCUMENT_STATUS");
    return;
  }
  if (document.status === "CANCELLED") {
    if (!allocated.isZero() || !remaining.isZero()) issues.add("CANCELLED_DOCUMENT_HAS_BALANCE");
    return;
  }
  if (!addDecimals(allocated, remaining).equals(accountingDecimal(document.originalAmount))) {
    issues.add("DOCUMENT_BALANCE_MISMATCH");
  }
  if (
    (document.status === "OPEN" && (!allocated.isZero() || !remaining.equals(document.originalAmount))) ||
    (document.status === "PARTIALLY_PAID" && (allocated.isZero() || remaining.isZero())) ||
    (document.status === "PAID" && (!remaining.isZero() || !allocated.equals(document.originalAmount)))
  ) {
    issues.add("DOCUMENT_STATUS_BALANCE_MISMATCH");
  }
};

export const buildAccountingDocumentIntegrityReconciliation = ({
  documents = [],
  journalEntryIds,
} = {}) => {
  const journalIdsProvided = Array.isArray(journalEntryIds);
  const existingJournalIds = new Set((journalEntryIds || []).map(String));
  const allocationsById = new Map();
  for (const document of documents) {
    for (const allocation of document.allocations || []) {
      allocationsById.set(allocation.id, allocation);
    }
  }

  const groups = new Map();
  const sideTotals = new Map([
    ["RECEIVABLE", emptyGroup("RECEIVABLE", null)],
    ["PAYABLE", emptyGroup("PAYABLE", null)],
  ]);
  const exceptions = [];
  let issueCount = 0;
  let allocationCount = 0;
  let allocationJournalCount = 0;
  let missingJournalCount = 0;

  for (const document of documents) {
    const issues = new Set();
    const original = accountingDecimal(document.originalAmount, "Document original amount");
    const allocated = accountingDecimal(document.allocatedAmount, "Document allocated amount");
    const remaining = accountingDecimal(document.remainingAmount, "Document remaining amount");
    if (!original.greaterThan(0)) issues.add("NON_POSITIVE_ORIGINAL_AMOUNT");
    if (allocated.isNegative() || remaining.isNegative()) issues.add("NEGATIVE_DOCUMENT_BALANCE");
    if (!["RECEIVABLE", "PAYABLE"].includes(document.side)) issues.add("INVALID_DOCUMENT_SIDE");
    if (!VALID_STATUSES.has(document.status)) issues.add("UNKNOWN_DOCUMENT_STATUS");
    if (String(document.currency || "").toUpperCase() !== "NPR") {
      issues.add("NON_NPR_DOCUMENT_REQUIRES_FX_RECONCILIATION");
    }
    expectedStatusIssues(document, allocated, remaining, issues);

    let netAllocations = accountingDecimal("0");
    for (const allocation of document.allocations || []) {
      allocationCount += 1;
      const amount = accountingDecimal(allocation.amount, "Allocation amount");
      netAllocations = addDecimals(netAllocations, normalizedAllocationAmount(allocation));
      if (allocation.journalEntryId) {
        allocationJournalCount += 1;
        if (journalIdsProvided && !existingJournalIds.has(String(allocation.journalEntryId))) {
          issues.add("ALLOCATION_JOURNAL_NOT_FOUND");
          missingJournalCount += 1;
        }
      } else {
        issues.add("ALLOCATION_JOURNAL_MISSING");
        missingJournalCount += 1;
      }
      if (allocation.allocationType === "CASH" && !allocation.cashTransactionId) {
        issues.add("CASH_ALLOCATION_TRANSACTION_MISSING");
      }
      if (!["CASH", "OFFSET", REVERSAL_TYPE].includes(allocation.allocationType)) {
        issues.add("UNKNOWN_ALLOCATION_TYPE");
      }
      if (allocation.reversesAllocationId) {
        const originalAllocation = allocationsById.get(allocation.reversesAllocationId);
        if (
          !originalAllocation ||
          originalAllocation.documentId !== document.id ||
          allocation.allocationType !== REVERSAL_TYPE ||
          !amount.abs().equals(accountingDecimal(originalAllocation.amount).abs())
        ) {
          issues.add("ALLOCATION_REVERSAL_LINK_MISMATCH");
        }
      }
    }
    if (!netAllocations.equals(allocated)) issues.add("ALLOCATION_TOTAL_MISMATCH");

    const sourceType = String(document.sourceType || "UNKNOWN");
    const groupKey = `${document.side}:${sourceType}`;
    const group = groups.get(groupKey) || emptyGroup(document.side, sourceType);
    const sideTotal = sideTotals.get(document.side);
    for (const target of [group, sideTotal].filter(Boolean)) {
      target.documentCount += 1;
      target.originalAmount = addDecimals(target.originalAmount, signedDocumentAmount(document, original));
      target.allocatedAmount = addDecimals(target.allocatedAmount, signedDocumentAmount(document, allocated));
      if (OPEN_STATUSES.has(document.status)) {
        target.openDocumentCount += 1;
        target.grossOpenBalance = addDecimals(target.grossOpenBalance, remaining);
        target.netOpenBalance = addDecimals(target.netOpenBalance, signedDocumentAmount(document, remaining));
      }
    }
    if (issues.size) {
      issueCount += issues.size;
      group.exceptionDocumentCount += 1;
      if (sideTotal) sideTotal.exceptionDocumentCount += 1;
      if (exceptions.length < EXCEPTION_SAMPLE_LIMIT) {
        exceptions.push({
          documentId: document.id,
          documentNumber: document.documentNumber,
          side: document.side,
          sourceType,
          sourceId: document.sourceId,
          status: document.status,
          issueCodes: [...issues].sort(),
          originalAmount: original.toFixed(2),
          allocatedAmount: allocated.toFixed(2),
          remainingAmount: remaining.toFixed(2),
        });
      }
    }
    groups.set(groupKey, group);
  }

  const serializeTotals = (totals) => ({
    ...totals,
    originalAmount: totals.originalAmount.toFixed(2),
    allocatedAmount: totals.allocatedAmount.toFixed(2),
    grossOpenBalance: totals.grossOpenBalance.toFixed(2),
    netOpenBalance: totals.netOpenBalance.toFixed(2),
  });
  const bySource = [...groups.values()]
    .sort((left, right) => left.side.localeCompare(right.side) || left.sourceType.localeCompare(right.sourceType))
    .map(serializeTotals);
  const bySide = Object.fromEntries([...sideTotals].map(([side, totals]) => [side, serializeTotals(totals)]));

  return {
    documentIntegrityStatus: issueCount === 0 ? "CONSISTENT" : "EXCEPTIONS",
    sourceCoverageStatus: "PARTIAL",
    documentCount: documents.length,
    exceptionDocumentCount: bySource.reduce((total, group) => total + group.exceptionDocumentCount, 0),
    issueCount,
    allocationCount,
    allocationJournalCount,
    missingJournalCount,
    bySide,
    bySource,
    exceptions,
    limitations: [
      "This checks document balances, allocation totals, and allocation journal links; it does not prove that every operational source event created a document.",
      "Documents are grouped by their stored side and source type, not mapped into a complete general-ledger control balance.",
      "Legacy AccountPayable and AccountReceivable records remain a separate, partially covered population.",
    ],
  };
};
