import { prisma } from "../config/db.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";
import { isLegacyPerOrderDeliveryExpenseEntry } from "./accountingRecognitionPolicy.js";

const zero = () => accountingDecimal("0");
const toAmount = (value) => quantizeNprAmount(value).toNumber();
const toDecimal = (value, fieldName) =>
  accountingDecimal(String(value ?? 0), fieldName);

const signedBalance = (debit, credit, normalBalance) =>
  normalBalance === "CREDIT"
    ? subtractDecimals(credit, debit)
    : subtractDecimals(debit, credit);

const isVatFilingJournal = (sourceType) =>
  String(sourceType || "").startsWith("VAT_RETURN") ||
  String(sourceType || "").startsWith("VAT_PAYMENT") ||
  sourceType === "VAT_ASSESSMENT_ADJUSTMENT";

const parseDateBoundary = (value, name) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw Object.assign(new Error(`${name} is not a valid reporting date.`), {
      code: "INVALID_REPORT_DATE",
      statusCode: 400,
    });
  }
  return date.getTime();
};

export const buildPostedFinanceSnapshot = ({ lines = [], startDate, endDate }) => {
  const periodTotals = new Map();
  const closingTotals = new Map();
  const vatPeriod = { outputVat: zero(), inputVat: zero() };
  const openingVat = { outputVatCredit: zero(), inputVatCredit: zero() };
  const start = parseDateBoundary(startDate, "startDate") ?? Number.NEGATIVE_INFINITY;
  const end = parseDateBoundary(endDate, "endDate") ?? Number.POSITIVE_INFINITY;
  if (start > end) {
    throw Object.assign(new Error("The report start date cannot be after the end date."), {
      code: "INVALID_REPORT_DATE",
      statusCode: 400,
    });
  }

  for (const line of lines) {
    const account = line.account;
    const journalEntry = line.journalEntry;
    if (!account?.accountCode || !journalEntry?.transactionDate) continue;
    if (journalEntry.status && journalEntry.status !== "POSTED") continue;
    if (isLegacyPerOrderDeliveryExpenseEntry({
      accountCode: account.accountCode,
      sourceType: journalEntry.sourceType,
    })) continue;

    const transactionTime = new Date(journalEntry.transactionDate).getTime();
    if (!Number.isFinite(transactionTime) || transactionTime > end) continue;

    const debit = toDecimal(line.debit, "Journal debit");
    const credit = toDecimal(line.credit, "Journal credit");
    const totals = closingTotals.get(account.accountCode) || { debit: zero(), credit: zero(), account };
    totals.debit = addDecimals(totals.debit, debit);
    totals.credit = addDecimals(totals.credit, credit);
    closingTotals.set(account.accountCode, totals);

    if (transactionTime < start && account.accountCode === "1150") {
      openingVat.inputVatCredit = addDecimals(
        openingVat.inputVatCredit,
        subtractDecimals(debit, credit),
      );
    }
    if (transactionTime < start && account.accountCode === "2120") {
      openingVat.outputVatCredit = addDecimals(
        openingVat.outputVatCredit,
        subtractDecimals(debit, credit),
      );
    }

    if (transactionTime >= start) {
      const period = periodTotals.get(account.accountCode) || { debit: zero(), credit: zero(), account };
      period.debit = addDecimals(period.debit, debit);
      period.credit = addDecimals(period.credit, credit);
      periodTotals.set(account.accountCode, period);
      if (!isVatFilingJournal(journalEntry.sourceType)) {
        if (account.accountCode === "2120") {
          vatPeriod.outputVat = addDecimals(
            vatPeriod.outputVat,
            subtractDecimals(credit, debit),
          );
        }
        if (account.accountCode === "1150") {
          vatPeriod.inputVat = addDecimals(
            vatPeriod.inputVat,
            subtractDecimals(debit, credit),
          );
        }
      }
    }
  }

  const serialize = (totals) => Object.fromEntries([...totals].map(([code, value]) => [
    code,
    {
      debit: toAmount(value.debit),
      credit: toAmount(value.credit),
      balance: toAmount(signedBalance(value.debit, value.credit, value.account.normalBalance)),
      accountType: value.account.accountType || null,
      accountName: value.account.accountName || null,
    },
  ]));

  const period = serialize(periodTotals);
  const closing = serialize(closingTotals);
  const balance = (code, source = period) =>
    accountingDecimal(String(source[code]?.balance ?? 0), "Account balance");
  const sumBalances = (codes, source) =>
    codes.reduce((sum, code) => addDecimals(sum, balance(code, source)), zero());
  const collaborationFeeRevenue = balance("4300");
  const netRevenue = subtractDecimals(
    addDecimals(balance("4100"), balance("4200"), collaborationFeeRevenue),
    addDecimals(balance("4500"), balance("4600")),
  );
  const totalCogs = subtractDecimals(
    addDecimals(balance("5100"), balance("5200"), balance("5300"), balance("5500")),
    balance("5400"),
  );
  const distributorCounterSaleExpense = balance("6450");
  const totalOperatingExpenses = sumBalances(
    ["6100", "6200", "6300", "6400", "6410", "6420", "6430", "6440", "6450", "6500", "6700"],
    period,
  );
  const depreciationExpense = balance("6600");
  const fixedAssetDisposalLoss = balance("6800");
  const otherIncome = balance("8100");
  const loanInterestExpense = balance("7100");
  const bankCharges = balance("7200");
  const nonOperatingNet = subtractDecimals(
    addDecimals(otherIncome, zero()),
    addDecimals(
      depreciationExpense,
      fixedAssetDisposalLoss,
      loanInterestExpense,
      bankCharges,
    ),
  );
  const grossProfit = subtractDecimals(netRevenue, totalCogs);
  const netProfitBeforeTax = addDecimals(
    subtractDecimals(grossProfit, totalOperatingExpenses),
    nonOperatingNet,
  );
  const outputVat = quantizeNprAmount(vatPeriod.outputVat);
  const inputVat = quantizeNprAmount(vatPeriod.inputVat);
  const carriedForwardInputVat = compareDecimals(openingVat.inputVatCredit, "0") > 0
    ? quantizeNprAmount(openingVat.inputVatCredit)
    : zero();
  const carriedForwardOutputVat = zero();
  const closingBalance = (code) => balance(code, closing);

  const currentAssets = sumBalances(
    ["1110", "1120", "1130", "1140", "1150", "1160", "1165", "1170", "1180", "1190"],
    closing,
  );
  const fixedAssets = sumBalances(["1510", "1520", "1530", "1590"], closing);
  const currentLiabilities = sumBalances(
    ["2110", "2120", "2130", "2140", "2150", "2160", "2170", "2180", "2185", "2186", "2190", "2191"],
    closing,
  );
  const longTermLiabilities = closingBalance("2510");
  const totalAssets = addDecimals(currentAssets, fixedAssets);
  const totalLiabilities = addDecimals(currentLiabilities, longTermLiabilities);

  return {
    basis: "POSTED_JOURNALS",
    period: {
      start: startDate ? new Date(startDate).toISOString() : null,
      end: endDate ? new Date(endDate).toISOString() : null,
    },
    incomeStatement: {
      collaborationFeeRevenue: toAmount(collaborationFeeRevenue),
      netRevenue: toAmount(netRevenue),
      totalCogs: toAmount(totalCogs),
      grossProfit: toAmount(grossProfit),
      totalOperatingExpenses: toAmount(totalOperatingExpenses),
      distributorCounterSaleExpense: toAmount(distributorCounterSaleExpense),
      depreciationExpense: toAmount(depreciationExpense),
      fixedAssetDisposalLoss: toAmount(fixedAssetDisposalLoss),
      otherOperatingExpenses: toAmount(balance("6700")),
      otherIncome: toAmount(otherIncome),
      loanInterestExpense: toAmount(loanInterestExpense),
      bankCharges: toAmount(bankCharges),
      netProfitBeforeTax: toAmount(netProfitBeforeTax),
    },
    vat: {
      outputVat: toAmount(outputVat),
      inputVat: toAmount(inputVat),
      carriedForwardInputVat: toAmount(carriedForwardInputVat),
      carriedForwardOutputVat: toAmount(carriedForwardOutputVat),
      netVatPayable: toAmount(subtractDecimals(
        subtractDecimals(
          subtractDecimals(outputVat, inputVat),
          carriedForwardInputVat,
        ),
        carriedForwardOutputVat,
      )),
    },
    balanceSheet: {
      cash: toAmount(closingBalance("1110")),
      bank: toAmount(closingBalance("1120")),
      accountsReceivable: toAmount(closingBalance("1130")),
      inventory: toAmount(closingBalance("1140")),
      inputVatReceivable: toAmount(closingBalance("1150")),
      vatTaxPrepayments: toAmount(closingBalance("1165")),
      codReceivable: toAmount(closingBalance("1170")),
      distributorCodReceivable: toAmount(closingBalance("1190")),
      gatewayClearing: toAmount(closingBalance("1180")),
      currentAssets: toAmount(currentAssets),
      fixedAssets: toAmount(fixedAssets),
      totalAssets: toAmount(totalAssets),
      accountsPayable: toAmount(closingBalance("2110")),
      outputVatPayable: toAmount(closingBalance("2120")),
      manufacturerPayable: toAmount(closingBalance("2160")),
      marketingPartnerPayable: toAmount(closingBalance("2170")),
      carrierPayable: toAmount(closingBalance("2180")),
      ncmVarianceSuspense: toAmount(closingBalance("2185")),
      ncmExchangeCodClearing: toAmount(closingBalance("2186")),
      distributorPayable: toAmount(closingBalance("2190")),
      currentLiabilities: toAmount(currentLiabilities),
      longTermLiabilities: toAmount(longTermLiabilities),
      totalLiabilities: toAmount(totalLiabilities),
    },
    periodAccounts: period,
    closingAccounts: closing,
  };
};

export const getPostedFinanceSnapshot = async ({ startDate, endDate, client = prisma }) => {
  const lines = await client.journalLine.findMany({
    where: {
      journalEntry: {
        status: "POSTED",
        transactionDate: { lte: endDate },
      },
    },
    select: {
      debit: true,
      credit: true,
      account: {
        select: {
          accountCode: true,
          accountName: true,
          accountType: true,
          normalBalance: true,
        },
      },
      journalEntry: {
        select: {
          transactionDate: true,
          sourceType: true,
          status: true,
        },
      },
    },
  });

  return buildPostedFinanceSnapshot({ lines, startDate, endDate });
};
