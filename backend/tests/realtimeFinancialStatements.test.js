import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { getRealtimeFinancialStatements } from "../controllers/accountingController.js";
import { prisma } from "../config/db.js";

const replaceMethod = (t, target, key, implementation) => {
  const original = target[key];
  target[key] = implementation;
  t.after(() => {
    target[key] = original;
  });
};

const mockReportSnapshot = (t) => {
  replaceMethod(t, prisma, "$transaction", async (callback, options) => {
    assert.equal(options.isolationLevel, "RepeatableRead");
    return callback(prisma);
  });
};

const mockJournalLineQueries = (t, lines, onDetailQuery = () => {}) => {
  const matchesDateFilter = (date, filter = {}) =>
    (!filter.gte || date >= filter.gte) &&
    (!filter.lte || date <= filter.lte) &&
    (!filter.lt || date < filter.lt);

  replaceMethod(t, prisma.journalLine, "findMany", async (args) => {
    const journalFilter = args.where.journalEntry.is;
    onDetailQuery(args, journalFilter.transactionDate);
    return lines.filter((line) => matchesDateFilter(
      line.journalEntry.transactionDate,
      journalFilter.transactionDate,
    ));
  });
  replaceMethod(t, prisma.journalLine, "groupBy", async (args) => {
    const journalFilter = args.where.journalEntry.is;
    const aggregates = new Map();
    for (const line of lines) {
      if (!matchesDateFilter(line.journalEntry.transactionDate, journalFilter.transactionDate)) continue;
      if (
        journalFilter.sourceType?.in &&
        !journalFilter.sourceType.in.includes(line.journalEntry.sourceType)
      ) continue;
      if (
        args.where.account?.is?.accountCode &&
        line.account.accountCode !== args.where.account.is.accountCode
      ) continue;
      const current = aggregates.get(line.accountId) || {
        debit: new Prisma.Decimal(0),
        credit: new Prisma.Decimal(0),
      };
      current.debit = current.debit.plus(String(line.debit ?? 0));
      current.credit = current.credit.plus(String(line.credit ?? 0));
      aggregates.set(line.accountId, current);
    }
    return [...aggregates].map(([accountId, totals]) => ({
      accountId,
      _sum: totals,
    }));
  });
};

const runReport = async (t, query, lines = [], reportAccounts = null) => {
  const accounts = reportAccounts || [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "sales", accountCode: "4100", accountType: "REVENUE", normalBalance: "CREDIT" },
  ];
  let journalQuery;
  let response;
  let statusCode = 200;

  mockReportSnapshot(t);
  replaceMethod(t, prisma.account, "findMany", async () => accounts);
  mockJournalLineQueries(t, lines, (args, transactionDate) => {
    journalQuery = { ...args, where: { journalEntry: { transactionDate } } };
  });
  replaceMethod(t, prisma.nepaliCalendarYear, "findMany", async () => []);
  replaceMethod(t, prisma.accountingEvent, "groupBy", async () => []);
  replaceMethod(t, prisma.accountingEvent, "findMany", async () => []);
  replaceMethod(t, prisma.deliveryOrder, "findMany", async () => []);
  replaceMethod(t, prisma.journalEntry, "findMany", async () => []);
  replaceMethod(t, prisma.accountingDocument, "findMany", async () => []);

  await getRealtimeFinancialStatements(
    { query },
    {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        response = payload;
      },
    },
  );

  return { journalQuery, response, statusCode };
};

