import { prisma } from "../config/db.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  subtractDecimals,
} from "./accountingDecimal.js";

const zero = () => accountingDecimal("0");

const asDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatAmount = (value) => value.toFixed(2);

const createStatementError = (message, statusCode, code) =>
  Object.assign(new Error(message), { statusCode, code });

export const buildCustomerFinancialStatement = ({
  customer,
  party = null,
  documents = [],
} = {}) => {
  const sourceExceptions = [];
  const events = [];
  const allocationGroups = new Map();
  let invoiceDebitNoteTotal = zero();
  let creditNoteTotal = zero();
  let documentOpenBalance = zero();

  for (const document of documents) {
    const documentType = String(document.documentType || "").toUpperCase();
    const polarity = documentType === "CREDIT_NOTE" ? -1 : 1;
    const allocationsById = new Map(
      (document.allocations || []).map((allocation) => [allocation.id, allocation]),
    );
    if (!["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"].includes(documentType)) {
      sourceExceptions.push({
        code: "UNSUPPORTED_CUSTOMER_DOCUMENT",
        documentId: document.id,
        message: `Document ${document.documentNumber || document.id} has an unsupported type.`,
      });
      continue;
    }

    const originalAmount = accountingDecimal(document.originalAmount, "Customer document original amount");
    const allocatedAmount = accountingDecimal(document.allocatedAmount, "Customer document allocated amount");
    const remainingAmount = accountingDecimal(document.remainingAmount, "Customer document remaining amount");
    const issueDate = asDate(document.issueDate);
    if (compareDecimals(originalAmount, "0") <= 0) {
      sourceExceptions.push({
        code: "CUSTOMER_DOCUMENT_AMOUNT_INVALID",
        documentId: document.id,
        message: `Document ${document.documentNumber || document.id} has a non-positive original amount.`,
      });
    }
    if (!issueDate) {
      sourceExceptions.push({
        code: "CUSTOMER_DOCUMENT_DATE_MISSING",
        documentId: document.id,
        message: `Document ${document.documentNumber || document.id} has no valid issue date.`,
      });
    }

    if (documentType === "CREDIT_NOTE") {
      creditNoteTotal = addDecimals(creditNoteTotal, originalAmount);
      documentOpenBalance = subtractDecimals(
        documentOpenBalance,
        remainingAmount,
      );
    } else {
      invoiceDebitNoteTotal = addDecimals(invoiceDebitNoteTotal, originalAmount);
      documentOpenBalance = addDecimals(documentOpenBalance, remainingAmount);
    }

    let netAllocations = zero();
    events.push({
      id: `document:${document.id}`,
      eventType: documentType,
      reference: document.documentNumber,
      sourceType: document.sourceType,
      sourceId: document.sourceId,
      date: issueDate?.toISOString() || null,
      _timestamp: issueDate?.getTime() ?? Number.MAX_SAFE_INTEGER,
      _priority: 0,
      debit: polarity > 0 ? originalAmount : zero(),
      credit: polarity < 0 ? originalAmount : zero(),
    });

    for (const allocation of document.allocations || []) {
      const allocationType = String(allocation.allocationType || "").toUpperCase();
      const amount = accountingDecimal(allocation.amount, "Customer document allocation amount");
      const reversesAllocation = allocationType === "REVERSAL";
      if (compareDecimals(amount, "0") <= 0) {
        sourceExceptions.push({
          code: "CUSTOMER_ALLOCATION_AMOUNT_INVALID",
          documentId: document.id,
          allocationId: allocation.id,
          message: `Allocation ${allocation.id} has a non-positive amount.`,
        });
      }
      if (!["CASH", "OFFSET", "REVERSAL"].includes(allocationType)) {
        sourceExceptions.push({
          code: "UNCLASSIFIED_CUSTOMER_ALLOCATION",
          documentId: document.id,
          allocationId: allocation.id,
          message: `Allocation ${allocation.id} has no supported allocation type.`,
        });
        continue;
      }
      if (reversesAllocation) {
        const originalAllocation = allocationsById.get(allocation.reversesAllocationId);
        if (
          !originalAllocation ||
          String(originalAllocation.allocationType || "").toUpperCase() === "REVERSAL" ||
          compareDecimals(originalAllocation.amount, amount) !== 0
        ) {
          sourceExceptions.push({
            code: "CUSTOMER_ALLOCATION_REVERSAL_MISMATCH",
            documentId: document.id,
            allocationId: allocation.id,
            message: `Reversal allocation ${allocation.id} does not match an original allocation.`,
          });
        }
      }

      netAllocations = reversesAllocation
        ? subtractDecimals(netAllocations, amount)
        : addDecimals(netAllocations, amount);

      const allocationEffect = polarity * (reversesAllocation ? 1 : -1);
      const groupKey = allocation.cashTransactionId
        ? `${allocationType}:${allocation.cashTransactionId}`
        : allocationType === "OFFSET" && allocation.journalEntryId
          ? `${allocationType}:${allocation.journalEntryId}`
          : `${allocationType}:${allocation.id}`;
      let group = allocationGroups.get(groupKey);
      if (!group) {
        const cashTransaction = allocation.cashTransaction || null;
        const eventDate = asDate(cashTransaction?.date || allocation.allocatedAt);
        group = {
          id: `allocation:${groupKey}`,
          eventType: allocationType === "CASH"
            ? "CUSTOMER_RECEIPT"
            : allocationType === "REVERSAL"
              ? "RECEIPT_OR_ALLOCATION_REVERSAL"
              : "CREDIT_OR_OFFSET_APPLICATION",
          reference: cashTransaction?.externalPaymentReference ||
            cashTransaction?.id ||
            allocation.journalEntryId ||
            allocation.idempotencyKey ||
            allocation.id,
          date: eventDate?.toISOString() || null,
          _timestamp: eventDate?.getTime() ?? Number.MAX_SAFE_INTEGER,
          _priority: 1,
          debit: zero(),
          credit: zero(),
          allocationAmount: zero(),
          documentNumbers: new Set(),
          allocationType,
          cashTransaction,
          allocationIds: [],
        };
        allocationGroups.set(groupKey, group);
      }

      group.allocationAmount = addDecimals(group.allocationAmount, amount);
      group.documentNumbers.add(document.documentNumber);
      group.allocationIds.push(allocation.id);
      if (allocationEffect > 0) {
        group.debit = addDecimals(group.debit, amount);
      } else {
        group.credit = addDecimals(group.credit, amount);
      }
    }

    const expectedRemaining = subtractDecimals(originalAmount, allocatedAmount);
    if (
      compareDecimals(allocatedAmount, netAllocations) !== 0 ||
      compareDecimals(remainingAmount, expectedRemaining) !== 0 ||
      compareDecimals(allocatedAmount, "0") < 0 ||
      compareDecimals(remainingAmount, "0") < 0
    ) {
      sourceExceptions.push({
        code: "CUSTOMER_DOCUMENT_ALLOCATION_MISMATCH",
        documentId: document.id,
        message: `Document ${document.documentNumber || document.id} does not reconcile to its allocation history.`,
      });
    }
  }

  for (const group of allocationGroups.values()) {
    const cashTransaction = group.cashTransaction;
    if (["CASH", "REVERSAL"].includes(group.allocationType)) {
      const expectedType = group.allocationType === "REVERSAL" ? "OUTFLOW" : "INFLOW";
      if (!cashTransaction) {
        sourceExceptions.push({
          code: "CUSTOMER_ALLOCATION_CASH_LINK_MISSING",
          allocationIds: group.allocationIds,
          message: "A customer receipt allocation has no linked cash transaction.",
        });
      } else {
        if (cashTransaction.type !== expectedType) {
          sourceExceptions.push({
            code: "CUSTOMER_ALLOCATION_CASH_DIRECTION_MISMATCH",
            cashTransactionId: cashTransaction.id,
            message: `Cash transaction ${cashTransaction.id} has a direction inconsistent with its allocation.`,
          });
        }
        const expectedCategory = group.allocationType === "REVERSAL" ? "REFUND" : "RECEIVABLE_COLLECTION";
        if (cashTransaction.category !== expectedCategory) {
          sourceExceptions.push({
            code: "CUSTOMER_ALLOCATION_CASH_CATEGORY_MISMATCH",
            cashTransactionId: cashTransaction.id,
            message: `Cash transaction ${cashTransaction.id} has a category inconsistent with its allocation.`,
          });
        }
        if (!cashTransaction.settlementAmount) {
          sourceExceptions.push({
            code: "CUSTOMER_ALLOCATION_SETTLEMENT_AMOUNT_MISSING",
            cashTransactionId: cashTransaction.id,
            message: `Cash transaction ${cashTransaction.id} has no recorded settlement amount.`,
          });
        } else if (compareDecimals(cashTransaction.settlementAmount, group.allocationAmount) !== 0) {
          sourceExceptions.push({
            code: "CUSTOMER_ALLOCATION_SETTLEMENT_MISMATCH",
            cashTransactionId: cashTransaction.id,
            message: `Cash transaction ${cashTransaction.id} does not match its invoice allocation total.`,
          });
        }
      }
    }

    events.push({
      ...group,
      documentNumbers: [...group.documentNumbers].sort(),
      allocationAmount: formatAmount(group.allocationAmount),
      cashReceivedAmount: cashTransaction?.amount == null
        ? null
        : formatAmount(accountingDecimal(cashTransaction.amount, "Customer receipt cash amount")),
      settlementAmount: cashTransaction?.settlementAmount == null
        ? null
        : formatAmount(accountingDecimal(cashTransaction.settlementAmount, "Customer receipt settlement amount")),
      tenderMethod: cashTransaction?.tenderMethod || null,
      treasuryAccountName: cashTransaction?.toAccount?.accountName || null,
      evidenceReference: cashTransaction?.externalPaymentReference || null,
      referenceStatus: cashTransaction?.externalPaymentReference ? "USER_SUPPLIED_UNVERIFIED" : null,
      debit: group.debit,
      credit: group.credit,
    });
  }

  events.sort((left, right) =>
    left._timestamp - right._timestamp ||
    left._priority - right._priority ||
    String(left.id).localeCompare(String(right.id))
  );

  let runningBalance = zero();
  let debitTotal = zero();
  let creditTotal = zero();
  const transactions = events.map((event) => {
    debitTotal = addDecimals(debitTotal, event.debit);
    creditTotal = addDecimals(creditTotal, event.credit);
    runningBalance = addDecimals(
      runningBalance,
      subtractDecimals(event.debit, event.credit),
    );
    const {
      _timestamp,
      _priority,
      allocationAmount,
      allocationType,
      allocationIds,
      cashTransaction,
      documentNumbers,
      ...transaction
    } = event;
    return {
      ...transaction,
      allocationAmount: allocationAmount ?? null,
      allocationType: allocationType ?? null,
      allocationIds: allocationIds ?? [],
      documentNumbers: documentNumbers ?? [],
      debit: formatAmount(event.debit),
      credit: formatAmount(event.credit),
      runningBalance: formatAmount(runningBalance),
    };
  });

  const variance = subtractDecimals(runningBalance, documentOpenBalance);
  if (compareDecimals(variance, "0") !== 0) {
    sourceExceptions.push({
      code: "CUSTOMER_STATEMENT_CLOSING_BALANCE_MISMATCH",
      message: "The running statement balance does not match the linked documents' remaining balances.",
    });
  }

  return {
    success: true,
    customer: {
      id: customer.id,
      name: [customer.firstName, customer.lastName].filter(Boolean).join(" ") ||
        customer.name ||
        party?.displayName ||
        "Customer",
    },
    party: party
      ? { id: party.id, displayName: party.displayName, currency: party.currency }
      : null,
    sourceCoverage: "LINKED_CUSTOMER_RECEIVABLE_DOCUMENTS_ONLY",
    integrityStatus: sourceExceptions.length
      ? "SOURCE_EXCEPTIONS"
      : !party
        ? "NO_LINKED_ACCOUNTING_PARTY"
        : documents.length === 0
          ? "NO_LINKED_RECEIVABLE_DOCUMENTS"
          : "INTERNAL_BALANCES_MATCH",
    isFullyReconciled: false,
    warnings: [
      "This statement includes only NPR receivable documents linked to this customer's accounting party. Legacy AccountReceivable rows without a stable customer link, orders without posted invoices, and customer refund payables are excluded.",
      "Receipt references are application records and have not been independently matched to bank or provider statements.",
    ],
    sourceExceptions,
    summary: {
      documentCount: documents.length,
      transactionCount: transactions.length,
      invoiceDebitNoteTotal: formatAmount(invoiceDebitNoteTotal),
      creditNoteTotal: formatAmount(creditNoteTotal),
      debitTotal: formatAmount(debitTotal),
      creditTotal: formatAmount(creditTotal),
      runningClosingBalance: formatAmount(runningBalance),
      documentOpenBalance: formatAmount(documentOpenBalance),
      variance: formatAmount(variance),
    },
    transactions,
  };
};

