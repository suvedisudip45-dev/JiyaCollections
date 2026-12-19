import test from "node:test";
import assert from "node:assert/strict";
import {
  createBankStatementReconciliation,
  createCashCountReconciliation,
  previewTreasuryStatementCsv,
} from "../services/treasuryReconciliationService.js";

const makeClient = ({ account, cashTransactions = [] }) => {
  const writes = [];
  const transactionQueries = [];
  const transactionClient = {
    financialAccount: {
      findUnique: async () => account,
    },
    cashTransaction: {
      findMany: async (query) => {
        transactionQueries.push(query);
        return cashTransactions;
      },
    },
    treasuryReconciliation: {
      create: async ({ data }) => {
        writes.push(data);
        return {
          ...data,
          id: "reconciliation-1",
          financialAccount: account,
          lines: data.lines?.create || [],
        };
      },
    },
  };
  return {
    writes,
    transactionQueries,
    $transaction: async (callback) => callback(transactionClient),
  };
};

const cashAccount = {
  id: "cash-1",
  accountType: "CASH",
  status: "ACTIVE",
  currency: "NPR",
  currentBalance: "100.00",
};

const bankAccount = {
  id: "bank-1",
  accountType: "BANK",
  status: "ACTIVE",
  currency: "NPR",
  currentBalance: "105.00",
};

test("statement CSV preview parses quoted commas, escaped quotes, and CRLF rows", () => {
  const preview = previewTreasuryStatementCsv(
    '\uFEFFDate,Description,Amount\r\n2026-01-01,"Cafe, ""Main""",5.00\r\n',
  );
  assert.deepEqual(preview.headers, ["Date", "Description", "Amount"]);
  assert.equal(preview.rowCount, 1);
  assert.equal(preview.previewRows[0].Description, 'Cafe, "Main"');
});

test("statement reconciliation matches unique book transactions and leaves books unchanged", async () => {
  const client = makeClient({
    account: bankAccount,
    cashTransactions: [{
      id: "cash-tx-1",
      date: new Date("2026-01-04T18:30:00.000Z"),
      amount: "5.00",
      fromAccountId: null,
      toAccountId: "bank-1",
      externalPaymentReference: "deposit-1",
      invoiceNumber: null,
      referenceId: null,
    }],
  });
  const reconciliation = await createBankStatementReconciliation({
    financialAccountId: "bank-1",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    statementOpeningBalance: "100.00",
    statementClosingBalance: "105.00",
    bookOpeningBalance: "100.00",
    csvText: "Date,Description,Reference,Amount\n2026-01-05,Deposit,deposit-1,5.00",
    sourceFileName: "statement.csv",
    mapping: { date: "Date", amount: "Amount", description: "Description", reference: "Reference" },
    createdByAccountId: "admin-1",
  }, client);

  assert.equal(reconciliation.status, "RECONCILED");
  assert.equal(reconciliation.summaryJson.matchedLineCount, 1);
  assert.equal(reconciliation.lines[0].matchedCashTransactionId, "cash-tx-1");
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].lines.create[0].matchMethod, "AUTO");
  assert.equal(client.transactionQueries[0].where.date.gte.toISOString(), "2025-12-31T18:15:00.000Z");
  assert.equal(client.transactionQueries[0].where.date.lt.toISOString(), "2026-01-31T18:15:00.000Z");
});

test("unmatched statement lines are reported as variance, not auto-posted", async () => {
  const client = makeClient({ account: bankAccount });
  const reconciliation = await createBankStatementReconciliation({
    financialAccountId: "bank-1",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    statementOpeningBalance: "100.00",
    statementClosingBalance: "98.00",
    bookOpeningBalance: "100.00",
    csvText: "Date,Debit\n2026-01-05,2.00",
    sourceFileName: "statement.csv",
    mapping: { date: "Date", debit: "Debit" },
  }, client);

  assert.equal(reconciliation.status, "VARIANCE");
  assert.equal(reconciliation.summaryJson.unmatchedStatementLineCount, 1);
  assert.equal(reconciliation.summaryJson.adjustedBalanceVariance, "2.00");
  assert.equal(client.writes.length, 1);
});