const cashReceipt = (id, transactionDate, amount) => [
  {
    id: `${id}-cash`,
    journalEntryId: id,
    accountId: "cash",
    account: { accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    debit: amount,
    credit: "0",
    journalEntry: { id, transactionDate, sourceType: "TEST" },
  },
  {
    id: `${id}-sales`,
    journalEntryId: id,
    accountId: "sales",
    account: { accountCode: "4100", accountType: "REVENUE", normalBalance: "CREDIT" },
    debit: "0",
    credit: amount,
    journalEntry: { id, transactionDate, sourceType: "TEST" },
  },
];

test("realtime balance sheet includes distributor COD receivables and distributor payables", async (t) => {
  const accounts = [
    { id: "account-1190", accountCode: "1190", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "account-2190", accountCode: "2190", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "account-4100", accountCode: "4100", accountType: "REVENUE", normalBalance: "CREDIT" },
    { id: "account-2120", accountCode: "2120", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "account-6430", accountCode: "6430", accountType: "EXPENSE", normalBalance: "DEBIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "1190", debit: "1500", credit: "0" },
    { accountCode: "4100", debit: "0", credit: "1327.43" },
    { accountCode: "2120", debit: "0", credit: "172.57" },
    { accountCode: "6430", debit: "350", credit: "0" },
    { accountCode: "2190", debit: "0", credit: "350" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST" },
    };
  });

  mockReportSnapshot(t);
  replaceMethod(t, prisma.account, "findMany", async () => accounts);
  mockJournalLineQueries(t, lines);
  replaceMethod(t, prisma.nepaliCalendarYear, "findMany", async () => []);
  replaceMethod(t, prisma.accountingEvent, "groupBy", async () => []);
  replaceMethod(t, prisma.accountingEvent, "findMany", async () => []);
  replaceMethod(t, prisma.deliveryOrder, "findMany", async () => []);
  replaceMethod(t, prisma.journalEntry, "findMany", async () => []);
  replaceMethod(t, prisma.accountingDocument, "findMany", async () => []);

  let response;
  await getRealtimeFinancialStatements(
    { query: { startDate: "2026-10-30", endDate: "2026-10-30" } },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.success, true);
  assert.equal(response.reportBasis.classification, "POSTED_JOURNAL_LEDGER");
  assert.equal(response.accountingPostingStatus.legacyReconciliationScanned, true);
  assert.deepEqual(response.reportBasis.includedJournalStatuses, ["POSTED", "REVERSED"]);
  assert.equal(response.reportBasis.sourceCompleteness, "NOT_ESTABLISHED");
  assert.equal(response.balanceSheet.assets.currentAssets.distributorCodReceivable, "1500");
  assert.equal(response.balanceSheet.assets.currentAssets.totalCurrentAssets, "1500");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.distributorPayable, "350");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.totalCurrentLiabilities, "522.57");
  assert.equal(response.balanceSheet.assets.totalAssets, "1500");
  assert.equal(response.balanceSheet.totalLiabilitiesAndEquity, "1500");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
  assert.equal(response.cashFlowStatement.basis, "POSTED_GL_CASH_EQUIVALENTS");
  assert.equal(response.cashFlowStatement.isReconciled, true);
  assert.equal(response.cashFlowStatement.netCashFlow, "0.00");
  assert.equal(response.integrity.status, "POSTED_LEDGER_INTERNAL_CHECKS_PASSED");
  assert.equal(response.integrity.balanceSheetBalanced, true);
  assert.equal(response.integrity.cashFlowReconciled, true);
  assert.equal(response.integrity.sourceCompleteness, "NOT_ESTABLISHED");
});