export const getCustomerFinancialStatement = async ({
  customerId,
  client = prisma,
} = {}) => {
  const normalizedCustomerId = String(customerId || "").trim();
  if (!normalizedCustomerId) {
    throw createStatementError("A customer ID is required.", 400, "CUSTOMER_ID_REQUIRED");
  }
  const customer = await client.user.findUnique({
    where: { id: normalizedCustomerId },
    select: { id: true, firstName: true, lastName: true, name: true },
  });
  if (!customer) {
    throw createStatementError("Customer not found.", 404, "CUSTOMER_NOT_FOUND");
  }

  const party = await client.accountingParty.findUnique({
    where: {
      partyType_sourceEntityId: {
        partyType: "CUSTOMER",
        sourceEntityId: normalizedCustomerId,
      },
    },
    select: { id: true, displayName: true, currency: true, status: true },
  });
  if (!party) {
    return buildCustomerFinancialStatement({ customer });
  }

  const documents = await client.accountingDocument.findMany({
    where: {
      partyId: party.id,
      side: "RECEIVABLE",
      currency: "NPR",
      documentType: { in: ["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"] },
      status: { in: ["OPEN", "PARTIALLY_PAID", "PAID"] },
    },
    orderBy: [{ issueDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    include: {
      allocations: {
        orderBy: [{ allocatedAt: "asc" }, { id: "asc" }],
        include: {
          cashTransaction: {
            select: {
              id: true,
              type: true,
              category: true,
              amount: true,
              settlementAmount: true,
              date: true,
              toAccountId: true,
              tenderMethod: true,
              externalPaymentReference: true,
              toAccount: { select: { accountName: true } },
            },
          },
        },
      },
    },
  });

  return buildCustomerFinancialStatement({ customer, party, documents });
};
