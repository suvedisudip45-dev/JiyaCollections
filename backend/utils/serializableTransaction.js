const TRANSIENT_TRANSACTION_CODES = new Set(["P2034", "P1017", "P2024"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Executes a Prisma interactive transaction with Serializable isolation, an extended
 * interactive timeout for multi-step fulfillment writes, and bounded retries for
 * transient deadlocks or dropped idle database connections.
 */
export const runSerializableTransaction = async (
  client,
  execute,
  {
    maxAttempts = 3,
    maxWait = 10_000,
    timeout = 25_000,
    baseDelayMs = 25,
  } = {},
) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.$transaction(execute, {
        isolationLevel: "Serializable",
        maxWait,
        timeout,
      });
    } catch (error) {
      const code = error?.code;
      if (!TRANSIENT_TRANSACTION_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      if (code === "P1017" && typeof client.$connect === "function") {
        await client.$connect().catch(() => {});
      }
      await sleep(baseDelayMs * attempt);
    }
  }
};