test("a one-paisa bank statement difference remains a variance", async () => {
  const client = makeClient({
    account: bankAccount,
    cashTransactions: [{
      id: "cash-tx-1",
      date: new Date("2026-01-04T18:30:00.000Z"),
      amount: "5.00",
      fromAccountId: null,
      toAccountId: "bank-1",
      externalPaymentReference: null,
      invoiceNumber: null,
      referenceId: null,
    }],
  });
  const reconciliation = await createBankStatementReconciliation({
    financialAccountId: "bank-1",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    statementOpeningBalance: "100.00",
    statementClosingBalance: "105.01",
    bookOpeningBalance: "100.00",
    csvText: "Date,Amount\n2026-01-05,5.00",
    sourceFileName: "statement.csv",
    mapping: { date: "Date", amount: "Amount" },
  }, client);

  assert.equal(reconciliation.status, "VARIANCE");
  assert.equal(reconciliation.summaryJson.statementMovementVariance, "0.01");
  assert.equal(reconciliation.summaryJson.adjustedBalanceVariance, "-0.01");
});

test("ambiguous same-day amount candidates are not auto-matched", async () => {
  const transaction = (id) => ({
    id,
    date: new Date("2026-01-04T18:30:00.000Z"),
    amount: "5.00",
    fromAccountId: null,
    toAccountId: "bank-1",
    externalPaymentReference: null,
    invoiceNumber: null,
    referenceId: null,
  });
  const client = makeClient({ account: bankAccount, cashTransactions: [transaction("tx-1"), transaction("tx-2")] });
  const reconciliation = await createBankStatementReconciliation({
    financialAccountId: "bank-1",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    statementOpeningBalance: "100.00",
    statementClosingBalance: "105.00",
    bookOpeningBalance: "100.00",
    csvText: "Date,Amount\n2026-01-05,5.00",
    sourceFileName: "statement.csv",
    mapping: { date: "Date", amount: "Amount" },
  }, client);

  assert.equal(reconciliation.lines[0].matchedCashTransactionId, null);
  assert.equal(reconciliation.summaryJson.unmatchedStatementLineCount, 1);
  assert.equal(reconciliation.summaryJson.outstandingBookTransactionCount, 2);
});

test("separate debit and credit columns become signed statement movements", async () => {
  const client = makeClient({ account: bankAccount });
  const reconciliation = await createBankStatementReconciliation({
    financialAccountId: "bank-1",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    statementOpeningBalance: "100.00",
    statementClosingBalance: "90.00",
    bookOpeningBalance: "100.00",
    csvText: "Date,Debit,Credit\n2026-01-05,10.00,",
    sourceFileName: "statement.csv",
    mapping: { date: "Date", debit: "Debit", credit: "Credit" },
  }, client);

  assert.equal(reconciliation.lines[0].amount, "-10.00");
  assert.equal(reconciliation.summaryJson.totalStatementMovement, "-10.00");
});

test("cash count requires an explanation for a variance and stores only an evidence snapshot", async () => {
  const client = makeClient({ account: cashAccount });
  await assert.rejects(
    createCashCountReconciliation({
      financialAccountId: "cash-1",
      countedBalance: "95.00",
    }, client),
    { statusCode: 400, code: "INVALID_RECONCILIATION_INPUT" },
  );
  assert.equal(client.writes.length, 0);

  const reconciliation = await createCashCountReconciliation({
    financialAccountId: "cash-1",
    countedBalance: "95.00",
    notes: "Counted after closing.",
  }, client);
  assert.equal(reconciliation.status, "VARIANCE");
  assert.equal(reconciliation.summaryJson.variance, "-5.00");
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].countedBalance, "95.00");
});

test("a one-paisa cash-count difference requires an explanation and is not reconciled", async () => {
  const client = makeClient({ account: cashAccount });
  await assert.rejects(
    createCashCountReconciliation({
      financialAccountId: "cash-1",
      countedBalance: "100.01",
    }, client),
    { statusCode: 400, code: "INVALID_RECONCILIATION_INPUT" },
  );
  assert.equal(client.writes.length, 0);

  const reconciliation = await createCashCountReconciliation({
    financialAccountId: "cash-1",
    countedBalance: "100.01",
    notes: "One paisa variance.",
  }, client);

  assert.equal(reconciliation.status, "VARIANCE");
  assert.equal(reconciliation.summaryJson.variance, "0.01");
});
