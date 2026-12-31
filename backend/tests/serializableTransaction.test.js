import assert from "node:assert/strict";
import test from "node:test";
import { runSerializableTransaction } from "../utils/serializableTransaction.js";

test("runSerializableTransaction retries transient P2034 deadlocks and P1017 reconnects", async () => {
  let attempts = 0;
  let reconnected = 0;
  let observedOptions = null;

  const client = {
    $connect: async () => {
      reconnected += 1;
    },
    $transaction: async (execute, options) => {
      observedOptions = options;
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("Serialization failure"), { code: "P2034" });
      }
      if (attempts === 2) {
        throw Object.assign(new Error("Server closed connection"), { code: "P1017" });
      }
      return execute({});
    },
  };

  const result = await runSerializableTransaction(client, async () => ({ ok: true }), {
    baseDelayMs: 1,
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(attempts, 3);
  assert.equal(reconnected, 1);
  assert.deepEqual(observedOptions, {
    isolationLevel: "Serializable",
    maxWait: 10_000,
    timeout: 25_000,
  });
});

test("runSerializableTransaction does not retry non-transient errors such as P2002", async () => {
  let attempts = 0;
  const client = {
    $transaction: async () => {
      attempts += 1;
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    },
  };

  await assert.rejects(
    () => runSerializableTransaction(client, async () => ({}), { baseDelayMs: 1 }),
    { code: "P2002" },
  );
  assert.equal(attempts, 1);
});
