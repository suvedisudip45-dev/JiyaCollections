import assert from "node:assert/strict";
import test from "node:test";
import { accrueClosedDistributorSalary } from "../services/distributorSalaryService.js";

test("closed salary accrual prorates active plan days, uses transactions, and replays idempotently", async () => {
  const plan = {
    id: "plan-1",
    distributorId: "dist-1",
    monthlyAmount: "310.00",
    status: "ACTIVE",
    effectiveFrom: new Date("2026-02-15T00:00:00.000Z"),
    effectiveUntil: new Date("2026-03-15T23:59:59.999Z"),
  };
  const state = {
    earnings: [],
    documents: [],
    journals: [],
    transactionCount: 0,
  };
  const client = {
    $transaction: async (callback) => {
      state.transactionCount += 1;
      return callback(client);
    },
    distributorSalaryPlan: {
      findMany: async () => [plan],
    },
    distributorSalaryEarning: {
      findUnique: async ({ where }) => state.earnings.find((earning) => earning.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }) => {
        const earning = { id: `salary-${state.earnings.length + 1}`, ...data };
        state.earnings.push(earning);
        return earning;
      },
      update: async ({ where, data }) => {
        const earning = state.earnings.find((item) => item.id === where.id);
        Object.assign(earning, data);
        return earning;
      },
    },
    accountingParty: {
      upsert: async () => ({ id: "party-1" }),
    },
    accountingDocument: {
      upsert: async ({ create }) => {
        const document = { id: `document-${state.documents.length + 1}`, ...create };
        state.documents.push(document);
        return document;
      },
    },
  };
  const journalPoster = async (journal) => {
    state.journals.push(journal);
    return { id: `journal-${state.journals.length}` };
  };
  const input = {
    distributorId: "dist-1",
    distributorName: "Distributor One",
    now: new Date("2026-04-10T00:00:00.000Z"),
    client,
    journalPoster,
  };

  const first = await accrueClosedDistributorSalary(input);
  assert.equal(state.transactionCount, 2);
  const replay = await accrueClosedDistributorSalary(input);

  assert.deepEqual(first.map((earning) => earning.amount.toString()), ["155", "150"]);
  assert.deepEqual(replay.map((earning) => earning.id), first.map((earning) => earning.id));
  assert.equal(state.earnings.length, 2);
  assert.equal(state.documents.length, 2);
  assert.equal(state.journals.length, 2);
  assert.equal(state.transactionCount, 4);
  assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_SALARY_EXPENSE");
  assert.equal(state.journals[0].lines[1].mappingKey, "DISTRIBUTOR_PAYABLE");
});
