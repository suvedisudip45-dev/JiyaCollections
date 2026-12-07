import { createHash } from "node:crypto";

const fail = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

export const normalizeDirectIncomeIdempotencyKey = (value) => {
  const key = String(value || "").trim();
  if (!/^[A-Za-z0-9._:-]{8,191}$/.test(key)) {
    throw fail("A valid Idempotency-Key of 8 to 191 characters is required.", 400, "INVALID_IDEMPOTENCY_KEY");
  }
  return key;
};

export const hashDirectIncomeRequest = (payload) => createHash("sha256")
  .update(JSON.stringify(payload))
  .digest("hex");

export const findDirectIncomeReplay = async ({ client, idempotencyKey, payloadHash }) => {
  const income = await client.directIncome.findUnique({ where: { idempotencyKey } });
  if (!income) return null;
  if (income.requestPayloadHash !== payloadHash) {
    throw fail(
      "This Idempotency-Key was already used with different income details.",
      409,
      "IDEMPOTENCY_KEY_REUSED",
    );
  }

  const [account, cashTransaction, journalEntry] = await Promise.all([
    client.financialAccount.findUnique({ where: { id: income.toAccountId } }),
    client.cashTransaction.findUnique({ where: { idempotencyKey: `DIRECT_INCOME:${idempotencyKey}` } }),
    client.journalEntry.findFirst({
      where: { sourceType: "DIRECT_INCOME", sourceId: income.id },
      select: { id: true, status: true },
    }),
  ]);
  if (
    !account
    || !cashTransaction
    || cashTransaction.referenceId !== income.id
    || !journalEntry
    || journalEntry.status !== "POSTED"
  ) {
    throw fail(
      "The prior income request is incomplete in the accounting records and requires reconciliation.",
      409,
      "INCOME_REPLAY_INCOMPLETE",
    );
  }
  return { income, account, replayed: true };
};
