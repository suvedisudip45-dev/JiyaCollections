import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFixedAssetDepreciationProposal,
  getFixedAssetDepreciationPreview,
  runFixedAssetDepreciationBatch,
} from "../services/fixedAssetDepreciationService.js";

const kathmanduDate = (date, time = "00:00:00") => new Date(`${date}T${time}+05:45`);

const asset = {
  id: "asset-1",
  assetTag: "AST-1",
  assetName: "Computer",
  category: "COMPUTERS_IT",
  status: "ACTIVE",
  purchaseDate: kathmanduDate("2026-01-01"),
  availableForUseDate: kathmanduDate("2026-01-01"),
  depreciationOpeningDate: kathmanduDate("2026-01-01"),
  depreciationMethod: "WRITTEN_DOWN_VALUE_SLAB",
  depreciationRate: 12,
  bookDepreciationMethod: "STRAIGHT_LINE",
  bookDepreciationRate: 25,
  currentBookValue: 1200,
  accumulatedDepreciation: 0,
  taxWrittenDownValue: 1000,
  taxAccumulatedDepreciation: 200,
  salvageValue: 0,
  purchaseCost: 1200,
  usefulLifeMonths: 60,
};

const createHarness = (initialAssets = []) => {
  const state = {
    assets: structuredClone(initialAssets),
    runs: [],
    entries: [],
    journals: [],
    transactionOptions: null,
  };

  const createModels = (localState) => ({
    nepaliCalendarYear: {
      findMany: async () => [],
    },
    fixedAsset: {
      findMany: async ({ where }) => localState.assets
        .filter((record) => !where?.status || record.status === where.status)
        .sort((left, right) => left.assetTag.localeCompare(right.assetTag)),
      updateMany: async ({ where, data }) => {
        const record = localState.assets.find((candidate) =>
          Object.entries(where).every(([key, value]) => candidate[key] === value)
        );
        if (!record) return { count: 0 };
        Object.assign(record, data);
        return { count: 1 };
      },
    },
    fixedAssetDepreciationRun: {
      findUnique: async ({ where }) => {
        const run = localState.runs.find((candidate) => candidate.periodName === where.periodName);
        if (!run) return null;
        return {
          ...run,
          journalEntry: localState.journals.find((journal) => journal.id === run.journalEntryId) || null,
        };
      },
      create: async ({ data }) => {
        const run = { id: `run-${localState.runs.length + 1}`, ...data };
        localState.runs.push(run);
        return run;
      },
    },
    fixedAssetDepreciationEntry: {
      createMany: async ({ data }) => {
        localState.entries.push(...data.map((entry) => ({ id: `entry-${localState.entries.length + 1}`, ...entry })));
        return { count: data.length };
      },
    },
    journalEntry: {
      findUnique: async ({ where }) => localState.journals.find((entry) =>
        entry.idempotencyKey === where.idempotencyKey
      ) || null,
      findFirst: async ({ where }) => localState.journals.find((entry) =>
        entry.sourceType === where.sourceType &&
        entry.transactionDate >= where.transactionDate.gte &&
        entry.transactionDate <= where.transactionDate.lte
      ) || null,
      create: async ({ data }) => {
        localState.journals.push(data);
        return data;
      },
    },
  });

  const client = {
    ...createModels(state),
    async $transaction(callback, options) {
      state.transactionOptions = options;
      const localState = structuredClone({
        assets: state.assets,
        runs: state.runs,
        entries: state.entries,
        journals: state.journals,
      });
      const result = await callback(createModels(localState));
      Object.assign(state, localState);
      return result;
    },
  };

  return { client, state };
};

test("proposal prorates financial depreciation daily and keeps the tax estimate separate", () => {
  const proposal = buildFixedAssetDepreciationProposal({
    assets: [{
      ...asset,
      availableForUseDate: kathmanduDate("2024-02-15"),
      depreciationOpeningDate: kathmanduDate("2024-02-15"),
      purchaseDate: kathmanduDate("2024-02-15"),
      currentBookValue: 1000,
      accumulatedDepreciation: 0,
      purchaseCost: 1000,
      salvageValue: 100,
      taxWrittenDownValue: 500,
      taxAccumulatedDepreciation: 500,
      depreciationRate: 12,
      usefulLifeMonths: 12,
    }],
    periodName: "2080-11",
    periodStart: kathmanduDate("2024-02-01"),
    periodEnd: kathmanduDate("2024-02-29", "23:59:59"),
  });

  assert.equal(proposal.entries.length, 1);
  assert.equal(proposal.entries[0].depreciationDays, 15);
  assert.equal(proposal.entries[0].financial.depreciationAmount, 36.89);
  assert.equal(proposal.entries[0].tax.depreciationAmount, 2.46);
  assert.equal(proposal.entries[0].financial.closingNetBookValue, 963.11);
  assert.equal(proposal.entries[0].tax.closingNetBookValue, 497.54);
});

