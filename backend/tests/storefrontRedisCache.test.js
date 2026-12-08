import test from "node:test";
import assert from "node:assert/strict";
import {
  createStorefrontRedisCache,
  shouldInvalidateStorefrontCache,
} from "../services/storefrontRedisCache.js";

class FakeRedisClient {
  constructor({ isReady = true } = {}) {
    this.isReady = isReady;
    this.isOpen = isReady;
    this.values = new Map();
    this.sortedSets = new Map();
    this.setOptions = [];
  }

  async get(key) {
    return this.values.get(key) ?? null;
  }

  async set(key, value, options) {
    this.values.set(key, value);
    this.setOptions.push(options);
    return "OK";
  }

  async incr(key) {
    const value = Number(this.values.get(key) || 0) + 1;
    this.values.set(key, String(value));
    return value;
  }

  async expire() {
    return 1;
  }

  async eval(_script, options) {
    const [generationKey, revisionKey, lruKey] = options.keys;
    const [
      expectedGeneration,
      expectedRevision,
      keyPrefix,
      value,
      ttl,
      score,
    ] = options.arguments;
    if ((this.values.get(generationKey) || "0") !== expectedGeneration) return 0;
    if ((this.values.get(revisionKey) || "0") !== expectedRevision) return 0;
    const revision = await this.incr(revisionKey);
    await this.expire(revisionKey, Number(ttl));
    const key = `${keyPrefix}${revision}`;
    await this.set(key, value, { EX: Number(ttl) });
    await this.zAdd(lruKey, [{ score: Number(score), value: key }]);
    return revision;
  }

  async del(key) {
    this.values.delete(key);
    return 1;
  }

  async zAdd(key, entries) {
    const sortedSet = this.sortedSets.get(key) || new Map();
    for (const entry of entries) sortedSet.set(entry.value, entry.score);
    this.sortedSets.set(key, sortedSet);
    return entries.length;
  }

  async zCard(key) {
    return this.sortedSets.get(key)?.size || 0;
  }

  async zRange(key, start, stop) {
    const entries = [...(this.sortedSets.get(key) || new Map()).entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([value]) => value);
    return entries.slice(start, stop + 1);
  }

  async zRem(key, value) {
    return this.sortedSets.get(key)?.delete(value) ? 1 : 0;
  }
}

const quietLogger = { warn() {} };
const waitForCacheWrite = async (client, expectedEntries = 1) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const writtenEntries = [...client.values.keys()].filter((key) => key.includes(":data:"));
    if (writtenEntries.length >= expectedEntries) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail("Storefront cache entry was not written.");
};

const callMiddleware = (middleware, {
  method = "GET",
  path = "/api/product/list",
  query = {},
  body = {},
  role,
  handler,
}) => new Promise((resolve, reject) => {
  const req = {
    method,
    path,
    baseUrl: "",
    query,
    body,
    ...(role ? { auth: { role } } : {}),
  };
  const res = {
    statusCode: 200,
    json(value) {
      resolve(value);
      return res;
    },
  };
  try {
    middleware(req, res, () => handler(req, res));
  } catch (error) {
    reject(error);
  }
});

test("caches public responses and isolates query variants", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });
  const middleware = cache.middleware("product-list");
  let handlerCalls = 0;
  const handler = (_req, res) => res.json({ success: true, call: ++handlerCalls });

  assert.deepEqual(await callMiddleware(middleware, { query: { province: "Bagmati" }, handler }), {
    success: true,
    call: 1,
  });
  await waitForCacheWrite(client);
  assert.deepEqual(await callMiddleware(middleware, { query: { province: "Bagmati" }, handler }), {
    success: true,
    call: 1,
  });
  assert.deepEqual(await callMiddleware(middleware, { query: { province: "Koshi" }, handler }), {
    success: true,
    call: 2,
  });
  assert.equal(handlerCalls, 2);
});

