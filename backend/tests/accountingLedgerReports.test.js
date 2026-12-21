import assert from "node:assert/strict";
import test from "node:test";
import {
  getGeneralLedgerReport,
  getTrialBalanceReport,
} from "../controllers/accountingController.js";
import { prisma } from "../config/db.js";

const replaceMethod = (t, target, key, implementation) => {
  const original = target[key];
  target[key] = implementation;
  t.after(() => {
    target[key] = original;
  });
};

const mockOutboxStatus = (t) => {
  replaceMethod(t, prisma.accountingEvent, "groupBy", async () => []);
  replaceMethod(t, prisma.accountingEvent, "findMany", async () => []);
};

test("general ledger calculations preserve exact decimal strings and Kathmandu date bounds", async (t) => {
  const account = {
    id: "cash",
    accountCode: "1110",
    normalBalance: "DEBIT",
  };
  const periodLines = [
    {
      id: "debit-line",
      debit: "0.10",
      credit: "0",
      journalEntry: {
        id: "debit-entry",
        transactionDate: new Date("2026-04-15T00:00:00.000Z"),
      },
    },
    {
      id: "credit-line",
      debit: "0",
      credit: "0.01",
      journalEntry: {
        id: "credit-entry",
        transactionDate: new Date("2026-04-15T01:00:00.000Z"),
      },
    },
  ];
  let periodQuery;
  let priorAggregateQuery;
  let response;

  replaceMethod(t, prisma.account, "findUnique", async () => account);
  replaceMethod(t, prisma, "$transaction", async (callback, options) => {
    assert.equal(options.isolationLevel, "RepeatableRead");
    return callback(prisma);
  });
  replaceMethod(t, prisma.journalLine, "aggregate", async (args) => {
    const filter = args.where.journalEntry.transactionDate;
    if (filter.lt && !filter.gte) {
      priorAggregateQuery = args;
      return { _sum: { debit: "90071992547409.91", credit: "0" } };
    }
    return { _sum: { debit: "0", credit: "0" } };
  });
  replaceMethod(t, prisma.journalLine, "findMany", async (args) => {
    assert.ok(args.where.journalEntry.transactionDate.gte);
    periodQuery = args;
    return periodLines;
  });
  mockOutboxStatus(t);

  await getGeneralLedgerReport(
    { params: { accountId: "cash" }, query: { startDate: "2026-04-15", endDate: "2026-04-15", calendar: "AD" } },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.success, true);
  assert.equal(response.reportBasis.classification, "POSTED_JOURNAL_LEDGER");
  assert.deepEqual(response.reportBasis.includedJournalStatuses, ["POSTED", "REVERSED"]);
  assert.equal(response.reportBasis.sourceCompleteness, "NOT_ESTABLISHED");
  assert.equal(response.reportBasis.subledgerReconciliation, "NOT_ESTABLISHED");
  assert.equal(periodQuery.where.journalEntry.transactionDate.lt.toISOString(), "2026-04-15T18:15:00.000Z");
  assert.equal(periodQuery.where.journalEntry.transactionDate.lte, undefined);
  assert.equal(response.metrics.openingBalance, "90071992547409.91");
  assert.equal(response.metrics.totalPeriodDebit, "0.1");
  assert.equal(response.metrics.totalPeriodCredit, "0.01");
  assert.equal(response.metrics.closingBalance, "90071992547410");
  assert.deepEqual(priorAggregateQuery._sum, { debit: true, credit: true });
  assert.equal(response.pagination, undefined);
  assert.equal(periodQuery.take, undefined);
  assert.equal(response.statementLines.length, 2);
  assert.equal(response.statementLines[0].runningBalance, "90071992547410.01");
  assert.equal(response.statementLines[1].runningBalance, "90071992547410");
});

