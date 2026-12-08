import { createHash } from "node:crypto";
import { deflateRaw, inflateRaw } from "node:zlib";
import { promisify } from "node:util";
import { createClient } from "redis";
import { logger } from "../utils/logger.js";

const deflateRawAsync = promisify(deflateRaw);
const inflateRawAsync = promisify(inflateRaw);
const CACHE_PREFIX = "jiya:storefront:v1";
const GENERATION_KEY = `${CACHE_PREFIX}:generation`;
const LRU_KEY = `${CACHE_PREFIX}:lru`;
const CUSTOMER_CART_GENERATION_KEY = `${CACHE_PREFIX}:customer-cart:generation`;
const CUSTOMER_CART_LRU_KEY = `${CACHE_PREFIX}:customer-cart:lru`;
const DEFAULT_TTL_SECONDS = 180;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024;
const CUSTOMER_CART_TTL_SECONDS = 3 * 24 * 60 * 60;
const CUSTOMER_CART_MAX_ENTRIES = 1000;
const CUSTOMER_CART_MAX_ENTRY_BYTES = 24 * 1024;
const SET_CUSTOMER_CART_IF_UNCHANGED_SCRIPT = `
  if (redis.call("get", KEYS[1]) or "0") ~= ARGV[1] then return 0 end
  if (redis.call("get", KEYS[2]) or "0") ~= ARGV[2] then return 0 end
  local revision = redis.call("incr", KEYS[2])
  redis.call("expire", KEYS[2], tonumber(ARGV[5]))
  local key = ARGV[3] .. tostring(revision)
  redis.call("set", key, ARGV[4], "EX", tonumber(ARGV[5]))
  redis.call("zadd", KEYS[3], tonumber(ARGV[6]), key)
  return revision
`;
const REDIS_COMMAND_TIMEOUT_MS = 1000;
const MAX_LOG_INTERVAL_MS = 60_000;

const readBoundedInteger = (value, fallback, min, max) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
};

const createDigest = (value) =>
  createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex").slice(0, 32);