test("isolates parameterized cached requests by location, branch, and requested items", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });
  const middleware = cache.middleware("parameterized-location-request", { ttlSeconds: 30 });
  let handlerCalls = 0;
  const handler = (req, res) => res.json({
    success: true,
    call: ++handlerCalls,
    location: req.body.province,
  });
  const baseRequest = {
    method: "POST",
    path: "/api/product/resolve-prices",
    body: {
      province: "Bagmati",
      district: "Kathmandu",
      ncmBranch: "KTM",
      items: [{ productId: "p1", size: "M", color: "Black", quantity: 1 }],
    },
    handler,
  };

  assert.deepEqual(await callMiddleware(middleware, baseRequest), {
    success: true,
    call: 1,
    location: "Bagmati",
  });
  await waitForCacheWrite(client);
  assert.deepEqual(await callMiddleware(middleware, baseRequest), {
    success: true,
    call: 1,
    location: "Bagmati",
  });
  await cache.invalidate();
  assert.deepEqual(await callMiddleware(middleware, baseRequest), {
    success: true,
    call: 2,
    location: "Bagmati",
  });
  assert.deepEqual(await callMiddleware(middleware, {
    ...baseRequest,
    body: { ...baseRequest.body, district: "Lalitpur" },
  }), {
    success: true,
    call: 3,
    location: "Bagmati",
  });
  assert.deepEqual(await callMiddleware(middleware, {
    ...baseRequest,
    body: { ...baseRequest.body, ncmBranch: "PKR" },
  }), {
    success: true,
    call: 4,
    location: "Bagmati",
  });
  assert.deepEqual(await callMiddleware(middleware, {
    ...baseRequest,
    body: {
      ...baseRequest.body,
      items: [{ ...baseRequest.body.items[0], quantity: 2 }],
    },
  }), {
    success: true,
    call: 5,
    location: "Bagmati",
  });
  assert.equal(handlerCalls, 5);
  await waitForCacheWrite(client, 5);
  assert.deepEqual(client.setOptions.map(({ EX }) => EX), [30, 30, 30, 30, 30]);
});

test("invalidates cached responses and bypasses privileged projections", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });
  const middleware = cache.middleware("product-single");
  let handlerCalls = 0;
  const handler = (_req, res) => res.json({ success: true, call: ++handlerCalls });
  const request = { method: "POST", path: "/api/product/single", body: { productId: "p1" }, handler };

  await callMiddleware(middleware, request);
  await waitForCacheWrite(client);
  await cache.invalidate();
  assert.deepEqual(await callMiddleware(middleware, request), { success: true, call: 2 });
  assert.deepEqual(await callMiddleware(middleware, { ...request, role: "ADMIN" }), { success: true, call: 3 });
  assert.deepEqual(await callMiddleware(middleware, { ...request, role: "ADMIN" }), { success: true, call: 4 });
});

test("respects compressed-value and entry TTL bounds", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({
    client,
    ttlSeconds: 180,
    maxEntryBytes: 1,
    log: quietLogger,
  });
  const snapshot = await cache.prepareKey("bounded", {
    method: "GET",
    path: "/api/storefront-content",
    query: {},
  });

  assert.equal(await cache.set(snapshot, { success: true, content: "value" }, 30), false);
  assert.equal(client.setOptions.length, 0);

  const boundedCache = createStorefrontRedisCache({
    client,
    ttlSeconds: 180,
    maxEntryBytes: 128 * 1024,
    log: quietLogger,
  });
  const boundedSnapshot = await boundedCache.prepareKey("bounded", {
    method: "GET",
    path: "/api/storefront-content",
    query: {},
  });
  assert.equal(await boundedCache.set(boundedSnapshot, { success: true }, 30), true);
  assert.deepEqual(client.setOptions[0], { EX: 30 });
});

test("evicts least-recently-used entries above the configured count", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({
    client,
    maxEntries: 1,
    log: quietLogger,
  });
  const first = await cache.prepareKey("bounded", {
    method: "GET",
    path: "/first",
    query: {},
  });
  const second = await cache.prepareKey("bounded", {
    method: "GET",
    path: "/second",
    query: {},
  });

  await cache.set(first, { success: true, id: "first" });
  await cache.set(second, { success: true, id: "second" });

  assert.equal(client.values.has(first.key), false);
  assert.equal(client.values.has(second.key), true);
  assert.equal(await client.zCard("jiya:storefront:v1:lru"), 1);
});

test("falls back to the handler when Redis is unavailable", async () => {
  const cache = createStorefrontRedisCache({
    client: new FakeRedisClient({ isReady: false }),
    log: quietLogger,
  });
  let handlerCalls = 0;
  const response = await callMiddleware(cache.middleware("product-list"), {
    handler: (_req, res) => res.json({ success: true, call: ++handlerCalls }),
  });

  assert.deepEqual(response, { success: true, call: 1 });
  assert.equal(handlerCalls, 1);
  assert.equal(await cache.invalidate(), false);
  assert.equal(await cache.getCustomerCart("customer-1"), null);
  assert.equal(await cache.invalidateCustomerCart("customer-1"), false);
});