test("legacy opening balances do not reset the original useful-life end date", () => {
  const proposal = buildFixedAssetDepreciationProposal({
    assets: [{
      ...asset,
      availableForUseDate: kathmanduDate("2020-01-01"),
      depreciationOpeningDate: kathmanduDate("2026-01-01"),
      purchaseDate: kathmanduDate("2020-01-01"),
      usefulLifeMonths: 12,
    }],
    periodName: "2082-11",
    periodStart: kathmanduDate("2026-02-01"),
    periodEnd: kathmanduDate("2026-02-28", "23:59:59"),
  });

  assert.equal(proposal.entries.length, 0);
  assert.equal(proposal.financialDepreciationTotal, 0);
  assert.equal(proposal.taxDepreciationTotal, 0);
});

test("fresh preview is required and a period posts both books only once", async () => {
  const { client, state } = createHarness([asset]);
  const transactionDate = kathmanduDate("2026-11-15", "12:00:00");
  const preview = await getFixedAssetDepreciationPreview({ client, transactionDate });
  let postedInput;
  const postAccounting = async (input) => {
    postedInput = input;
    return input.client.journalEntry.create({
      data: {
        id: "journal-1",
        status: "POSTED",
        sourceType: "ASSET_DEPRECIATION",
        sourceId: input.sourceId,
        idempotencyKey: input.idempotencyKey,
        transactionDate: input.date,
        totalDebit: input.totalDepreciation,
      },
    });
  };

  await assert.rejects(runFixedAssetDepreciationBatch({
    client,
    transactionDate,
    postAccounting,
  }), { code: "DEPRECIATION_PREVIEW_REQUIRED" });

  const result = await runFixedAssetDepreciationBatch({
    client,
    transactionDate,
    previewHash: preview.previewHash,
    createdByAccountId: "admin-1",
    postAccounting,
  });

  assert.equal(result.alreadyProcessed, false);
  assert.equal(result.financialDepreciationTotal, preview.financialDepreciationTotal);
  assert.equal(result.taxDepreciationTotal, preview.taxDepreciationTotal);
  assert.equal(result.count, 1);
  assert.equal(postedInput.assetEntries[0].assetId, asset.id);
  assert.equal(state.assets[0].currentBookValue, preview.entries[0].financial.closingNetBookValue);
  assert.equal(state.assets[0].taxWrittenDownValue, preview.entries[0].tax.closingNetBookValue);
  assert.equal(state.entries.length, 2);
  assert.deepEqual(new Set(state.entries.map((entry) => entry.bookType)), new Set(["FINANCIAL", "TAX"]));
  assert.equal(state.entries.every((entry) => entry.depreciationDays > 0), true);
  assert.equal(state.runs[0].createdByAccountId, "admin-1");
  assert.equal(state.transactionOptions.isolationLevel, "Serializable");

  const retry = await runFixedAssetDepreciationBatch({
    client,
    transactionDate,
    previewHash: preview.previewHash,
    postAccounting,
  });
  assert.equal(retry.alreadyProcessed, true);
  assert.equal(state.runs.length, 1);
  assert.equal(state.journals.length, 1);
});

test("posting rejects a preview when asset book balances changed", async () => {
  const { client, state } = createHarness([asset]);
  const transactionDate = kathmanduDate("2026-11-15", "12:00:00");
  const preview = await getFixedAssetDepreciationPreview({ client, transactionDate });
  state.assets[0].currentBookValue += 50;

  await assert.rejects(runFixedAssetDepreciationBatch({
    client,
    transactionDate,
    previewHash: preview.previewHash,
    postAccounting: async () => {
      assert.fail("Accounting should not be posted for a stale preview.");
    },
  }), { code: "DEPRECIATION_PREVIEW_STALE" });

  assert.equal(state.runs.length, 0);
  assert.equal(state.entries.length, 0);
});