test("paginated general ledger keeps full-period totals and continues the running balance", async (t) => {
  const account = {
    id: "cash",
    accountCode: "1110",
    normalBalance: "DEBIT",
  };
  const boundaryDate = new Date("2026-04-15T02:00:00.000Z");
  const pageLine = {
    id: "line-c",
    debit: "0",
    credit: "2",
    description: "Third entry",
    journalEntry: {
      id: "entry-c",
      journalNumber: "JE-3",
      transactionDate: new Date("2026-04-15T03:00:00.000Z"),
      sourceType: "UNIT_TEST",
      referenceNumber: "REF-3",
      description: "Third entry",
    },
  };
  let response;
  const aggregateQueries = [];

  replaceMethod(t, prisma.account, "findUnique", async () => account);
  replaceMethod(t, prisma, "$transaction", async (callback, options) => {
    assert.equal(options.isolationLevel, "RepeatableRead");
    return callback(prisma);
  });
  replaceMethod(t, prisma.journalLine, "aggregate", async (args) => {
    aggregateQueries.push(args);
    if (args.where.OR) return { _sum: { debit: "10", credit: "3" } };
    if (args.where.journalEntry.transactionDate.lt && !args.where.journalEntry.transactionDate.gte) {
      return { _sum: { debit: "100", credit: "0" } };
    }
    return { _sum: { debit: "20", credit: "5" } };
  });
  replaceMethod(t, prisma.journalLine, "count", async () => 3);
  replaceMethod(t, prisma.journalLine, "findMany", async (args) => {
    if (args.skip === 2) return [pageLine];
    if (args.skip === 1) return [{ id: "line-b", journalEntry: { transactionDate: boundaryDate } }];
    return [];
  });
  mockOutboxStatus(t);

  await getGeneralLedgerReport(
    {
      params: { accountId: "cash" },
      query: {
        startDate: "2026-04-15",
        endDate: "2026-04-15",
        calendar: "AD",
        page: "2",
        limit: "2",
      },
    },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.success, true);
  assert.deepEqual(response.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
  assert.equal(response.metrics.linesCount, 3);
  assert.equal(response.metrics.openingBalance, "100");
  assert.equal(response.metrics.totalPeriodDebit, "20");
  assert.equal(response.metrics.totalPeriodCredit, "5");
  assert.equal(response.metrics.closingBalance, "115");
  assert.equal(response.statementLines[0].runningBalance, "105");
  assert.equal(aggregateQueries.length, 3);
  assert.deepEqual(aggregateQueries[2].where.OR, [
    { journalEntry: { is: { transactionDate: { lt: boundaryDate } } } },
    { journalEntry: { is: { transactionDate: boundaryDate } }, id: { lt: "line-b" } },
  ]);
});

test("general ledger rejects limits above the pagination cap", async () => {
  let statusCode;
  let response;

  await getGeneralLedgerReport(
    { params: { accountId: "cash" }, query: { limit: "51" } },
    {
      status: (code) => {
        statusCode = code;
        return { json: (payload) => { response = payload; } };
      },
      json: (payload) => { response = payload; },
    },
  );

  assert.equal(statusCode, 400);
  assert.equal(response.code, "INVALID_LEDGER_PAGINATION");
});

test("trial balance uses exact Decimal totals without a balance tolerance", async (t) => {
  const account = {
    id: "cash",
    accountCode: "1110",
    accountName: "Cash",
    accountType: "ASSET",
    normalBalance: "DEBIT",
  };
  const groupedQueries = [];
  let response;

  replaceMethod(t, prisma.account, "findMany", async () => [account]);
  replaceMethod(t, prisma, "$transaction", async (callback, options) => {
    assert.equal(options.isolationLevel, "RepeatableRead");
    return callback(prisma);
  });
  replaceMethod(t, prisma.journalLine, "groupBy", async (args) => {
    const filter = args.where.journalEntry.is.transactionDate;
    groupedQueries.push(args);
    if (filter.lt && !filter.gte) {
      return [{ accountId: "cash", _sum: { debit: "0.10", credit: "0.01" } }];
    }
    return [{ accountId: "cash", _sum: { debit: "0.20", credit: "0" } }];
  });
  mockOutboxStatus(t);

  await getTrialBalanceReport(
    { query: { startDate: "2026-04-15", asOfDate: "2026-04-15", calendar: "AD" } },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.success, true);
  assert.equal(response.reportBasis.classification, "POSTED_JOURNAL_LEDGER");
  assert.equal(response.reportBasis.sourceCompleteness, "NOT_ESTABLISHED");
  assert.equal(groupedQueries.length, 2);
  assert.equal(groupedQueries[1].where.journalEntry.is.transactionDate.lt.toISOString(), "2026-04-15T18:15:00.000Z");
  assert.equal(groupedQueries[1].where.journalEntry.is.transactionDate.lte, undefined);
  assert.ok(response.ledgerAsOf instanceof Date);
  assert.equal(response.rows[0].openingDebit, "0.09");
  assert.equal(response.rows[0].periodDebit, "0.2");
  assert.equal(response.rows[0].closingDebit, "0.29");
  assert.equal(response.totals.totalClosingDebit, "0.29");
  assert.equal(response.totals.totalClosingCredit, "0");
  assert.equal(response.isBalanced, false);
});
