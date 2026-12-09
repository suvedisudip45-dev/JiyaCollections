import test from "node:test";
import assert from "node:assert/strict";
import {
  createStorefrontRedisCache,
  parseStorefrontRedisCacheConfig,
  shouldInvalidateCustomerStatusCache,
  shouldInvalidatePortalNotificationCache,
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
    if (options.keys.length === 2) {
      const [generationKey, lruKey] = options.keys;
      const [expectedGeneration, key, value, ttl, score] = options.arguments;
      if ((this.values.get(generationKey) || "0") !== expectedGeneration) return 0;
      await this.set(key, value, { EX: Number(ttl) });
      await this.zAdd(lruKey, [{ score: Number(score), value: key }]);
      return 1;
    }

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
const TEST_CACHE_CONFIG = {
  enabled: true,
  hasEnabledCaches: true,
  responseCacheEnabled: true,
  customerCartCacheEnabled: true,
  customerStatusCacheEnabled: true,
  portalNotificationCacheEnabled: true,
  prefix: "jiya:storefront:v1",
  ttlSeconds: 180,
  collectionsTtlSeconds: 30,
  locationLookupsTtlSeconds: 600,
  ncmBranchesTtlSeconds: 600,
  maxEntries: 256,
  maxEntryBytes: 128 * 1024,
  customerCartTtlSeconds: 3 * 24 * 60 * 60,
  customerCartMaxEntries: 1000,
  customerCartMaxEntryBytes: 24 * 1024,
  customerStatusTtlSeconds: 60,
  customerStatusMaxEntries: 600,
  customerStatusMaxEntryBytes: 24 * 1024,
  portalNotificationTtlSeconds: 60,
  portalNotificationMaxEntries: 600,
  portalNotificationMaxEntryBytes: 24 * 1024,
  portalNotificationMaxValueBytes: 128 * 1024,
  commandTimeoutMs: 1000,
  logIntervalMs: 60_000,
  reconnectIntervalMs: 5000,
  connectTimeoutMs: 1500,
};
const TEST_CACHE_ENV = {
  REDIS_CACHE_ENABLED: "true",
  REDIS_CACHE_PREFIX: "test:storefront:v1",
  REDIS_CACHE_RESPONSE_ENABLED: "true",
  REDIS_CACHE_TTL_SECONDS: "180",
  REDIS_CACHE_TTL_COLLECTIONS_SECONDS: "30",
  REDIS_CACHE_TTL_LOCATION_LOOKUPS_SECONDS: "600",
  REDIS_CACHE_TTL_NCM_BRANCHES_SECONDS: "600",
  REDIS_CACHE_MAX_ENTRIES: "256",
  REDIS_CACHE_MAX_ENTRY_BYTES: "131072",
  REDIS_CACHE_CUSTOMER_CART_ENABLED: "true",
  REDIS_CUSTOMER_CART_CACHE_TTL_SECONDS: "259200",
  REDIS_CUSTOMER_CART_CACHE_MAX_ENTRIES: "1000",
  REDIS_CUSTOMER_CART_CACHE_MAX_ENTRY_BYTES: "24576",
  REDIS_CACHE_CUSTOMER_STATUS_ENABLED: "true",
  REDIS_CUSTOMER_STATUS_CACHE_TTL_SECONDS: "60",
  REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRIES: "600",
  REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRY_BYTES: "24576",
  REDIS_CACHE_PORTAL_NOTIFICATIONS_ENABLED: "true",
  REDIS_PORTAL_NOTIFICATIONS_CACHE_TTL_SECONDS: "60",
  REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRIES: "600",
  REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRY_BYTES: "24576",
  REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_VALUE_BYTES: "131072",
  REDIS_CACHE_COMMAND_TIMEOUT_MS: "1000",
  REDIS_CACHE_LOG_INTERVAL_MS: "60000",
  REDIS_CACHE_RECONNECT_INTERVAL_MS: "5000",
  REDIS_CACHE_CONNECT_TIMEOUT_MS: "1500",
};
const createCache = (client, overrides = {}) => createStorefrontRedisCache({
  client,
  config: { ...TEST_CACHE_CONFIG, ...overrides },
  log: quietLogger,
});

test("parses required Redis cache environment configuration without fallbacks", () => {
  const config = parseStorefrontRedisCacheConfig(TEST_CACHE_ENV);
  assert.equal(config.enabled, true);
  assert.equal(config.validationErrors.length, 0);
  assert.equal(config.collectionsTtlSeconds, 30);
  assert.equal(config.customerCartTtlSeconds, 259200);
  assert.equal(config.portalNotificationMaxValueBytes, 131072);

  const missingSetting = parseStorefrontRedisCacheConfig({
    ...TEST_CACHE_ENV,
    REDIS_CACHE_TTL_SECONDS: "",
  });
  assert.equal(missingSetting.enabled, false);
  assert.equal(missingSetting.validationErrors.includes("REDIS_CACHE_TTL_SECONDS"), true);

  const disabled = parseStorefrontRedisCacheConfig({
    ...TEST_CACHE_ENV,
    REDIS_CACHE_ENABLED: "false",
  });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.validationErrors, []);

  const missingMasterFlag = parseStorefrontRedisCacheConfig({});
  assert.equal(missingMasterFlag.enabled, false);
  assert.deepEqual(missingMasterFlag.validationErrors, ["REDIS_CACHE_ENABLED"]);
});

