import { createHash } from "node:crypto";
import { deflateRaw, inflateRaw } from "node:zlib";
import { promisify } from "node:util";
import { createClient } from "redis";
import { logger } from "../utils/logger.js";

const deflateRawAsync = promisify(deflateRaw);
const inflateRawAsync = promisify(inflateRaw);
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
const SET_CUSTOMER_STATUS_IF_CURRENT_SCRIPT = `
  if (redis.call("get", KEYS[1]) or "0") ~= ARGV[1] then return 0 end
  redis.call("set", ARGV[2], ARGV[3], "EX", tonumber(ARGV[4]))
  redis.call("zadd", KEYS[2], tonumber(ARGV[5]), ARGV[2])
  return 1
`;
const SET_PORTAL_NOTIFICATION_IF_CURRENT_SCRIPT = `
  if (redis.call("get", KEYS[1]) or "0") ~= ARGV[1] then return 0 end
  redis.call("set", ARGV[2], ARGV[3], "EX", tonumber(ARGV[4]))
  redis.call("zadd", KEYS[2], tonumber(ARGV[5]), ARGV[2])
  return 1
`;
const parsePositiveInteger = (value) => {
  const parsed = Number(String(value || "").trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseBoolean = (value) => {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "true" ? true : normalized === "false" ? false : null;
};

export const parseStorefrontRedisCacheConfig = (env = process.env) => {
  const masterFlag = parseBoolean(env.REDIS_CACHE_ENABLED);
  const masterEnabled = masterFlag === true;
  const config = {
    enabled: masterEnabled,
    responseCacheEnabled: masterEnabled && parseBoolean(env.REDIS_CACHE_RESPONSE_ENABLED) === true,
    customerCartCacheEnabled: masterEnabled && parseBoolean(env.REDIS_CACHE_CUSTOMER_CART_ENABLED) === true,
    customerStatusCacheEnabled: masterEnabled && parseBoolean(env.REDIS_CACHE_CUSTOMER_STATUS_ENABLED) === true,
    portalNotificationCacheEnabled:
      masterEnabled && parseBoolean(env.REDIS_CACHE_PORTAL_NOTIFICATIONS_ENABLED) === true,
    prefix: String(env.REDIS_CACHE_PREFIX || "").trim(),
    ttlSeconds: parsePositiveInteger(env.REDIS_CACHE_TTL_SECONDS),
    collectionsTtlSeconds: parsePositiveInteger(env.REDIS_CACHE_TTL_COLLECTIONS_SECONDS),
    locationLookupsTtlSeconds: parsePositiveInteger(env.REDIS_CACHE_TTL_LOCATION_LOOKUPS_SECONDS),
    ncmBranchesTtlSeconds: parsePositiveInteger(env.REDIS_CACHE_TTL_NCM_BRANCHES_SECONDS),
    maxEntries: parsePositiveInteger(env.REDIS_CACHE_MAX_ENTRIES),
    maxEntryBytes: parsePositiveInteger(env.REDIS_CACHE_MAX_ENTRY_BYTES),
    customerCartTtlSeconds: parsePositiveInteger(env.REDIS_CUSTOMER_CART_CACHE_TTL_SECONDS),
    customerCartMaxEntries: parsePositiveInteger(env.REDIS_CUSTOMER_CART_CACHE_MAX_ENTRIES),
    customerCartMaxEntryBytes: parsePositiveInteger(env.REDIS_CUSTOMER_CART_CACHE_MAX_ENTRY_BYTES),
    customerStatusTtlSeconds: parsePositiveInteger(env.REDIS_CUSTOMER_STATUS_CACHE_TTL_SECONDS),
    customerStatusMaxEntries: parsePositiveInteger(env.REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRIES),
    customerStatusMaxEntryBytes: parsePositiveInteger(env.REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRY_BYTES),
    portalNotificationTtlSeconds: parsePositiveInteger(env.REDIS_PORTAL_NOTIFICATIONS_CACHE_TTL_SECONDS),
    portalNotificationMaxEntries: parsePositiveInteger(env.REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRIES),
    portalNotificationMaxEntryBytes:
      parsePositiveInteger(env.REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRY_BYTES),
    portalNotificationMaxValueBytes:
      parsePositiveInteger(env.REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_VALUE_BYTES),
    commandTimeoutMs: parsePositiveInteger(env.REDIS_CACHE_COMMAND_TIMEOUT_MS),
    logIntervalMs: parsePositiveInteger(env.REDIS_CACHE_LOG_INTERVAL_MS),
    reconnectIntervalMs: parsePositiveInteger(env.REDIS_CACHE_RECONNECT_INTERVAL_MS),
    connectTimeoutMs: parsePositiveInteger(env.REDIS_CACHE_CONNECT_TIMEOUT_MS),
  };
  if (masterFlag === false) return { ...config, hasEnabledCaches: false, validationErrors: [] };
  if (masterFlag === null) {
    return {
      ...config,
      enabled: false,
      hasEnabledCaches: false,
      validationErrors: ["REDIS_CACHE_ENABLED"],
    };
  }

  const validationErrors = [];
  const booleanVariables = [
    ["REDIS_CACHE_RESPONSE_ENABLED", config.responseCacheEnabled],
    ["REDIS_CACHE_CUSTOMER_CART_ENABLED", config.customerCartCacheEnabled],
    ["REDIS_CACHE_CUSTOMER_STATUS_ENABLED", config.customerStatusCacheEnabled],
    ["REDIS_CACHE_PORTAL_NOTIFICATIONS_ENABLED", config.portalNotificationCacheEnabled],
  ];
  for (const [name] of booleanVariables) {
    if (parseBoolean(env[name]) === null) validationErrors.push(name);
  }

  const hasEnabledCaches = booleanVariables.some(([, enabled]) => enabled);
  if (hasEnabledCaches) {
    if (!/^[A-Za-z0-9._:-]+$/.test(config.prefix)) validationErrors.push("REDIS_CACHE_PREFIX");
    for (const [name, value] of [
      ["REDIS_CACHE_COMMAND_TIMEOUT_MS", config.commandTimeoutMs],
      ["REDIS_CACHE_LOG_INTERVAL_MS", config.logIntervalMs],
      ["REDIS_CACHE_RECONNECT_INTERVAL_MS", config.reconnectIntervalMs],
      ["REDIS_CACHE_CONNECT_TIMEOUT_MS", config.connectTimeoutMs],
    ]) {
      if (value === null) validationErrors.push(name);
    }
  }

  const requiredByCache = [
    [config.responseCacheEnabled, [
      ["REDIS_CACHE_TTL_SECONDS", config.ttlSeconds],
      ["REDIS_CACHE_TTL_COLLECTIONS_SECONDS", config.collectionsTtlSeconds],
      ["REDIS_CACHE_TTL_LOCATION_LOOKUPS_SECONDS", config.locationLookupsTtlSeconds],
      ["REDIS_CACHE_TTL_NCM_BRANCHES_SECONDS", config.ncmBranchesTtlSeconds],
      ["REDIS_CACHE_MAX_ENTRIES", config.maxEntries],
      ["REDIS_CACHE_MAX_ENTRY_BYTES", config.maxEntryBytes],
    ]],
    [config.customerCartCacheEnabled, [
      ["REDIS_CUSTOMER_CART_CACHE_TTL_SECONDS", config.customerCartTtlSeconds],
      ["REDIS_CUSTOMER_CART_CACHE_MAX_ENTRIES", config.customerCartMaxEntries],
      ["REDIS_CUSTOMER_CART_CACHE_MAX_ENTRY_BYTES", config.customerCartMaxEntryBytes],
    ]],
    [config.customerStatusCacheEnabled, [
      ["REDIS_CUSTOMER_STATUS_CACHE_TTL_SECONDS", config.customerStatusTtlSeconds],
      ["REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRIES", config.customerStatusMaxEntries],
      ["REDIS_CUSTOMER_STATUS_CACHE_MAX_ENTRY_BYTES", config.customerStatusMaxEntryBytes],
    ]],
    [config.portalNotificationCacheEnabled, [
      ["REDIS_PORTAL_NOTIFICATIONS_CACHE_TTL_SECONDS", config.portalNotificationTtlSeconds],
      ["REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRIES", config.portalNotificationMaxEntries],
      ["REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_ENTRY_BYTES", config.portalNotificationMaxEntryBytes],
      ["REDIS_PORTAL_NOTIFICATIONS_CACHE_MAX_VALUE_BYTES", config.portalNotificationMaxValueBytes],
    ]],
  ];
  for (const [enabled, values] of requiredByCache) {
    if (!enabled) continue;
    for (const [name, value] of values) {
      if (value === null) validationErrors.push(name);
    }
  }

  return {
    ...config,
    enabled: masterEnabled && hasEnabledCaches && validationErrors.length === 0,
    hasEnabledCaches,
    validationErrors,
  };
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

export const createStorefrontRedisCache = ({ client, config, log = logger } = {}) => {
  if (!config) throw new Error("Redis cache configuration must be supplied explicitly.");
  const {
    enabled,
    hasEnabledCaches,
    responseCacheEnabled,
    customerCartCacheEnabled,
    customerStatusCacheEnabled,
    portalNotificationCacheEnabled,
    prefix,
    ttlSeconds,
    collectionsTtlSeconds,
    locationLookupsTtlSeconds,
    ncmBranchesTtlSeconds,
    maxEntries,
    maxEntryBytes,
    customerCartTtlSeconds,
    customerCartMaxEntries,
    customerCartMaxEntryBytes,
    customerStatusTtlSeconds,
    customerStatusMaxEntries,
    customerStatusMaxEntryBytes,
    portalNotificationTtlSeconds,
    portalNotificationMaxEntries,
    portalNotificationMaxEntryBytes,
    portalNotificationMaxValueBytes,
    commandTimeoutMs,
    logIntervalMs,
    reconnectIntervalMs,
  } = config;
  const CACHE_PREFIX = prefix;
  const GENERATION_KEY = `${CACHE_PREFIX}:generation`;
  const LRU_KEY = `${CACHE_PREFIX}:lru`;
  const CUSTOMER_CART_GENERATION_KEY = `${CACHE_PREFIX}:customer-cart:generation`;
  const CUSTOMER_CART_LRU_KEY = `${CACHE_PREFIX}:customer-cart:lru`;
  const CUSTOMER_STATUS_GENERATION_KEY = `${CACHE_PREFIX}:customer-status:generation`;
  const CUSTOMER_STATUS_LRU_KEY = `${CACHE_PREFIX}:customer-status:lru`;
  const PORTAL_NOTIFICATION_GENERATION_KEY = `${CACHE_PREFIX}:portal-notification:generation`;
  const PORTAL_NOTIFICATION_LRU_KEY = `${CACHE_PREFIX}:portal-notification:lru`;
  let lastCacheErrorAt = 0;
  let connectionPromise = null;
  let nextConnectionAttemptAt = 0;
  let invalidationPending = false;
  let customerCartInvalidationPending = false;
  let customerStatusInvalidationPending = false;
  let portalNotificationInvalidationPending = false;

  const logCacheError = (message, error) => {
    const now = Date.now();
    if (now - lastCacheErrorAt < logIntervalMs) return;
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
          () => reject(new Error(`Redis command timed out after ${commandTimeoutMs} ms.`)),
          commandTimeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timeout));
  };

  const connect = async () => {
    if (!enabled || !hasEnabledCaches) return false;
    if (ready()) return true;
    if (!client || client.isOpen || typeof client.connect !== "function") return false;
    if (connectionPromise) return false;
    if (Date.now() < nextConnectionAttemptAt) return false;

    nextConnectionAttemptAt = Date.now() + reconnectIntervalMs;
    const attempt = Promise.resolve()
      .then(() => client.connect())
      .then(() => ready())
      .catch((error) => {
        logCacheError("Unable to connect to storefront Redis; continuing with MySQL.", error);
        return false;
      })
      .finally(() => {
        if (connectionPromise === attempt) connectionPromise = null;
      });
    connectionPromise = attempt;
    return false;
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
  const getCustomerStatusGeneration = async () =>
    (await command(client.get(CUSTOMER_STATUS_GENERATION_KEY))) || "0";
  const ensureCustomerStatusGeneration = async () => {
    if (!(await connect())) return null;
    if (customerStatusInvalidationPending) {
      try {
        await command(client.incr(CUSTOMER_STATUS_GENERATION_KEY));
        customerStatusInvalidationPending = false;
      } catch (error) {
        logCacheError("Customer status cache invalidation is pending; bypassing the cache.", error);
        return null;
      }
    }
    return getCustomerStatusGeneration();
  };
  const getPortalNotificationGeneration = async () =>
    (await command(client.get(PORTAL_NOTIFICATION_GENERATION_KEY))) || "0";
  const ensurePortalNotificationGeneration = async () => {
    if (!(await connect())) return null;
    if (portalNotificationInvalidationPending) {
      try {
        await command(client.incr(PORTAL_NOTIFICATION_GENERATION_KEY));
        portalNotificationInvalidationPending = false;
      } catch (error) {
        logCacheError("Portal notification cache invalidation is pending; bypassing the cache.", error);
        return null;
      }
    }
    return getPortalNotificationGeneration();
  };

  const prepareKey = async (namespace, request) => {
    if (!responseCacheEnabled) return null;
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
      ttlSeconds: namespaceTtl(namespace),
    };
  };

  const removeCacheEntry = async (key) => {
    await command(client.del(key));
    await command(client.zRem(LRU_KEY, key));
  };

  const get = async (snapshot) => {
    if (!responseCacheEnabled || !snapshot || !ready() || invalidationPending) return null;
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

  const set = async (snapshot, value) => {
    if (!responseCacheEnabled || !snapshot || !ready() || invalidationPending ||
        (await getGeneration()) !== snapshot.generation) return false;
    const json = Buffer.from(JSON.stringify(value), "utf8");
    const compressed = await deflateRawAsync(json);
    if (compressed.byteLength > maxEntryBytes) return false;

    await command(client.set(snapshot.key, compressed.toString("base64"), { EX: snapshot.ttlSeconds }));
    await command(client.zAdd(LRU_KEY, [{ score: Date.now(), value: snapshot.key }]));
    await trimEntries();
    return true;
  };

  const invalidate = async () => {
    if (!responseCacheEnabled) return false;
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
    if (!customerCartCacheEnabled) return null;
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
        await command(client.expire(key, customerCartTtlSeconds));
        await command(client.expire(revisionKey, customerCartTtlSeconds));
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
    if (count <= customerCartMaxEntries) return;
    const oldestKeys = await command(
      client.zRange(CUSTOMER_CART_LRU_KEY, 0, count - customerCartMaxEntries - 1),
    );
    for (const key of oldestKeys) {
      await command(client.del(key));
      await command(client.zRem(CUSTOMER_CART_LRU_KEY, key));
    }
  };

  const setCustomerCart = async (userId, cartData, expectedVersion) => {
    if (!customerCartCacheEnabled) return false;
    if (userId === undefined || userId === null || String(userId).length === 0) return false;
    if (!cartData || typeof cartData !== "object" || Array.isArray(cartData)) return false;
    if (!expectedVersion?.generation || expectedVersion.revision === undefined) return false;

    try {
      const generation = await ensureCustomerCartGeneration();
      if (generation === null || generation !== expectedVersion.generation) return false;

      const userDigest = createDigest(String(userId));
      const revisionKey = customerCartRevisionKey(userDigest);
      const compressed = await deflateRawAsync(Buffer.from(JSON.stringify(cartData), "utf8"));
      if (compressed.byteLength > customerCartMaxEntryBytes) return false;

      const keyPrefix = `${CACHE_PREFIX}:customer-cart:data:${generation}:${userDigest}:`;
      const writtenRevision = await command(client.eval(SET_CUSTOMER_CART_IF_UNCHANGED_SCRIPT, {
        keys: [CUSTOMER_CART_GENERATION_KEY, revisionKey, CUSTOMER_CART_LRU_KEY],
        arguments: [
          expectedVersion.generation,
          expectedVersion.revision,
          keyPrefix,
          compressed.toString("base64"),
          String(customerCartTtlSeconds),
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
    if (!customerCartCacheEnabled) return false;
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
      await command(client.expire(revisionKey, customerCartTtlSeconds));
      return true;
    } catch (error) {
      customerCartInvalidationPending = true;
      logCacheError("Unable to invalidate the customer cart cache; MySQL remains authoritative.", error);
      return false;
    }
  };

  const invalidateAllCustomerCarts = async () => {
    if (!customerCartCacheEnabled) return false;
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

  const getCustomerStatus = async (namespace, userId) => {
    if (!customerStatusCacheEnabled) return null;
    if (!namespace || userId === undefined || userId === null || String(userId).length === 0) {
      return null;
    }

    try {
      const generation = await ensureCustomerStatusGeneration();
      if (generation === null) return null;

      const digest = createDigest({ namespace: String(namespace), userId: String(userId) });
      const key = `${CACHE_PREFIX}:customer-status:data:${generation}:${digest}`;
      const value = await command(client.get(key));
      if (value === null) return { hit: false, generation };

      const currentGeneration = await getCustomerStatusGeneration();
      if (currentGeneration !== generation) return { hit: false, generation: currentGeneration };

      try {
        const json = await inflateRawAsync(Buffer.from(value, "base64"));
        const data = JSON.parse(json.toString("utf8"));
        await command(client.zAdd(CUSTOMER_STATUS_LRU_KEY, [{ score: Date.now(), value: key }]));
        await command(client.expire(key, customerStatusTtlSeconds));
        const confirmedGeneration = await getCustomerStatusGeneration();
        if (confirmedGeneration !== generation) {
          return { hit: false, generation: confirmedGeneration };
        }
        return { hit: true, data, generation };
      } catch (error) {
        logCacheError("Invalid customer status cache entry; falling back to the database.", error);
        await command(client.del(key));
        await command(client.zRem(CUSTOMER_STATUS_LRU_KEY, key));
        return { hit: false, generation };
      }
    } catch (error) {
      logCacheError("Customer status Redis cache unavailable; falling back to the database.", error);
      return null;
    }
  };

  const trimCustomerStatusEntries = async () => {
    const count = await command(client.zCard(CUSTOMER_STATUS_LRU_KEY));
    if (count <= customerStatusMaxEntries) return;
    const oldestKeys = await command(
      client.zRange(CUSTOMER_STATUS_LRU_KEY, 0, count - customerStatusMaxEntries - 1),
    );
    for (const key of oldestKeys) {
      await command(client.del(key));
      await command(client.zRem(CUSTOMER_STATUS_LRU_KEY, key));
    }
  };

  const setCustomerStatus = async (namespace, userId, data, expectedGeneration) => {
    if (!customerStatusCacheEnabled) return false;
    if (!namespace || userId === undefined || userId === null || String(userId).length === 0) {
      return false;
    }
    if (expectedGeneration === undefined || expectedGeneration === null) return false;

    try {
      const generation = await ensureCustomerStatusGeneration();
      if (generation === null || generation !== expectedGeneration) return false;

      const digest = createDigest({ namespace: String(namespace), userId: String(userId) });
      const key = `${CACHE_PREFIX}:customer-status:data:${generation}:${digest}`;
      const compressed = await deflateRawAsync(Buffer.from(JSON.stringify(data), "utf8"));
      if (compressed.byteLength > customerStatusMaxEntryBytes) return false;

      const written = await command(client.eval(SET_CUSTOMER_STATUS_IF_CURRENT_SCRIPT, {
        keys: [CUSTOMER_STATUS_GENERATION_KEY, CUSTOMER_STATUS_LRU_KEY],
        arguments: [
          String(expectedGeneration),
          key,
          compressed.toString("base64"),
          String(customerStatusTtlSeconds),
          String(Date.now()),
        ],
      }));
      if (!written) return false;
      await trimCustomerStatusEntries();
      return true;
    } catch (error) {
      logCacheError("Unable to update customer status cache; MySQL remains authoritative.", error);
      return false;
    }
  };

  const invalidateCustomerStatusCaches = async () => {
    if (!customerStatusCacheEnabled) return false;
    if (!(await connect())) {
      customerStatusInvalidationPending = true;
      return false;
    }
    try {
      await command(client.incr(CUSTOMER_STATUS_GENERATION_KEY));
      customerStatusInvalidationPending = false;
      return true;
    } catch (error) {
      customerStatusInvalidationPending = true;
      logCacheError("Unable to invalidate customer status caches; MySQL remains authoritative.", error);
      return false;
    }
  };

  const getPortalNotificationCache = async (cacheKey) => {
    if (!portalNotificationCacheEnabled) return null;
    if (!cacheKey || typeof cacheKey !== "object") return null;

    try {
      const generation = await ensurePortalNotificationGeneration();
      if (generation === null) return null;

      const digest = createDigest(cacheKey);
      const key = `${CACHE_PREFIX}:portal-notification:data:${generation}:${digest}`;
      const value = await command(client.get(key));
      if (value === null) return { hit: false, generation };

      const currentGeneration = await getPortalNotificationGeneration();
      if (currentGeneration !== generation) return { hit: false, generation: currentGeneration };

      try {
        const json = await inflateRawAsync(Buffer.from(value, "base64"));
        const data = JSON.parse(json.toString("utf8"));
        await command(client.zAdd(PORTAL_NOTIFICATION_LRU_KEY, [{ score: Date.now(), value: key }]));
        await command(client.expire(key, portalNotificationTtlSeconds));
        const confirmedGeneration = await getPortalNotificationGeneration();
        if (confirmedGeneration !== generation) {
          return { hit: false, generation: confirmedGeneration };
        }
        return { hit: true, data, generation };
      } catch (error) {
        logCacheError("Invalid portal notification cache entry; falling back to the database.", error);
        await command(client.del(key));
        await command(client.zRem(PORTAL_NOTIFICATION_LRU_KEY, key));
        return { hit: false, generation };
      }
    } catch (error) {
      logCacheError("Portal notification Redis cache unavailable; falling back to the database.", error);
      return null;
    }
  };

  const trimPortalNotificationEntries = async () => {
    const count = await command(client.zCard(PORTAL_NOTIFICATION_LRU_KEY));
    if (count <= portalNotificationMaxEntries) return;
    const oldestKeys = await command(
      client.zRange(PORTAL_NOTIFICATION_LRU_KEY, 0, count - portalNotificationMaxEntries - 1),
    );
    for (const key of oldestKeys) {
      await command(client.del(key));
      await command(client.zRem(PORTAL_NOTIFICATION_LRU_KEY, key));
    }
  };

  const setPortalNotificationCache = async (cacheKey, data, expectedGeneration) => {
    if (!portalNotificationCacheEnabled) return false;
    if (!cacheKey || typeof cacheKey !== "object" || expectedGeneration === undefined ||
        expectedGeneration === null) return false;

    try {
      const generation = await ensurePortalNotificationGeneration();
      if (generation === null || generation !== expectedGeneration) return false;

      const serialized = JSON.stringify(data);
      if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > portalNotificationMaxValueBytes) {
        return false;
      }
      const compressed = await deflateRawAsync(Buffer.from(serialized, "utf8"));
      if (compressed.byteLength > portalNotificationMaxEntryBytes) return false;

      const digest = createDigest(cacheKey);
      const key = `${CACHE_PREFIX}:portal-notification:data:${generation}:${digest}`;
      const written = await command(client.eval(SET_PORTAL_NOTIFICATION_IF_CURRENT_SCRIPT, {
        keys: [PORTAL_NOTIFICATION_GENERATION_KEY, PORTAL_NOTIFICATION_LRU_KEY],
        arguments: [
          String(expectedGeneration),
          key,
          compressed.toString("base64"),
          String(portalNotificationTtlSeconds),
          String(Date.now()),
        ],
      }));
      if (!written) return false;
      await trimPortalNotificationEntries();
      return true;
    } catch (error) {
      logCacheError("Unable to update portal notification cache; MySQL remains authoritative.", error);
      return false;
    }
  };

  const invalidatePortalNotificationCaches = async () => {
    if (!portalNotificationCacheEnabled) return false;
    if (!(await connect())) {
      portalNotificationInvalidationPending = true;
      return false;
    }
    try {
      await command(client.incr(PORTAL_NOTIFICATION_GENERATION_KEY));
      portalNotificationInvalidationPending = false;
      return true;
    } catch (error) {
      portalNotificationInvalidationPending = true;
      logCacheError("Unable to invalidate portal notification caches; MySQL remains authoritative.", error);
      return false;
    }
  };

  const namespaceTtl = (namespace) => {
    if (namespace === "storefront-collections" || namespace === "storefront-collection") {
      return collectionsTtlSeconds;
    }
    if (namespace === "nepal-location-lookups") return locationLookupsTtlSeconds;
    if (namespace === "ncm-branches") return ncmBranchesTtlSeconds;
    return ttlSeconds;
  };

  const middleware = (namespace) => (req, res, next) => {
    if (req.auth?.role === "ADMIN") return next();
    if (!responseCacheEnabled) return next();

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
          void set(snapshot, body).catch((error) => {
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
    getCustomerStatus,
    setCustomerStatus,
    invalidateCustomerStatusCaches,
    getPortalNotificationCache,
    setPortalNotificationCache,
    invalidatePortalNotificationCaches,
    middleware,
    prepareKey,
    set,
    setCustomerCart,
  };
};

const redisUrl = String(process.env.REDIS_URL || "").trim();
const cacheConfiguration = parseStorefrontRedisCacheConfig(process.env);
if (cacheConfiguration.validationErrors.length) {
  logger.error("Storefront Redis cache configuration is invalid; Redis caching is disabled.", {
    variables: cacheConfiguration.validationErrors,
  });
}
const redisCacheEnabled = cacheConfiguration.enabled;
let redisClient = null;
if (redisCacheEnabled && redisUrl) {
  try {
    redisClient = createClient({
      url: redisUrl,
      socket: { connectTimeout: cacheConfiguration.connectTimeoutMs },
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
    if (now - lastConnectionErrorAt < cacheConfiguration.logIntervalMs) return;
    lastConnectionErrorAt = now;
    logger.warn("Storefront Redis connection error; API requests will use MySQL until Redis recovers.", {
      error: error.message,
    });
  });
}

const storefrontCache = createStorefrontRedisCache({
  client: redisClient,
  config: cacheConfiguration,
  log: logger,
});

export const connectStorefrontRedisCache = async () => {
  if (!redisClient) {
    if (!redisCacheEnabled) {
      logger.info("Storefront Redis cache is disabled by configuration.");
    } else if (!redisUrl) {
      logger.warn("Storefront Redis cache is disabled; configure REDIS_URL to enable it.");
    }
    return false;
  }
  return storefrontCache.connect();
};

export const closeStorefrontRedisCache = async () => {
  if (redisClient?.isOpen) await redisClient.quit();
};

export const storefrontResponseCache = (namespace) => storefrontCache.middleware(namespace);
export const invalidateStorefrontRedisCache = () => storefrontCache.invalidate();
export const getCachedCustomerCart = (userId) => storefrontCache.getCustomerCart(userId);
export const cacheCustomerCart = (userId, cartData, expectedVersion) =>
  storefrontCache.setCustomerCart(userId, cartData, expectedVersion);
export const invalidateCustomerCartCache = (userId) => storefrontCache.invalidateCustomerCart(userId);
export const invalidateAllCustomerCartCaches = () => storefrontCache.invalidateAllCustomerCarts();
export const getCachedCustomerStatus = (namespace, userId) =>
  storefrontCache.getCustomerStatus(namespace, userId);
export const cacheCustomerStatus = (namespace, userId, data, expectedGeneration) =>
  storefrontCache.setCustomerStatus(namespace, userId, data, expectedGeneration);
export const invalidateCustomerStatusCaches = () => storefrontCache.invalidateCustomerStatusCaches();
export const getCachedPortalNotificationData = (cacheKey) =>
  storefrontCache.getPortalNotificationCache(cacheKey);
export const cachePortalNotificationData = (cacheKey, data, expectedGeneration) =>
  storefrontCache.setPortalNotificationCache(cacheKey, data, expectedGeneration);
export const invalidatePortalNotificationCaches = () =>
  storefrontCache.invalidatePortalNotificationCaches();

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

const CUSTOMER_STATUS_MUTATION_PREFIXES = [
  "/api/marketing-cards",
  "/api/loyalty",
  "/api/order",
  "/api/returns",
  "/api/distributor",
  "/api/manufacturer",
  "/api/delivery",
  "/api/delivery-job",
  "/api/order-assignment",
  "/api/assignment",
  "/api/ncm-webhook",
  "/webhooks",
];

export const shouldInvalidateCustomerStatusCache = (method, path) => {
  const normalizedMethod = String(method || "").toUpperCase();
  const normalizedPath = String(path || "").split("?")[0];
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(normalizedMethod)) return false;
  return CUSTOMER_STATUS_MUTATION_PREFIXES.some(
    (prefix) => normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`),
  );
};

const PORTAL_NOTIFICATION_MUTATION_PREFIXES = [
  "/api/admin",
  "/api/portal-notifications",
  "/api/product",
  "/api/order",
  "/api/order-assignment",
  "/api/assignment",
  "/api/returns",
  "/api/distributor",
  "/api/stock-transfers",
  "/api/manufacturer",
  "/api/manufacturer-production",
  "/api/delivery",
  "/api/delivery-job",
  "/api/ncm-webhook",
  "/webhooks",
];

export const shouldInvalidatePortalNotificationCache = (method, path) => {
  const normalizedMethod = String(method || "").toUpperCase();
  const normalizedPath = String(path || "").split("?")[0];
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(normalizedMethod)) return false;
  if (normalizedMethod === "POST" && READ_ONLY_POST_PATHS.has(normalizedPath)) return false;
  return PORTAL_NOTIFICATION_MUTATION_PREFIXES.some(
    (prefix) => normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`),
  );
};