test("caches logged-in carts privately with a 72-hour TTL and per-user revisions", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });

  const firstUserSnapshot = await cache.getCustomerCart("customer-1");
  assert.equal(firstUserSnapshot.hit, false);
  assert.equal(await cache.setCustomerCart(
    "customer-1",
    { productA: { "M-Black": 1 } },
    firstUserSnapshot.version,
  ), true);
  const secondUserSnapshot = await cache.getCustomerCart("customer-2");
  assert.equal(await cache.setCustomerCart(
    "customer-2",
    { productB: { "S-White": 2 } },
    secondUserSnapshot.version,
  ), true);
  const firstUserCart = await cache.getCustomerCart("customer-1");
  assert.equal(firstUserCart.hit, true);
  assert.deepEqual(firstUserCart.cartData, {
    productA: { "M-Black": 1 },
  });
  const secondUserCart = await cache.getCustomerCart("customer-2");
  assert.deepEqual(secondUserCart.cartData, {
    productB: { "S-White": 2 },
  });

  assert.equal(await cache.setCustomerCart(
    "customer-1",
    { productA: { "M-Black": 3 } },
    firstUserCart.version,
  ), true);
  assert.deepEqual((await cache.getCustomerCart("customer-1")).cartData, {
    productA: { "M-Black": 3 },
  });
  assert.deepEqual((await cache.getCustomerCart("customer-2")).cartData, {
    productB: { "S-White": 2 },
  });
  assert.deepEqual(client.setOptions, [
    { EX: 3 * 24 * 60 * 60 },
    { EX: 3 * 24 * 60 * 60 },
    { EX: 3 * 24 * 60 * 60 },
  ]);
  assert.equal([...client.values.keys()].some((key) => key.includes("customer-1")), false);
});

test("invalidates cached customer carts when product visibility changes", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });

  const snapshot = await cache.getCustomerCart("customer-1");
  await cache.setCustomerCart("customer-1", { removedProduct: { "M-Black": 1 } }, snapshot.version);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, true);

  assert.equal(await cache.invalidateAllCustomerCarts(), true);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, false);
});

test("invalidates only the changed customer's cached cart", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });

  const firstUserSnapshot = await cache.getCustomerCart("customer-1");
  const secondUserSnapshot = await cache.getCustomerCart("customer-2");
  await cache.setCustomerCart("customer-1", { productA: { "M-Black": 1 } }, firstUserSnapshot.version);
  await cache.setCustomerCart("customer-2", { productB: { "S-White": 2 } }, secondUserSnapshot.version);
  assert.equal(await cache.invalidateCustomerCart("customer-1"), true);

  assert.equal((await cache.getCustomerCart("customer-1")).hit, false);
  assert.deepEqual((await cache.getCustomerCart("customer-2")).cartData, {
    productB: { "S-White": 2 },
  });
});

test("does not cache a cart read against an obsolete mutation revision", async () => {
  const client = new FakeRedisClient();
  const cache = createStorefrontRedisCache({ client, log: quietLogger });
  const staleSnapshot = await cache.getCustomerCart("customer-1");

  assert.equal(await cache.invalidateCustomerCart("customer-1"), true);
  assert.equal(await cache.setCustomerCart(
    "customer-1",
    { oldProduct: { "M-Black": 1 } },
    staleSnapshot.version,
  ), false);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, false);
});

test("invalidates only catalog-affecting writes", () => {
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/product/single"), false);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/product/resolve-prices"), false);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/review/status/p1"), false);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/shipping/calculate"), false);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/product/update"), true);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/admin/location-discounts"), true);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/manufacturer/admin/branches/sync"), true);
  assert.equal(shouldInvalidateStorefrontCache("PATCH", "/api/features"), true);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/shipping/update"), true);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/stock-transfers/receipt"), true);
  assert.equal(shouldInvalidateStorefrontCache("GET", "/api/product/list"), false);
  assert.equal(shouldInvalidateStorefrontCache("POST", "/api/cart/update"), false);
});