test("allows individually disabling a cache category without requiring its settings", () => {
  const config = parseStorefrontRedisCacheConfig({
    ...TEST_CACHE_ENV,
    REDIS_CACHE_CUSTOMER_CART_ENABLED: "false",
    REDIS_CUSTOMER_CART_CACHE_TTL_SECONDS: "",
    REDIS_CUSTOMER_CART_CACHE_MAX_ENTRIES: "",
    REDIS_CUSTOMER_CART_CACHE_MAX_ENTRY_BYTES: "",
  });
  assert.equal(config.enabled, true);
  assert.equal(config.customerCartCacheEnabled, false);
  assert.equal(config.customerCartTtlSeconds, null);
  assert.equal(config.validationErrors.length, 0);
});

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
  const cache = createCache(client);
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
  const cache = createCache(client);
  const middleware = cache.middleware("storefront-collections");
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
  const cache = createCache(client);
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
  const cache = createCache(client, { maxEntryBytes: 1 });
  const snapshot = await cache.prepareKey("bounded", {
    method: "GET",
    path: "/api/storefront-content",
    query: {},
  });

  assert.equal(await cache.set(snapshot, { success: true, content: "value" }), false);
  assert.equal(client.setOptions.length, 0);

  const boundedCache = createCache(client);
  const boundedSnapshot = await boundedCache.prepareKey("bounded", {
    method: "GET",
    path: "/api/storefront-content",
    query: {},
  });
  assert.equal(await boundedCache.set(boundedSnapshot, { success: true }), true);
  assert.deepEqual(client.setOptions[0], { EX: TEST_CACHE_CONFIG.ttlSeconds });
});

test("evicts least-recently-used entries above the configured count", async () => {
  const client = new FakeRedisClient();
  const cache = createCache(client, { maxEntries: 1 });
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
  const cache = createCache(new FakeRedisClient({ isReady: false }));
  let handlerCalls = 0;
  const response = await callMiddleware(cache.middleware("product-list"), {
    handler: (_req, res) => res.json({ success: true, call: ++handlerCalls }),
  });

  assert.deepEqual(response, { success: true, call: 1 });
  assert.equal(handlerCalls, 1);
  assert.equal(await cache.invalidate(), false);
  assert.equal(await cache.getCustomerCart("customer-1"), null);
  assert.equal(await cache.invalidateCustomerCart("customer-1"), false);
  assert.equal(await cache.getCustomerStatus("loyalty", "customer-1"), null);
  assert.equal(await cache.invalidateCustomerStatusCaches(), false);
  assert.equal(await cache.getPortalNotificationCache({ accountId: "account-1" }), null);
  assert.equal(await cache.invalidatePortalNotificationCaches(), false);
});

test("does not block database responses while a Redis connection is pending", async () => {
  const client = new FakeRedisClient({ isReady: false });
  client.isOpen = false;
  let connectCalls = 0;
  let completeConnection;
  client.connect = () => {
    connectCalls += 1;
    return new Promise((resolve) => {
      completeConnection = () => {
        client.isReady = true;
        client.isOpen = true;
        resolve();
      };
    });
  };
  const cache = createCache(client);
  let handlerCalls = 0;
  const response = await callMiddleware(cache.middleware("product-list"), {
    handler: (_req, res) => res.json({ success: true, call: ++handlerCalls }),
  });

  assert.deepEqual(response, { success: true, call: 1 });
  assert.equal(handlerCalls, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCalls, 1);
  completeConnection();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.isReady, true);
});

test("caches logged-in carts privately with a 72-hour TTL and per-user revisions", async () => {
  const client = new FakeRedisClient();
  const cache = createCache(client);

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
  const cache = createCache(client);

  const snapshot = await cache.getCustomerCart("customer-1");
  await cache.setCustomerCart("customer-1", { removedProduct: { "M-Black": 1 } }, snapshot.version);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, true);

  assert.equal(await cache.invalidateAllCustomerCarts(), true);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, false);
});

