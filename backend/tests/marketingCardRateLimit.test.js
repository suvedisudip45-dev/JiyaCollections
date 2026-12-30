import assert from "node:assert/strict";
import test from "node:test";
import { createMarketingCardRateLimiter } from "../middleware/marketingCardRateLimit.js";

const invoke = (middleware, req) => new Promise((resolve) => {
  const result = { statusCode: 200, headers: {}, body: null };
  const response = {
    set(name, value) { result.headers[name] = value; return this; },
    status(code) { result.statusCode = code; return this; },
    json(body) { result.body = body; resolve(result); return body; },
  };
  middleware(req, response, () => resolve({ ...result, nextCalled: true }));
});

const request = (userId = "customer-1") => ({ userId, ip: "203.0.113.10" });

test("marketing card rate limits are shared across middleware instances in production", async () => {
  const counts = new Map();
  const sharedStore = {
    async consume(bucket, key) {
      const storeKey = `${bucket}:${key}`;
      const count = counts.get(storeKey) || 0;
      if (count >= 1) return 60;
      counts.set(storeKey, count + 1);
      return 0;
    },
  };
  const firstLimiter = createMarketingCardRateLimiter({ sharedStore, isProduction: true });
  const secondLimiter = createMarketingCardRateLimiter({ sharedStore, isProduction: true });

  const allowed = await invoke(firstLimiter("link"), request());
  const denied = await invoke(secondLimiter("link"), request());

  assert.equal(allowed.nextCalled, true);
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.headers["Retry-After"], "60");
  assert.equal(denied.body.code, "MARKETING_CARD_RATE_LIMITED");
});

test("production marketing card rate limits fail closed without shared storage", async () => {
  const limiter = createMarketingCardRateLimiter({
    sharedStore: { consume: async () => null },
    isProduction: true,
  });

  const result = await invoke(limiter("scan"), request());

  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, "MARKETING_CARD_RATE_LIMIT_UNAVAILABLE");
});

test("production marketing card rate limits fail closed on Redis errors", async () => {
  const limiter = createMarketingCardRateLimiter({
    sharedStore: { consume: async () => { throw new Error("Redis unavailable"); } },
    isProduction: true,
  });

  const result = await invoke(limiter("redeem"), request());

  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, "MARKETING_CARD_RATE_LIMIT_UNAVAILABLE");
});
