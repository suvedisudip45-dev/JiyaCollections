import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { postDepreciationAccounting } from "./accountingPostingEngine.js";
import {
  getConfiguredNepaliFiscalPeriod,
  getNepaliCalendarYears,
} from "./nepaliFiscalCalendar.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KATHMANDU_TIME_ZONE = "Asia/Kathmandu";
const ROUNDING_MODE = Prisma.Decimal.ROUND_HALF_EVEN;
const dateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: KATHMANDU_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const decimal = (value) => new Prisma.Decimal(String(value ?? 0));
const amountToNumber = (value) => Number(value.toDecimalPlaces(2, ROUNDING_MODE).toFixed(2));
const decimalMin = (left, right) => left.lte(right) ? left : right;
const decimalMax = (left, right) => left.gte(right) ? left : right;
const dateParts = (value) => {
  const parts = Object.fromEntries(dateFormatter.formatToParts(new Date(value)).map(({ type, value: part }) => [type, part]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
};
const dayNumber = ({ year, month, day }) => Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
const dateKey = ({ year, month, day }) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const dateKeyParts = (value) => {
  const [year, month, day] = value.split("-").map(Number);
  return { year, month, day };
};
const addMonthsToDateKey = (value, months) => {
  const { year, month, day } = dateKeyParts(value);
  const monthIndex = year * 12 + month - 1 + months;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonth = (monthIndex % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return dateKey({ year: targetYear, month: targetMonth, day: Math.min(day, lastDay) });
};
const getDaysInYear = (year) =>
  (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS;

const getEligiblePeriod = (asset, periodStart, periodEnd, transactionDate) => {
  const availableDate = dateKey(dateParts(
    asset.availableForUseDate || asset.purchaseDate || transactionDate,
  ));
  const openingDate = dateKey(dateParts(
    asset.depreciationOpeningDate || asset.availableForUseDate || asset.purchaseDate || transactionDate,
  ));
  const serviceStartDate = availableDate > openingDate ? availableDate : openingDate;
  const serviceStartDay = dayNumber(dateKeyParts(serviceStartDate));
  const periodStartDay = dayNumber(dateParts(periodStart));
  const periodEndDayExclusive = dayNumber(dateParts(periodEnd)) + 1;
  const lifeMonths = Math.max(1, Number(asset.usefulLifeMonths || 60));
  const lifeEndDate = addMonthsToDateKey(availableDate, lifeMonths);
  const lifeEndDay = dayNumber(dateKeyParts(lifeEndDate));
  const startDay = Math.max(periodStartDay, serviceStartDay);
  const endDay = Math.min(periodEndDayExclusive, lifeEndDay);
  return {
    availableDate,
    serviceStartDate,
    lifeEndDate,
    lifeDays: Math.max(0, lifeEndDay - dayNumber(dateKeyParts(availableDate))),
    startDay,
    endDay,
    eligibleDays: Math.max(0, endDay - startDay),
  };
};

const annualRateFactor = (openingValue, annualRate, startDay, endDay) => {
  let yearFraction = new Prisma.Decimal(0);
  for (let day = startDay; day < endDay; day += 1) {
    const year = new Date(day * DAY_MS).getUTCFullYear();
    yearFraction = yearFraction.plus(new Prisma.Decimal(1).div(getDaysInYear(year)));
  }
  return openingValue.mul(decimal(annualRate)).div(100).mul(yearFraction);
};

const calculateFinancialDepreciation = (asset, eligible) => {
  const method = asset.bookDepreciationMethod || "STRAIGHT_LINE";
  const openingNetBookValue = decimal(asset.currentBookValue);
  const residualValue = decimal(asset.salvageValue || 0);
  const remainingDepreciableValue = decimalMax(openingNetBookValue.minus(residualValue), new Prisma.Decimal(0));
  if (!eligible.eligibleDays || remainingDepreciableValue.isZero()) {
    return { amount: new Prisma.Decimal(0), method };
  }

  let rawAmount;
  if (method === "STRAIGHT_LINE") {
    if (!eligible.lifeDays) return { amount: new Prisma.Decimal(0), method };
    const depreciableCost = decimalMax(decimal(asset.purchaseCost).minus(residualValue), new Prisma.Decimal(0));
    rawAmount = depreciableCost.mul(eligible.eligibleDays).div(eligible.lifeDays);
  } else if (method === "REDUCING_BALANCE") {
    rawAmount = annualRateFactor(
      openingNetBookValue,
      asset.bookDepreciationRate || 0,
      eligible.startDay,
      eligible.endDay,
    );
  } else {
    const error = new Error(`Unsupported financial depreciation method ${method} for asset ${asset.assetTag}.`);
    error.statusCode = 409;
    error.code = "UNSUPPORTED_BOOK_DEPRECIATION_METHOD";
    throw error;
  }

  if (eligible.endDay === dayNumber(dateKeyParts(eligible.lifeEndDate))) {
    rawAmount = remainingDepreciableValue;
  }
  return {
    amount: decimalMin(rawAmount.toDecimalPlaces(2, ROUNDING_MODE), remainingDepreciableValue),
    method,
  };
};

const calculateTaxDepreciation = (asset, eligible) => {
  const method = asset.depreciationMethod || "WRITTEN_DOWN_VALUE_SLAB";
  const openingNetBookValue = decimal(asset.taxWrittenDownValue ?? asset.currentBookValue);
  if (!eligible.eligibleDays || openingNetBookValue.lte(0)) {
    return { amount: new Prisma.Decimal(0), method };
  }

  let rawAmount;
  if (method === "STRAIGHT_LINE") {
    if (!eligible.lifeDays) return { amount: new Prisma.Decimal(0), method };
    rawAmount = openingNetBookValue.mul(eligible.eligibleDays).div(eligible.lifeDays);
  } else {
    rawAmount = annualRateFactor(
      openingNetBookValue,
      asset.depreciationRate || 0,
      eligible.startDay,
      eligible.endDay,
    );
  }
  return {
    amount: decimalMin(rawAmount.toDecimalPlaces(2, ROUNDING_MODE), openingNetBookValue),
    method,
  };
};

const serializeProposal = (asset, eligible, financial, tax) => {
  const bookOpeningNetValue = decimal(asset.currentBookValue);
  const bookOpeningAccumulated = decimal(asset.accumulatedDepreciation || 0);
  const bookClosingNetValue = bookOpeningNetValue.minus(financial.amount);
  const bookClosingAccumulated = bookOpeningAccumulated.plus(financial.amount);
  const taxOpeningNetValue = decimal(asset.taxWrittenDownValue ?? asset.currentBookValue);
  const taxOpeningAccumulated = decimal(asset.taxAccumulatedDepreciation ?? asset.accumulatedDepreciation ?? 0);
  const taxClosingNetValue = taxOpeningNetValue.minus(tax.amount);
  const taxClosingAccumulated = taxOpeningAccumulated.plus(tax.amount);
  return {
    fixedAssetId: asset.id,
    assetTag: asset.assetTag,
    assetName: asset.assetName,
    availableForUseDate: eligible.availableDate,
    depreciationDays: eligible.eligibleDays,
    financial: {
      method: financial.method,
      openingCostBasis: amountToNumber(decimal(asset.purchaseCost)),
      openingAccumulatedDepreciation: amountToNumber(bookOpeningAccumulated),
      openingNetBookValue: amountToNumber(bookOpeningNetValue),
      depreciationAmount: amountToNumber(financial.amount),
      closingAccumulatedDepreciation: amountToNumber(bookClosingAccumulated),
      closingNetBookValue: amountToNumber(bookClosingNetValue),
      usefulLifeMonths: Math.max(1, Number(asset.usefulLifeMonths || 60)),
      residualValue: amountToNumber(decimal(asset.salvageValue || 0)),
      rate: financial.method === "REDUCING_BALANCE"
        ? Number(asset.bookDepreciationRate || 0)
        : null,
    },
    tax: {
      method: tax.method,
      openingCostBasis: amountToNumber(decimal(asset.purchaseCost)),
      openingAccumulatedDepreciation: amountToNumber(taxOpeningAccumulated),
      openingNetBookValue: amountToNumber(taxOpeningNetValue),
      depreciationAmount: amountToNumber(tax.amount),
      closingAccumulatedDepreciation: amountToNumber(taxClosingAccumulated),
      closingNetBookValue: amountToNumber(taxClosingNetValue),
      rate: Number(asset.depreciationRate || 0),
    },
  };
};

export const buildFixedAssetDepreciationProposal = ({
  assets = [],
  periodName,
  periodStart,
  periodEnd,
  transactionDate = new Date(),
} = {}) => {
  let financialTotal = new Prisma.Decimal(0);
  let taxTotal = new Prisma.Decimal(0);
  const entries = assets
    .filter((asset) => asset.status === "ACTIVE")
    .map((asset) => {
      const eligible = getEligiblePeriod(asset, periodStart, periodEnd, transactionDate);
      const financial = calculateFinancialDepreciation(asset, eligible);
      const tax = calculateTaxDepreciation(asset, eligible);
      const entry = serializeProposal(asset, eligible, financial, tax);
      financialTotal = financialTotal.plus(decimal(entry.financial.depreciationAmount));
      taxTotal = taxTotal.plus(decimal(entry.tax.depreciationAmount));
      return entry;
    })
    .filter((entry) => entry.financial.depreciationAmount > 0 || entry.tax.depreciationAmount > 0)
    .sort((left, right) => left.assetTag.localeCompare(right.assetTag));

  const proposalHash = createHash("sha256").update(JSON.stringify({
    periodName,
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    entries,
  })).digest("hex");

  return {
    periodName,
    periodStart,
    periodEnd,
    entries,
    financialDepreciationTotal: amountToNumber(financialTotal),
    taxDepreciationTotal: amountToNumber(taxTotal),
    previewHash: proposalHash,
  };
};

const getDepreciationPeriod = async (client, transactionDate) => {
  const calendars = await getNepaliCalendarYears(client);
  return getConfiguredNepaliFiscalPeriod(transactionDate, calendars);
};

const getExistingPeriodResult = async (tx, period, idempotencyKey) => {
  const existingRun = await tx.fixedAssetDepreciationRun.findUnique({
    where: { periodName: period.periodName },
    include: { journalEntry: true },
  });
  if (existingRun) {
    return {
      alreadyProcessed: true,
      periodName: period.periodName,
      financialDepreciationTotal: Number(existingRun.financialDepreciationTotal),
      taxDepreciationTotal: Number(existingRun.taxDepreciationTotal),
      journalEntry: existingRun.journalEntry,
      run: existingRun,
    };
  }

  const existingEntry = await tx.journalEntry.findUnique({ where: { idempotencyKey } })
    || await tx.journalEntry.findFirst({
      where: {
        sourceType: "ASSET_DEPRECIATION",
        transactionDate: { gte: period.periodStart, lte: period.periodEnd },
      },
    });
  if (!existingEntry) return null;
  if (existingEntry.status !== "POSTED") {
    const error = new Error(`A non-posted depreciation journal already exists for ${period.periodName}. Finance review is required.`);
    error.statusCode = 409;
    error.code = "DEPRECIATION_PERIOD_JOURNAL_CONFLICT";
    throw error;
  }
  return {
    alreadyProcessed: true,
    legacyJournal: true,
    periodName: period.periodName,
    financialDepreciationTotal: Number(existingEntry.totalDebit || 0),
    taxDepreciationTotal: 0,
    journalEntry: existingEntry,
    run: null,
  };
};

export const getFixedAssetDepreciationPreview = async ({
  client = prisma,
  transactionDate = new Date(),
} = {}) => {
  const period = await getDepreciationPeriod(client, transactionDate);
  const existing = await getExistingPeriodResult(
    client,
    period,
    `ASSET_DEPRECIATION:${period.periodName}`,
  );
  if (existing) return { ...existing, periodStart: period.periodStart, periodEnd: period.periodEnd, entries: [] };

  const assets = await client.fixedAsset.findMany({
    where: { status: "ACTIVE" },
    orderBy: { assetTag: "asc" },
  });
  return {
    alreadyProcessed: false,
    ...buildFixedAssetDepreciationProposal({
      assets,
      periodName: period.periodName,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      transactionDate,
    }),
  };
};

const createLedgerEntry = (assetId, runId, period, bookType, entry, depreciationAmount, depreciationDays) => ({
  fixedAssetId: assetId,
  runId,
  periodName: period.periodName,
  periodStart: period.periodStart,
  periodEnd: period.periodEnd,
  entryType: "DEPRECIATION",
  bookType,
  openingCostBasis: entry.openingCostBasis,
  openingAccumulatedDepreciation: entry.openingAccumulatedDepreciation,
  openingNetBookValue: entry.openingNetBookValue,
  depreciationAmount,
  closingAccumulatedDepreciation: entry.closingAccumulatedDepreciation,
  closingNetBookValue: entry.closingNetBookValue,
  methodSnapshot: entry.method,
  rateSnapshot: entry.rate,
  usefulLifeMonthsSnapshot: entry.usefulLifeMonths || null,
  residualValueSnapshot: entry.residualValue,
  depreciationDays,
});

export const runFixedAssetDepreciationBatch = async ({
  client = prisma,
  transactionDate = new Date(),
  previewHash,
  createdByAccountId = null,
  postAccounting = postDepreciationAccounting,
} = {}) => {
  if (typeof previewHash !== "string" || !/^[a-f0-9]{64}$/i.test(previewHash)) {
    const error = new Error("A current depreciation preview is required before posting.");
    error.statusCode = 400;
    error.code = "DEPRECIATION_PREVIEW_REQUIRED";
    throw error;
  }

  return client.$transaction(async (tx) => {
    const period = await getDepreciationPeriod(tx, transactionDate);
    const idempotencyKey = `ASSET_DEPRECIATION:${period.periodName}`;
    const existing = await getExistingPeriodResult(tx, period, idempotencyKey);
    if (existing) return existing;

    const assets = await tx.fixedAsset.findMany({
      where: { status: "ACTIVE" },
      orderBy: { assetTag: "asc" },
    });
    const proposal = buildFixedAssetDepreciationProposal({
      assets,
      periodName: period.periodName,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      transactionDate,
    });
    if (proposal.previewHash !== previewHash) {
      const error = new Error("Asset balances or depreciation settings changed after preview. Refresh and review the updated proposal.");
      error.statusCode = 409;
      error.code = "DEPRECIATION_PREVIEW_STALE";
      throw error;
    }

    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const financialEntries = proposal.entries.filter((entry) => entry.financial.depreciationAmount > 0);
    for (const entry of proposal.entries) {
      const asset = assetsById.get(entry.fixedAssetId);
      if (!asset) {
        const error = new Error(`Asset ${entry.assetTag} is no longer available for depreciation.`);
        error.statusCode = 409;
        error.code = "FIXED_ASSET_BALANCE_CONFLICT";
        throw error;
      }
      const updateResult = await tx.fixedAsset.updateMany({
        where: {
          id: asset.id,
          status: "ACTIVE",
          currentBookValue: asset.currentBookValue,
          accumulatedDepreciation: asset.accumulatedDepreciation,
          taxWrittenDownValue: asset.taxWrittenDownValue,
          taxAccumulatedDepreciation: asset.taxAccumulatedDepreciation,
        },
        data: {
          currentBookValue: entry.financial.closingNetBookValue,
          accumulatedDepreciation: entry.financial.closingAccumulatedDepreciation,
          taxWrittenDownValue: entry.tax.closingNetBookValue,
          taxAccumulatedDepreciation: entry.tax.closingAccumulatedDepreciation,
        },
      });
      if (updateResult.count !== 1) {
        const error = new Error(`Asset ${entry.assetTag} changed during depreciation. Refresh and retry.`);
        error.statusCode = 409;
        error.code = "FIXED_ASSET_BALANCE_CONFLICT";
        throw error;
      }
    }

    let journalEntry = null;
    if (proposal.financialDepreciationTotal > 0) {
      journalEntry = await postAccounting({
        totalDepreciation: proposal.financialDepreciationTotal,
        count: financialEntries.length,
        assetEntries: financialEntries.map((entry) => ({
          assetId: entry.fixedAssetId,
          assetTag: entry.assetTag,
          assetName: entry.assetName,
          depreciationAmount: entry.financial.depreciationAmount,
        })),
        date: transactionDate,
        periodName: period.periodName,
        idempotencyKey,
        sourceId: `DEP-${period.periodName}`,
        client: tx,
        throwOnError: true,
      });
      if (!journalEntry) {
        throw new Error(`Depreciation journal for ${period.periodName} was not created.`);
      }
    }

    const run = await tx.fixedAssetDepreciationRun.create({
      data: {
        periodName: period.periodName,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        status: journalEntry ? "POSTED" : "COMPLETED",
        financialDepreciationTotal: proposal.financialDepreciationTotal,
        taxDepreciationTotal: proposal.taxDepreciationTotal,
        journalEntryId: journalEntry?.id || null,
        previewHash: proposal.previewHash,
        createdByAccountId,
      },
    });
    const ledgerEntries = proposal.entries.flatMap((entry) => {
      const rows = [];
      if (entry.financial.depreciationAmount > 0) {
        rows.push(createLedgerEntry(
          entry.fixedAssetId,
          run.id,
          period,
          "FINANCIAL",
          entry.financial,
          entry.financial.depreciationAmount,
          entry.depreciationDays,
        ));
      }
      if (entry.tax.depreciationAmount > 0) {
        rows.push(createLedgerEntry(
          entry.fixedAssetId,
          run.id,
          period,
          "TAX",
          entry.tax,
          entry.tax.depreciationAmount,
          entry.depreciationDays,
        ));
      }
      return rows;
    });
    if (ledgerEntries.length) {
      await tx.fixedAssetDepreciationEntry.createMany({ data: ledgerEntries });
    }

    return {
      alreadyProcessed: false,
      periodName: period.periodName,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      count: financialEntries.length,
      financialDepreciationTotal: proposal.financialDepreciationTotal,
      taxDepreciationTotal: proposal.taxDepreciationTotal,
      totalDepreciated: proposal.financialDepreciationTotal,
      journalEntry,
      run,
      entries: proposal.entries,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
};