test("realtime balance sheet includes NCM remittance variance suspense", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "ncm-suspense", accountCode: "2185", accountType: "LIABILITY", normalBalance: "CREDIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const lines = [
    {
      accountId: "cash",
      account: accounts[0],
      debit: "39.00",
      credit: "0",
      journalEntry: { transactionDate, sourceType: "NCM_REMITTANCE" },
    },
    {
      accountId: "ncm-suspense",
      account: accounts[1],
      debit: "0",
      credit: "39.00",
      journalEntry: { transactionDate, sourceType: "NCM_REMITTANCE" },
    },
  ];
  mockReportSnapshot(t);
  replaceMethod(t, prisma.account, "findMany", async () => accounts);
  mockJournalLineQueries(t, lines);
  replaceMethod(t, prisma.nepaliCalendarYear, "findMany", async () => []);
  replaceMethod(t, prisma.accountingEvent, "groupBy", async () => []);
  replaceMethod(t, prisma.accountingEvent, "findMany", async () => []);
  replaceMethod(t, prisma.deliveryOrder, "findMany", async () => []);
  replaceMethod(t, prisma.journalEntry, "findMany", async () => []);
  replaceMethod(t, prisma.accountingDocument, "findMany", async () => []);

  let response;
  await getRealtimeFinancialStatements(
    { query: { startDate: "2026-10-30", endDate: "2026-10-30" } },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.balanceSheet.assets.totalAssets, "39");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.ncmVarianceSuspense, "39");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("balance sheet includes unclosed prior-period profit in equity", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "manufacturer-payable", accountCode: "2160", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "distributor-payable", accountCode: "2190", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "sales", accountCode: "4100", accountType: "REVENUE", normalBalance: "CREDIT" },
    { id: "shipping", accountCode: "4200", accountType: "REVENUE", normalBalance: "CREDIT" },
    { id: "cogs", accountCode: "5100", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "delivery-expense", accountCode: "6430", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "ncm-expense", accountCode: "6440", accountType: "EXPENSE", normalBalance: "DEBIT" },
  ];
  const transactionDate = new Date("2026-05-01T12:00:00.000Z");
  const entries = [
    { accountCode: "1110", debit: "343803.42", credit: "0" },
    { accountCode: "2160", debit: "0", credit: "341500" },
    { accountCode: "2190", debit: "0", credit: "300" },
    { accountCode: "4100", debit: "0", credit: "7600" },
    { accountCode: "4200", debit: "0", credit: "530" },
    { accountCode: "5100", debit: "3630.58", credit: "0" },
    { accountCode: "6430", debit: "2246", credit: "0" },
    { accountCode: "6440", debit: "250", credit: "0" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_UNCLOSED_PERIOD" },
    };
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-04-14", endDate: "2027-04-13", calendar: "AD" },
    lines,
    accounts,
  );

  assert.equal(response.success, true);
  assert.equal(response.incomeStatement.netProfitBeforeTax, "2003.42");
  assert.equal(response.balanceSheet.equity.currentFiscalYearNetProfit, "0");
  assert.equal(response.balanceSheet.equity.unclosedPriorPeriodProfitLoss, "2003.42");
  assert.equal(response.balanceSheet.equity.unclosedProfitLoss, "2003.42");
  assert.equal(response.balanceSheet.assets.totalAssets, "343803.42");
  assert.equal(response.balanceSheet.liabilities.totalLiabilities, "341800");
  assert.equal(response.balanceSheet.totalLiabilitiesAndEquity, "343803.42");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("balance sheet includes exchange clearing, unclassified balances, and partner drawings", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "other-asset", accountCode: "1299", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "exchange-clearing", accountCode: "2186", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "other-liability", accountCode: "2299", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "capital", accountCode: "3100", accountType: "EQUITY", normalBalance: "CREDIT" },
    { id: "drawings", accountCode: "3500", accountType: "EQUITY", normalBalance: "DEBIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "1110", debit: "1030", credit: "0" },
    { accountCode: "1299", debit: "20", credit: "0" },
    { accountCode: "2186", debit: "0", credit: "100" },
    { accountCode: "2299", debit: "0", credit: "200" },
    { accountCode: "3100", debit: "0", credit: "800" },
    { accountCode: "3500", debit: "50", credit: "0" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_BALANCE_SHEET_COVERAGE" },
    };
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-10-30", endDate: "2026-10-30", calendar: "AD" },
    lines,
    accounts,
  );

  assert.equal(response.balanceSheet.assets.otherAssets, "20");
  assert.equal(response.balanceSheet.assets.totalAssets, "1050");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.ncmExchangeCodClearing, "100");
  assert.equal(response.balanceSheet.liabilities.otherLiabilities, "200");
  assert.equal(response.balanceSheet.liabilities.totalLiabilities, "300");
  assert.equal(response.balanceSheet.equity.partnerDrawings, "-50");
  assert.equal(response.balanceSheet.equity.totalEquity, "750");
  assert.equal(response.balanceSheet.totalLiabilitiesAndEquity, "1050");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("balance sheet separately presents distributor damage receivable and security deposits", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "damage-receivable", accountCode: "1195", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "security-deposit", accountCode: "2191", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "capital", accountCode: "3100", accountType: "EQUITY", normalBalance: "CREDIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "1110", debit: "100", credit: "0" },
    { accountCode: "1195", debit: "25", credit: "0" },
    { accountCode: "2191", debit: "0", credit: "25" },
    { accountCode: "3100", debit: "0", credit: "100" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_BALANCE_SHEET_COVERAGE" },
    };
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-10-30", endDate: "2026-10-30", calendar: "AD" },
    lines,
    accounts,
  );

  assert.equal(response.balanceSheet.assets.currentAssets.distributorDamageReceivable, "25");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.distributorSecurityDeposits, "25");
  assert.equal(response.balanceSheet.assets.totalAssets, "125");
  assert.equal(response.balanceSheet.totalLiabilitiesAndEquity, "125");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("balance sheet reclassifies opposite-side control balances into review lines", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "distributor-cod", accountCode: "1190", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "payables", accountCode: "2110", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "capital", accountCode: "3100", accountType: "EQUITY", normalBalance: "CREDIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "1110", debit: "100", credit: "0" },
    { accountCode: "1190", debit: "0", credit: "10" },
    { accountCode: "2110", debit: "5", credit: "0" },
    { accountCode: "3100", debit: "0", credit: "95" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_CONTROL_BALANCE_RECLASSIFICATION" },
    };
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-10-30", endDate: "2026-10-30", calendar: "AD" },
    lines,
    accounts,
  );

  assert.equal(response.balanceSheet.assets.currentAssets.distributorCodReceivable, "0");
  assert.equal(response.balanceSheet.assets.controlAccountDebitBalancesForReview, "5");
  assert.equal(response.balanceSheet.liabilities.currentLiabilities.accountsPayable, "0");
  assert.equal(response.balanceSheet.liabilities.controlAccountCreditBalancesForReview, "10");
  assert.equal(response.balanceSheet.assets.totalAssets, "105");
  assert.equal(response.balanceSheet.liabilities.totalLiabilities, "10");
  assert.equal(response.balanceSheet.totalLiabilitiesAndEquity, "105");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("realtime P&L includes collaboration revenue and both omitted expense accounts", async (t) => {
  const accounts = [
    { id: "collaboration-revenue", accountCode: "4300", accountType: "REVENUE", normalBalance: "CREDIT" },
    { id: "counter-sale-expense", accountCode: "6450", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "distributor-commission", accountCode: "6460", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "distributor-salary", accountCode: "6470", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "depreciation-expense", accountCode: "6600", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "asset-disposal-loss", accountCode: "6800", accountType: "EXPENSE", normalBalance: "DEBIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "4300", debit: "0", credit: "100.00" },
    { accountCode: "6450", debit: "25.00", credit: "0" },
    { accountCode: "6460", debit: "10.00", credit: "0" },
    { accountCode: "6470", debit: "5.00", credit: "0" },
    { accountCode: "6600", debit: "5.00", credit: "0" },
    { accountCode: "6800", debit: "15.00", credit: "0" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_P_AND_L" },
    };
  });

  mockReportSnapshot(t);
  replaceMethod(t, prisma.account, "findMany", async () => accounts);
  mockJournalLineQueries(t, lines);
  replaceMethod(t, prisma.nepaliCalendarYear, "findMany", async () => []);
  replaceMethod(t, prisma.accountingEvent, "groupBy", async () => []);
  replaceMethod(t, prisma.accountingEvent, "findMany", async () => []);
  replaceMethod(t, prisma.deliveryOrder, "findMany", async () => []);
  replaceMethod(t, prisma.journalEntry, "findMany", async () => []);
  replaceMethod(t, prisma.accountingDocument, "findMany", async () => []);

  let response;
  await getRealtimeFinancialStatements(
    { query: { startDate: "2026-10-30", endDate: "2026-10-30", calendar: "AD" } },
    { json: (payload) => { response = payload; } },
  );

  assert.equal(response.success, true);
  assert.equal(response.incomeStatement.revenue.collaborationFeeRevenue, "100");
  assert.equal(response.incomeStatement.revenue.netRevenue, "100");
  assert.equal(response.incomeStatement.operatingExpenses.distributorCounterSaleExpense, "25");
  assert.equal(response.incomeStatement.operatingExpenses.distributorSalesCommission, "10");
  assert.equal(response.incomeStatement.operatingExpenses.distributorSalaryExpense, "5");
  assert.equal(response.incomeStatement.operatingExpenses.totalOperatingExpenses, "40");
  assert.equal(response.incomeStatement.nonOperating.depreciationExpense, "5");
  assert.equal(response.incomeStatement.nonOperating.fixedAssetDisposalLoss, "15");
  assert.equal(response.incomeStatement.netProfitBeforeTax, "40");
  assert.equal(response.balanceSheet.equity.currentFiscalYearNetProfit, "40");
});

