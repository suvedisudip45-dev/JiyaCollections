import assert from "node:assert/strict";
import test from "node:test";
import customerRouter from "../routes/customerRoute.js";
import { getCustomerFinancialStatement as getCustomerFinancialStatementController } from "../controllers/customerController.js";
import {
  buildCustomerFinancialStatement,
  getCustomerFinancialStatement,
} from "../services/customerFinancialStatementService.js";

const customer = { id: "customer-1", firstName: "Casey", lastName: "Customer", name: null };
const date = (day) => new Date(`2026-01-${String(day).padStart(2, "0")}T12:00:00.000Z`);

const document = ({
  id,
  documentType = "INVOICE",
  originalAmount,
  allocatedAmount = "0.00",
  remainingAmount = originalAmount,
  allocations = [],
  issueDay = 1,
}) => ({
  id,
  documentType,
  documentNumber: id.toUpperCase(),
  sourceType: "TEST",
  sourceId: id,
  originalAmount,
  allocatedAmount,
  remainingAmount,
  issueDate: date(issueDay),
  allocations,
});

test("customer statement groups multi-invoice receipt allocations without losing cash-vs-settlement difference", () => {
  const cashTransaction = {
    id: "cash-1",
    type: "INFLOW",
    category: "RECEIVABLE_COLLECTION",
    amount: "29.00",
    settlementAmount: "30.00",
    date: date(2),
    tenderMethod: "CASH",
    externalPaymentReference: "cash receipt",
    toAccount: { accountName: "Main Treasury" },
  };
  const result = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [
      document({
        id: "invoice-1",
        originalAmount: "10.00",
        allocatedAmount: "10.00",
        remainingAmount: "0.00",
        allocations: [{
          id: "allocation-1",
          allocationType: "CASH",
          amount: "10.00",
          cashTransactionId: "cash-1",
          allocatedAt: date(2),
          cashTransaction,
        }],
      }),
      document({
        id: "invoice-2",
        originalAmount: "25.00",
        allocatedAmount: "20.00",
        remainingAmount: "5.00",
        allocations: [{
          id: "allocation-2",
          allocationType: "CASH",
          amount: "20.00",
          cashTransactionId: "cash-1",
          allocatedAt: date(2),
          cashTransaction,
        }],
      }),
    ],
  });

  assert.equal(result.integrityStatus, "INTERNAL_BALANCES_MATCH");
  assert.equal(result.isFullyReconciled, false);
  assert.equal(result.summary.runningClosingBalance, "5.00");
  assert.equal(result.summary.documentOpenBalance, "5.00");
  assert.equal(result.transactions.length, 3);
  const receipt = result.transactions.find((transaction) => transaction.eventType === "CUSTOMER_RECEIPT");
  assert.equal(receipt.allocationAmount, "30.00");
  assert.equal(receipt.cashReceivedAmount, "29.00");
  assert.equal(receipt.settlementAmount, "30.00");
  assert.equal(receipt.documentNumbers.length, 2);
});

test("customer statement applies debit and credit note polarity to the running balance", () => {
  const result = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [
      document({ id: "invoice-1", originalAmount: "100.00", remainingAmount: "100.00", issueDay: 1 }),
      document({ id: "debit-1", documentType: "DEBIT_NOTE", originalAmount: "10.00", remainingAmount: "10.00", issueDay: 2 }),
      document({ id: "credit-1", documentType: "CREDIT_NOTE", originalAmount: "15.00", remainingAmount: "15.00", issueDay: 3 }),
    ],
  });

  assert.equal(result.summary.runningClosingBalance, "95.00");
  assert.equal(result.summary.documentOpenBalance, "95.00");
  assert.equal(result.summary.invoiceDebitNoteTotal, "110.00");
  assert.equal(result.summary.creditNoteTotal, "15.00");
  assert.equal(result.integrityStatus, "INTERNAL_BALANCES_MATCH");
});

test("customer statement validates linked receipt reversals and their cash direction", () => {
  const originalCash = {
    id: "cash-original",
    type: "INFLOW",
    category: "RECEIVABLE_COLLECTION",
    amount: "40.00",
    settlementAmount: "40.00",
    date: date(2),
  };
  const reversalCash = {
    id: "cash-reversal",
    type: "OUTFLOW",
    category: "REFUND",
    amount: "40.00",
    settlementAmount: "40.00",
    date: date(3),
  };
  const result = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [
      document({
        id: "invoice-1",
        originalAmount: "100.00",
        allocatedAmount: "0.00",
        remainingAmount: "100.00",
        allocations: [
          {
            id: "allocation-original",
            allocationType: "CASH",
            amount: "40.00",
            cashTransactionId: "cash-original",
            allocatedAt: date(2),
            cashTransaction: originalCash,
          },
          {
            id: "allocation-reversal",
            allocationType: "REVERSAL",
            amount: "40.00",
            reversesAllocationId: "allocation-original",
            cashTransactionId: "cash-reversal",
            allocatedAt: date(3),
            cashTransaction: reversalCash,
          },
        ],
      }),
    ],
  });

  assert.equal(result.summary.runningClosingBalance, "100.00");
  assert.equal(result.summary.documentOpenBalance, "100.00");
  assert.equal(result.integrityStatus, "INTERNAL_BALANCES_MATCH");
  assert.ok(result.transactions.some((transaction) => transaction.eventType === "RECEIPT_OR_ALLOCATION_REVERSAL"));
});