export const createStorefrontRedisCache = ({
  client,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES,
  log = logger,
} = {}) => {
  let lastCacheErrorAt = 0;
  let connectionPromise = null;
  let nextConnectionAttemptAt = 0;
  let invalidationPending = false;
  let customerCartInvalidationPending = false;

  const logCacheError = (message, error) => {
    const now = Date.now();
    if (now - lastCacheErrorAt < MAX_LOG_INTERVAL_MS) return;
    lastCacheErrorAt = now;
    log.warn(message, { error: error?.message || String(error) });
  };

  const ready = () => Boolean(client?.isReady);

  const command = (operation) => {
    let timeout;
    return Promise.race([
      operation,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Redis command timed out after ${REDIS_COMMAND_TIMEOUT_MS} ms.`)),
          REDIS_COMMAND_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timeout));
  };

  const connect = async () => {
    if (ready()) return true;
    if (!client || client.isOpen || typeof client.connect !== "function") return false;
    if (connectionPromise) return connectionPromise;
    if (Date.now() < nextConnectionAttemptAt) return false;

    nextConnectionAttemptAt = Date.now() + 5000;
    connectionPromise = client.connect().then(() => ready()).catch((error) => {
      logCacheError("Unable to connect to storefront Redis; continuing with MySQL.", error);
      return false;
    });
    try {
      return await connectionPromise;
    } finally {
      connectionPromise = null;
    }
  };

  const getGeneration = async () => (await command(client.get(GENERATION_KEY))) || "0";
  const getCustomerCartGeneration = async () =>
    (await command(client.get(CUSTOMER_CART_GENERATION_KEY))) || "0";
  const customerCartRevisionKey = (userDigest) =>
    `${CACHE_PREFIX}:customer-cart:revision:${userDigest}`;
  const customerCartDataKey = (generation, userDigest, revision) =>
    `${CACHE_PREFIX}:customer-cart:data:${generation}:${userDigest}:${revision}`;
  const ensureCustomerCartGeneration = async () => {
    if (!(await connect())) return null;
    if (customerCartInvalidationPending) {
      try {
        await command(client.incr(CUSTOMER_CART_GENERATION_KEY));
        customerCartInvalidationPending = false;
      } catch (error) {
        logCacheError("Customer cart cache invalidation is pending; bypassing the cache.", error);
        return null;
      }
    }
    return getCustomerCartGeneration();
  };

  const prepareKey = async (namespace, request) => {
    if (!(await connect())) return null;
    if (invalidationPending) {
      try {
        await command(client.incr(GENERATION_KEY));
        invalidationPending = false;
      } catch (error) {
        logCacheError("Storefront Redis invalidation is pending; bypassing the cache.", error);
        return null;
      }
    }
    const generation = await getGeneration();
    const digest = createDigest({
      method: request.method,
      path: request.path,
      query: request.query,
      body: request.body,
    });
    return {
      generation,
      key: `${CACHE_PREFIX}:data:${generation}:${namespace}:${digest}`,
    };
  };

  const removeCacheEntry = async (key) => {
    await command(client.del(key));
    await command(client.zRem(LRU_KEY, key));
  };

  const get = async (snapshot) => {
    if (!snapshot || !ready() || invalidationPending) return null;
    const value = await command(client.get(snapshot.key));
    if (value === null) return null;

    if ((await getGeneration()) !== snapshot.generation) return null;

    try {
      const json = await inflateRawAsync(Buffer.from(value, "base64"));
      const parsed = JSON.parse(json.toString("utf8"));
      await command(client.zAdd(LRU_KEY, [{ score: Date.now(), value: snapshot.key }]));
      return parsed;
    } catch (error) {
      logCacheError("Invalid storefront Redis cache entry; falling back to the database.", error);
      await removeCacheEntry(snapshot.key);
      return null;
    }
  };

  const trimEntries = async () => {
    const count = await command(client.zCard(LRU_KEY));
    if (count <= maxEntries) return;
    const oldestKeys = await command(client.zRange(LRU_KEY, 0, count - maxEntries - 1));
    for (const key of oldestKeys) {
      await removeCacheEntry(key);
    }
  };

  const set = async (snapshot, value, entryTtlSeconds = ttlSeconds) => {
    if (!snapshot || !ready() || invalidationPending || (await getGeneration()) !== snapshot.generation) return false;
    const json = Buffer.from(JSON.stringify(value), "utf8");
    const compressed = await deflateRawAsync(json);
    if (compressed.byteLength > maxEntryBytes) return false;

    await command(client.set(snapshot.key, compressed.toString("base64"), { EX: entryTtlSeconds }));
    await command(client.zAdd(LRU_KEY, [{ score: Date.now(), value: snapshot.key }]));
    await trimEntries();
    return true;
  };

  const invalidate = async () => {
    if (!(await connect())) {
      invalidationPending = true;
      return false;
    }
    try {
      await command(client.incr(GENERATION_KEY));
      invalidationPending = false;
      return true;
    } catch (error) {
      invalidationPending = true;
      throw error;
    }
  };

  const getCustomerCart = async (userId) => {
    if (userId === undefined || userId === null || String(userId).length === 0) return null;

    try {
      const generation = await ensureCustomerCartGeneration();
      if (generation === null) return null;

      const userDigest = createDigest(String(userId));
      const revisionKey = customerCartRevisionKey(userDigest);
      const revision = (await command(client.get(revisionKey))) || "0";
      const version = { generation, revision };
      const key = customerCartDataKey(generation, userDigest, revision);
      const value = await command(client.get(key));
      if (value === null) return { hit: false, version };

      const [currentGeneration, currentRevision] = await Promise.all([
        getCustomerCartGeneration(),
        command(client.get(revisionKey)),
      ]);
      if (currentGeneration !== generation || (currentRevision || "0") !== revision) {
        return {
          hit: false,
          version: { generation: currentGeneration, revision: currentRevision || "0" },
        };
      }

      try {
        const json = await inflateRawAsync(Buffer.from(value, "base64"));
        const cartData = JSON.parse(json.toString("utf8"));
        if (!cartData || typeof cartData !== "object" || Array.isArray(cartData)) {
          throw new Error("Cached customer cart has an invalid shape.");
        }
        await command(client.zAdd(CUSTOMER_CART_LRU_KEY, [{ score: Date.now(), value: key }]));
        await command(client.expire(key, CUSTOMER_CART_TTL_SECONDS));
        await command(client.expire(revisionKey, CUSTOMER_CART_TTL_SECONDS));
        const [confirmedGeneration, confirmedRevision] = await Promise.all([
          getCustomerCartGeneration(),
          command(client.get(revisionKey)),
        ]);
        if (confirmedGeneration !== generation || (confirmedRevision || "0") !== revision) {
          return {
            hit: false,
            version: {
              generation: confirmedGeneration,
              revision: confirmedRevision || "0",
            },
          };
        }
        return { hit: true, cartData, version };
      } catch (error) {
        logCacheError("Invalid customer cart cache entry; falling back to the database.", error);
        await command(client.del(key));
        await command(client.zRem(CUSTOMER_CART_LRU_KEY, key));
        return { hit: false, version };
      }
    } catch (error) {
      logCacheError("Customer cart Redis cache unavailable; falling back to the database.", error);
      return null;
    }
  };

  const trimCustomerCartEntries = async () => {
    const count = await command(client.zCard(CUSTOMER_CART_LRU_KEY));
    if (count <= CUSTOMER_CART_MAX_ENTRIES) return;
    const oldestKeys = await command(
      client.zRange(CUSTOMER_CART_LRU_KEY, 0, count - CUSTOMER_CART_MAX_ENTRIES - 1),
    );
    for (const key of oldestKeys) {
      await command(client.del(key));
      await command(client.zRem(CUSTOMER_CART_LRU_KEY, key));
    }
  };

  const setCustomerCart = async (userId, cartData, expectedVersion) => {
    if (userId === undefined || userId === null || String(userId).length === 0) return false;
    if (!cartData || typeof cartData !== "object" || Array.isArray(cartData)) return false;
    if (!expectedVersion?.generation || expectedVersion.revision === undefined) return false;

    try {
      const generation = await ensureCustomerCartGeneration();
      if (generation === null || generation !== expectedVersion.generation) return false;

      const userDigest = createDigest(String(userId));
      const revisionKey = customerCartRevisionKey(userDigest);
      const compressed = await deflateRawAsync(Buffer.from(JSON.stringify(cartData), "utf8"));
      if (compressed.byteLength > CUSTOMER_CART_MAX_ENTRY_BYTES) return false;

      const keyPrefix = `${CACHE_PREFIX}:customer-cart:data:${generation}:${userDigest}:`;
      const writtenRevision = await command(client.eval(SET_CUSTOMER_CART_IF_UNCHANGED_SCRIPT, {
        keys: [CUSTOMER_CART_GENERATION_KEY, revisionKey, CUSTOMER_CART_LRU_KEY],
        arguments: [
          expectedVersion.generation,
          expectedVersion.revision,
          keyPrefix,
          compressed.toString("base64"),
          String(CUSTOMER_CART_TTL_SECONDS),
          String(Date.now()),
        ],
      }));
      if (!writtenRevision) return false;
      await trimCustomerCartEntries();
      return true;
    } catch (error) {
      customerCartInvalidationPending = true;
      logCacheError("Unable to update the customer cart cache; MySQL remains authoritative.", error);
      return false;
    }
  };

  const invalidateCustomerCart = async (userId) => {
    if (userId === undefined || userId === null || String(userId).length === 0) return false;
    try {
      const generation = await ensureCustomerCartGeneration();
      if (generation === null) {
        customerCartInvalidationPending = true;
        return false;
      }

      const userDigest = createDigest(String(userId));
      const revisionKey = customerCartRevisionKey(userDigest);
      await command(client.incr(revisionKey));
      await command(client.expire(revisionKey, CUSTOMER_CART_TTL_SECONDS));
      return true;
    } catch (error) {
      customerCartInvalidationPending = true;
      logCacheError("Unable to invalidate the customer cart cache; MySQL remains authoritative.", error);
      return false;
    }
  };

  const invalidateAllCustomerCarts = async () => {
    if (!(await connect())) {
      customerCartInvalidationPending = true;
      return false;
    }
    try {
      await command(client.incr(CUSTOMER_CART_GENERATION_KEY));
      customerCartInvalidationPending = false;
      return true;
    } catch (error) {
      customerCartInvalidationPending = true;
      logCacheError("Unable to invalidate customer cart caches; MySQL remains authoritative.", error);
      return false;
    }
  };

  const middleware = (namespace, { ttlSeconds: entryTtlSeconds = ttlSeconds } = {}) => (req, res, next) => {
    if (req.auth?.role === "ADMIN") return next();

    const continueToHandler = async () => {
      const snapshot = await prepareKey(namespace, {
        method: req.method,
        path: `${req.baseUrl || ""}${req.path}`,
        query: req.query || {},
        body: req.method === "GET" ? undefined : req.body || {},
      });
      if (!snapshot) return next();

      const cached = await get(snapshot);
      if (cached !== null) return res.json(cached);

      const originalJson = res.json.bind(res);
      res.json = (body) => {
        const response = originalJson(body);
        if (res.statusCode >= 200 && res.statusCode < 300 && body?.success !== false) {
          void set(snapshot, body, entryTtlSeconds).catch((error) => {
            logCacheError("Unable to write storefront response to Redis.", error);
          });
        }
        return response;
      };
      return next();
    };

    void continueToHandler().catch((error) => {
      logCacheError("Storefront Redis cache unavailable; falling back to the database.", error);
      next();
    });
  };

  return {
    connect,
    get,
    getCustomerCart,
    invalidate,
    invalidateCustomerCart,
    invalidateAllCustomerCarts,
    middleware,
    prepareKey,
    set,
    setCustomerCart,
  };
};

const redisUrl = String(process.env.REDIS_URL || "").trim();
const redisCacheEnabled = String(process.env.REDIS_CACHE_ENABLED || "true").toLowerCase() !== "false";
let redisClient = null;
if (redisCacheEnabled && redisUrl) {
  try {
    redisClient = createClient({
      url: redisUrl,
      socket: { connectTimeout: 1500 },
    });
  } catch (error) {
    logger.warn("Invalid REDIS_URL; storefront requests will use MySQL.", {
      error: error.name || "ConfigurationError",
    });
  }
}

let lastConnectionErrorAt = 0;

if (redisClient) {
  redisClient.on("error", (error) => {
    const now = Date.now();
    if (now - lastConnectionErrorAt < MAX_LOG_INTERVAL_MS) return;
    lastConnectionErrorAt = now;
    logger.warn("Storefront Redis connection error; API requests will use MySQL until Redis recovers.", {
      error: error.message,
    });
  });
}

const storefrontCache = createStorefrontRedisCache({
  client: redisClient,
  ttlSeconds: readBoundedInteger(process.env.REDIS_CACHE_TTL_SECONDS, DEFAULT_TTL_SECONDS, 30, 3600),
  maxEntries: readBoundedInteger(process.env.REDIS_CACHE_MAX_ENTRIES, DEFAULT_MAX_ENTRIES, 1, DEFAULT_MAX_ENTRIES),
  maxEntryBytes: readBoundedInteger(
    process.env.REDIS_CACHE_MAX_ENTRY_BYTES,
    DEFAULT_MAX_ENTRY_BYTES,
    1024,
    DEFAULT_MAX_ENTRY_BYTES,
  ),
});

export const connectStorefrontRedisCache = async () => {
  if (!redisClient) {
    if (!redisCacheEnabled) {
      logger.info("Storefront Redis cache is disabled by REDIS_CACHE_ENABLED.");
    } else if (!redisUrl) {
      logger.warn("Storefront Redis cache is disabled; configure REDIS_URL to enable it.");
    }
    return false;
  }
  return storefrontCache.connect();
};

export const storefrontResponseCache = (namespace, options) => storefrontCache.middleware(namespace, options);
export const invalidateStorefrontRedisCache = () => storefrontCache.invalidate();
export const getCachedCustomerCart = (userId) => storefrontCache.getCustomerCart(userId);
export const cacheCustomerCart = (userId, cartData, expectedVersion) =>
  storefrontCache.setCustomerCart(userId, cartData, expectedVersion);
export const invalidateCustomerCartCache = (userId) => storefrontCache.invalidateCustomerCart(userId);
export const invalidateAllCustomerCartCaches = () => storefrontCache.invalidateAllCustomerCarts();

const CATALOG_MUTATION_PREFIXES = [
  "/api/product",
  "/api/category",
  "/api/subcategory",
  "/api/color",
  "/api/combo-bundles",
  "/api/features",
  "/api/admin",
  "/api/review",
  "/api/storefront-content",
  "/api/storefront-collections",
  "/api/shipping",
  "/api/order",
  "/api/returns",
  "/api/distributor",
  "/api/manufacturer",
  "/api/manufacturer-inventory",
  "/api/manufacturer-production",
  "/api/stock-transfers",
  "/api/inventory-ledger",
  "/api/delivery",
  "/api/delivery-job",
  "/api/order-assignment",
  "/api/assignment",
  "/api/ncm-webhook",
  "/webhooks",
];

const READ_ONLY_POST_PATHS = new Set([
  "/api/product/single",
  "/api/product/resolve-prices",
  "/api/product/transliterate",
  "/api/shipping/calculate",
]);

export const shouldInvalidateStorefrontCache = (method, path) => {
  const normalizedMethod = String(method || "").toUpperCase();
  const normalizedPath = String(path || "").split("?")[0];
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(normalizedMethod)) return false;
  if (READ_ONLY_POST_PATHS.has(normalizedPath)) return false;
  if (normalizedMethod === "POST" && /^\/api\/review\/status\/[^/]+$/.test(normalizedPath)) return false;
  return CATALOG_MUTATION_PREFIXES.some(
    (prefix) => normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`),
  );
};