test("realtime P&L includes unclassified valid accounts in profit and reports them explicitly", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1110", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "custom-expense", accountCode: "6999", accountName: "Custom expense", accountType: "EXPENSE", normalBalance: "DEBIT" },
    { id: "custom-revenue", accountCode: "8999", accountName: "Custom revenue", accountType: "REVENUE", normalBalance: "CREDIT" },
  ];
  const transactionDate = new Date("2026-10-30T12:00:00.000Z");
  const entries = [
    { accountCode: "1110", debit: "8.00", credit: "0" },
    { accountCode: "6999", debit: "12.00", credit: "0" },
    { accountCode: "8999", debit: "0", credit: "20.00" },
  ];
  const lines = entries.map((entry) => {
    const account = accounts.find((item) => item.accountCode === entry.accountCode);
    return {
      accountId: account.id,
      account,
      debit: entry.debit,
      credit: entry.credit,
      journalEntry: { transactionDate, sourceType: "TEST_UNCLASSIFIED_P_AND_L" },
    };
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-10-30", endDate: "2026-10-30", calendar: "AD" },
    lines,
    accounts,
  );

  assert.equal(response.incomeStatement.netProfitBeforeTax, "8");
  assert.equal(response.incomeStatement.unclassifiedProfitAndLoss.netImpact, "8");
  assert.deepEqual(
    response.incomeStatement.unclassifiedProfitAndLoss.accounts.map((account) => account.accountCode).sort(),
    ["6999", "8999"],
  );
  assert.equal(response.balanceSheet.equity.currentFiscalYearNetProfit, "8");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("date-only report bounds use Kathmandu local days and exclude next-day midnight", async (t) => {
  const lines = [
    ...cashReceipt("before", new Date("2026-04-14T18:14:59.999Z"), "10"),
    ...cashReceipt("start", new Date("2026-04-14T18:15:00.000Z"), "20"),
    ...cashReceipt("last-instant", new Date("2026-04-15T18:14:59.999Z"), "30"),
    ...cashReceipt("next-midnight", new Date("2026-04-15T18:15:00.000Z"), "40"),
  ];
  const { journalQuery, response } = await runReport(
    t,
    { startDate: "2026-04-15", endDate: "2026-04-15", calendar: "AD" },
    lines,
  );

  assert.equal(response.success, true);
  assert.equal(journalQuery.where.journalEntry.transactionDate.lt.toISOString(), "2026-04-15T18:15:00.000Z");
  assert.equal(journalQuery.where.journalEntry.transactionDate.lte, undefined);
  assert.equal(response.cashFlowStatement.beginningCash, "10.00");
  assert.equal(response.cashFlowStatement.details.cashReceivedFromCustomers, "50.00");
  assert.equal(response.cashFlowStatement.endingCash, "60.00");
});

test("explicit report timestamps retain their instants", async (t) => {
  const start = "2026-04-15T00:00:00.001+05:45";
  const end = "2026-04-15T00:00:00.789+05:45";
  const lines = [
    ...cashReceipt("before-start", new Date("2026-04-14T18:15:00.000Z"), "10"),
    ...cashReceipt("at-start", new Date("2026-04-14T18:15:00.001Z"), "20"),
    ...cashReceipt("at-end", new Date("2026-04-14T18:15:00.789Z"), "30"),
    ...cashReceipt("after-end", new Date("2026-04-14T18:15:00.790Z"), "40"),
  ];
  const { journalQuery, response } = await runReport(t, { startDate: start, endDate: end }, lines);

  assert.equal(response.success, true);
  assert.equal(journalQuery.where.journalEntry.transactionDate.lte.toISOString(), "2026-04-14T18:15:00.789Z");
  assert.equal(journalQuery.where.journalEntry.transactionDate.lt, undefined);
  assert.equal(response.cashFlowStatement.beginningCash, "10.00");
  assert.equal(response.cashFlowStatement.details.cashReceivedFromCustomers, "50.00");
});

test("posted-ledger statement totals and balance checks use exact Decimal amounts", async (t) => {
  const { response } = await runReport(
    t,
    { startDate: "2026-04-15", endDate: "2026-04-15", calendar: "AD" },
    [
      ...cashReceipt("fractional-one", new Date("2026-04-15T00:00:00.000Z"), "0.10"),
      ...cashReceipt("fractional-two", new Date("2026-04-15T00:00:00.000Z"), "0.20"),
    ],
  );

  assert.equal(response.success, true);
  assert.equal(response.incomeStatement.revenue.grossSales, "0.3");
  assert.equal(response.incomeStatement.revenue.netRevenue, "0.3");
  assert.equal(response.balanceSheet.assets.totalAssets, "0.3");
  assert.equal(response.balanceSheet.equity.currentFiscalYearNetProfit, "0.3");
  assert.equal(response.balanceSheet.isBalanceSheetBalanced, true);
});

test("customer refund payouts appear as sales returns, not supplier payments", async (t) => {
  const accounts = [
    { id: "cash", accountCode: "1120", accountType: "ASSET", normalBalance: "DEBIT" },
    { id: "payables", accountCode: "2110", accountType: "LIABILITY", normalBalance: "CREDIT" },
    { id: "sales", accountCode: "4100", accountType: "REVENUE", normalBalance: "CREDIT" },
    { id: "sales-returns", accountCode: "4500", accountType: "REVENUE", normalBalance: "DEBIT" },
  ];
  const transactionDate = new Date("2026-11-02T10:00:00.000Z");
  const entry = (journalEntryId, sourceType, sourceId, accountCode, debit, credit) => ({
    accountId: accounts.find((account) => account.accountCode === accountCode).id,
    account: accounts.find((account) => account.accountCode === accountCode),
    debit,
    credit,
    journalEntry: { id: journalEntryId, sourceType, sourceId, transactionDate },
  });
  const lines = [
    entry("sale", "SALES_ORDER", "order-3100", "1120", "24290.00", "0"),
    entry("sale", "SALES_ORDER", "order-3100", "4100", "0", "24290.00"),
    entry("return", "SALES_RETURN", "return-3100", "4500", "3100.00", "0"),
    entry("return", "SALES_RETURN", "return-3100", "2110", "0", "3100.00"),
    entry("refund-payout", "SUPPLIER_PAYMENT", "refund-payable-3100", "2110", "3100.00", "0"),
    entry("refund-payout", "SUPPLIER_PAYMENT", "refund-payable-3100", "1120", "0", "3100.00"),
  ];

  replaceMethod(t, prisma.accountPayable, "findMany", async (args) => {
    assert.equal(args.where.referenceType, "CUSTOMER_REFUND");
    assert.deepEqual(args.where.id.in, ["refund-payable-3100"]);
    return [{ id: "refund-payable-3100" }];
  });
  const { response } = await runReport(
    t,
    { startDate: "2026-11-02", endDate: "2026-11-02" },
    lines,
    accounts,
  );

  assert.equal(response.success, true);
  assert.equal(response.incomeStatement.revenue.grossSales, "24290");
  assert.equal(response.incomeStatement.revenue.salesReturns, "3100");
  assert.equal(response.incomeStatement.revenue.netRevenue, "21190");
  assert.equal(response.cashFlowStatement.details.supplierPayments, "0.00");
  assert.equal(response.cashFlowStatement.details.customerRefundPayments, "3100.00");
  assert.equal(response.cashFlowStatement.netCashFlow, "21190.00");
  assert.equal(response.cashFlowStatement.reconciliationDifference, "0.00");
});

test("reversed timestamp ranges are rejected", async (t) => {
  replaceMethod(t, console, "error", () => {});
  const reversed = await runReport(t, {
    startDate: "2026-04-15T00:00:00.789+05:45",
    endDate: "2026-04-15T00:00:00.001+05:45",
  });
  assert.equal(reversed.statusCode, 400);
  assert.equal(reversed.response.success, false);
});
