import test from "node:test";
import assert from "node:assert/strict";
import {
  findDirectIncomeReplay,
  hashDirectIncomeRequest,
  normalizeDirectIncomeIdempotencyKey,
} from "../services/directIncomeIdempotencyService.js";

const payload = { title: "Other receipt", amount: "12.30", actorId: "admin-1" };

test("direct income idempotency keys are bounded and restricted to safe characters", () => {
  assert.equal(normalizeDirectIncomeIdempotencyKey("income-12345"), "income-12345");
  assert.throws(() => normalizeDirectIncomeIdempotencyKey("short"), { code: "INVALID_IDEMPOTENCY_KEY" });
  assert.throws(() => normalizeDirectIncomeIdempotencyKey("income key 123"), { code: "INVALID_IDEMPOTENCY_KEY" });
});

test("direct income replay returns the prior record only when cash and posted journal exist", async () => {
  const idempotencyKey = "income-12345";
  const income = {
    id: "income-1",
    idempotencyKey,
    requestPayloadHash: hashDirectIncomeRequest(payload),
    toAccountId: "treasury-1",
  };
  const client = {
    directIncome: { findUnique: async () => income },
    financialAccount: { findUnique: async () => ({ id: "treasury-1" }) },
    cashTransaction: {
      findUnique: async () => ({ id: "cash-1", referenceId: income.id }),
    },
    journalEntry: {
      findFirst: async () => ({ id: "journal-1", status: "POSTED" }),
    },
  };

  const replay = await findDirectIncomeReplay({
    client,
    idempotencyKey,
    payloadHash: hashDirectIncomeRequest(payload),
  });

  assert.equal(replay.replayed, true);
  assert.equal(replay.income.id, income.id);
  assert.equal(replay.account.id, "treasury-1");
});

test("direct income idempotency rejects changed payloads and incomplete prior postings", async () => {
  const idempotencyKey = "income-12345";
  const income = {
    id: "income-1",
    idempotencyKey,
    requestPayloadHash: hashDirectIncomeRequest(payload),
    toAccountId: "treasury-1",
  };
  const client = {
    directIncome: { findUnique: async () => income },
    financialAccount: { findUnique: async () => ({ id: "treasury-1" }) },
    cashTransaction: { findUnique: async () => null },
    journalEntry: { findFirst: async () => null },
  };

  await assert.rejects(
    findDirectIncomeReplay({
      client,
      idempotencyKey,
      payloadHash: hashDirectIncomeRequest({ ...payload, amount: "15.00" }),
    }),
    { code: "IDEMPOTENCY_KEY_REUSED" },
  );
  await assert.rejects(
    findDirectIncomeReplay({
      client,
      idempotencyKey,
      payloadHash: hashDirectIncomeRequest(payload),
    }),
    { code: "INCOME_REPLAY_INCOMPLETE" },
  );
});