test("invalidates only the changed customer's cached cart", async () => {
  const client = new FakeRedisClient();
  const cache = createCache(client);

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
  const cache = createCache(client);
  const staleSnapshot = await cache.getCustomerCart("customer-1");

  assert.equal(await cache.invalidateCustomerCart("customer-1"), true);
  assert.equal(await cache.setCustomerCart(
    "customer-1",
    { oldProduct: { "M-Black": 1 } },
    staleSnapshot.version,
  ), false);
  assert.equal((await cache.getCustomerCart("customer-1")).hit, false);
});

test("caches customer marketing and loyalty status privately and invalidates stale fills", async () => {
  const client = new FakeRedisClient();
  const cache = createCache(client);

  const firstUserSnapshot = await cache.getCustomerStatus("marketing-cards", "customer-1");
  assert.equal(firstUserSnapshot.hit, false);
  assert.equal(await cache.setCustomerStatus(
    "marketing-cards",
    "customer-1",
    [{ id: "card-1", status: "ACTIVE" }],
    firstUserSnapshot.generation,
  ), true);
  const firstUserCards = await cache.getCustomerStatus("marketing-cards", "customer-1");
  assert.equal(firstUserCards.hit, true);
  assert.deepEqual(firstUserCards.data, [{ id: "card-1", status: "ACTIVE" }]);
  assert.equal((await cache.getCustomerStatus("marketing-cards", "customer-2")).hit, false);
  assert.equal((await cache.getCustomerStatus("marketing-rewards", "customer-1")).hit, false);

  const staleSnapshot = await cache.getCustomerStatus("loyalty", "customer-1");
  assert.equal(await cache.invalidateCustomerStatusCaches(), true);
  assert.equal(await cache.setCustomerStatus(
    "loyalty",
    "customer-1",
    { level: "Bronze" },
    staleSnapshot.generation,
  ), false);
  assert.equal((await cache.getCustomerStatus("marketing-cards", "customer-1")).hit, false);
  assert.equal(client.setOptions.every(({ EX }) => EX === 60), true);
  assert.equal([...client.values.keys()].some((key) => key.includes("customer-1")), false);
});

test("caches portal notification reads privately and rejects stale cache fills", async () => {
  const client = new FakeRedisClient();
  const cache = createCache(client);
  const firstAccountKey = {
    kind: "unread-count",
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
  };
  const firstAccountSnapshot = await cache.getPortalNotificationCache(firstAccountKey);
  assert.equal(firstAccountSnapshot.hit, false);
  assert.equal(await cache.setPortalNotificationCache(firstAccountKey, 3, firstAccountSnapshot.generation), true);

  const firstAccountCount = await cache.getPortalNotificationCache(firstAccountKey);
  assert.equal(firstAccountCount.hit, true);
  assert.equal(firstAccountCount.data, 3);
  assert.equal((await cache.getPortalNotificationCache({
    ...firstAccountKey,
    recipientAccountId: "account-2",
  })).hit, false);

  const staleSnapshot = await cache.getPortalNotificationCache({
    kind: "page",
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
    cursor: null,
    pageSize: 10,
  });
  assert.equal(await cache.invalidatePortalNotificationCaches(), true);
  assert.equal(await cache.setPortalNotificationCache(
    firstAccountKey,
    4,
    staleSnapshot.generation,
  ), false);
  assert.equal((await cache.getPortalNotificationCache(firstAccountKey)).hit, false);
  assert.equal(client.setOptions.every(({ EX }) => EX === 60), true);
  assert.equal([...client.values.keys()].some((key) => key.includes("account-1")), false);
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

test("invalidates customer status caches after related successful writes only", () => {
  assert.equal(shouldInvalidateCustomerStatusCache("POST", "/api/marketing-cards/customer/claim"), true);
  assert.equal(shouldInvalidateCustomerStatusCache("PATCH", "/api/loyalty/levels/level-1"), true);
  assert.equal(shouldInvalidateCustomerStatusCache("POST", "/api/order/place"), true);
  assert.equal(shouldInvalidateCustomerStatusCache("POST", "/api/returns/exchange"), true);
  assert.equal(shouldInvalidateCustomerStatusCache("POST", "/api/distributor/direct-orders"), true);
  assert.equal(shouldInvalidateCustomerStatusCache("GET", "/api/loyalty/my-status"), false);
  assert.equal(shouldInvalidateCustomerStatusCache("POST", "/api/cart/update"), false);
});

test("invalidates portal notification caches for notification-producing mutations", () => {
  assert.equal(shouldInvalidatePortalNotificationCache("PATCH", "/api/portal-notifications/read-all"), true);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/api/order-assignment/a1/status"), true);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/api/product/update"), true);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/api/admin/finance/payment"), true);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/webhooks/ncm/status"), true);
  assert.equal(shouldInvalidatePortalNotificationCache("GET", "/api/portal-notifications"), false);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/api/product/resolve-prices"), false);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/api/cart/update"), false);
  assert.equal(shouldInvalidatePortalNotificationCache("POST", "/health"), false);
});
