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
const DEFAULT_TTL_SECONDS = 180;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024;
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

  return { connect, get, invalidate, middleware, prepareKey, set };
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