test("customer statement flags receipt cash direction, category, and settlement mismatches", () => {
  const result = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [
      document({
        id: "invoice-1",
        originalAmount: "25.00",
        allocatedAmount: "10.00",
        remainingAmount: "15.00",
        allocations: [{
          id: "allocation-1",
          allocationType: "CASH",
          amount: "10.00",
          cashTransactionId: "cash-1",
          allocatedAt: date(2),
          cashTransaction: {
            id: "cash-1",
            type: "OUTFLOW",
            category: "OTHER",
            amount: "10.00",
            settlementAmount: "9.00",
            date: date(2),
          },
        }],
      }),
    ],
  });

  assert.equal(result.summary.variance, "0.00");
  assert.equal(result.integrityStatus, "SOURCE_EXCEPTIONS");
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "CUSTOMER_ALLOCATION_CASH_DIRECTION_MISMATCH"));
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "CUSTOMER_ALLOCATION_CASH_CATEGORY_MISMATCH"));
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "CUSTOMER_ALLOCATION_SETTLEMENT_MISMATCH"));
});

test("customer statement flags unlinked and unsupported allocations instead of claiming a matched balance", () => {
  const missingReversal = {
    id: "allocation-reversal",
    allocationType: "REVERSAL",
    amount: "5.00",
    allocatedAt: date(2),
    cashTransaction: {
      id: "cash-reversal",
      type: "OUTFLOW",
      category: "REFUND",
      amount: "5.00",
      settlementAmount: "5.00",
      date: date(2),
    },
  };
  const unsupported = {
    id: "allocation-unsupported",
    allocationType: "MANUAL",
    amount: "5.00",
    allocatedAt: date(3),
  };
  const result = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [
      document({
        id: "invoice-1",
        originalAmount: "20.00",
        allocatedAmount: "5.00",
        remainingAmount: "15.00",
        allocations: [missingReversal, unsupported],
      }),
    ],
  });

  assert.equal(result.integrityStatus, "SOURCE_EXCEPTIONS");
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "CUSTOMER_ALLOCATION_REVERSAL_MISMATCH"));
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "UNCLASSIFIED_CUSTOMER_ALLOCATION"));
  assert.ok(result.sourceExceptions.some((exception) => exception.code === "CUSTOMER_DOCUMENT_ALLOCATION_MISMATCH"));
});

test("customer statement distinguishes customers with no linked accounting party or documents", () => {
  const noParty = buildCustomerFinancialStatement({ customer, party: null, documents: [] });
  const noDocuments = buildCustomerFinancialStatement({
    customer,
    party: { id: "party-1", displayName: "Casey Customer", currency: "NPR" },
    documents: [],
  });

  assert.equal(noParty.integrityStatus, "NO_LINKED_ACCOUNTING_PARTY");
  assert.equal(noDocuments.integrityStatus, "NO_LINKED_RECEIVABLE_DOCUMENTS");
  assert.equal(noParty.isFullyReconciled, false);
  assert.equal(noDocuments.isFullyReconciled, false);
});

test("customer statement queries only the customer-linked NPR receivable document population", async () => {
  let documentQuery;
  const result = await getCustomerFinancialStatement({
    customerId: customer.id,
    client: {
      user: { findUnique: async () => customer },
      accountingParty: {
        findUnique: async () => ({ id: "party-1", displayName: "Casey Customer", currency: "NPR", status: "ACTIVE" }),
      },
      accountingDocument: {
        findMany: async (query) => {
          documentQuery = query;
          return [];
        },
      },
    },
  });

  assert.equal(result.integrityStatus, "NO_LINKED_RECEIVABLE_DOCUMENTS");
  assert.equal(documentQuery.where.partyId, "party-1");
  assert.equal(documentQuery.where.side, "RECEIVABLE");
  assert.equal(documentQuery.where.currency, "NPR");
  assert.deepEqual(documentQuery.where.documentType.in, ["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"]);
  assert.ok(documentQuery.include.allocations.include.cashTransaction);
});

test("Admin customer detail route protects and mounts the financial statement handler", () => {
  const route = customerRouter.stack.find(
    (layer) => layer.route?.path === "/details/:userId/financial-statement",
  );
  assert.ok(route);
  assert.equal(route.route.methods.get, true);
  assert.equal(route.route.stack.at(-1).handle, getCustomerFinancialStatementController);
  assert.equal(route.route.stack.length, 4);
});
