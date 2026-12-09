import axios from "axios";

const CACHE_TTL_MS = 10000;
const MAX_CACHE_ENTRIES = 100;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 5000;
const entries = new Map();
const inFlightRequests = new Map();
const retryDelays = new Map();
let cacheGeneration = 0;

const isRedisBackedCatalogRequest = (config) => {
  const requestUrl = `${config.baseURL || ""}${config.url || ""}`;
  return /\/api\/(?:product\/list|category\/(?:list|navigation)|subcategory\/list|color\/list|storefront-collections(?:\/[^?#]*)?|storefront-content)(?:[?#]|$)/.test(requestUrl);
};

const serialize = (value) => {
  if (value instanceof URLSearchParams) {
    return [...value.entries()].sort(([left], [right]) => left.localeCompare(right));
  }
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, serialize(value[key])]),
    );
  }
  return value;
};

const createCacheKey = (config, token, scope) => JSON.stringify([
  config.baseURL || "",
  config.url || "",
  serialize(config.params || {}),
  token || "",
  scope || "",
  config.headers?.get?.("accept") || config.headers?.Accept || config.headers?.accept || "",
]);

const cloneJson = (value) => JSON.parse(JSON.stringify(value));
const getRequestToken = (config, getAccessToken) => {
  const headers = config.headers;
  const explicitToken = headers?.get?.("token")
    || headers?.token
    || headers?.get?.("Authorization")
    || headers?.Authorization
    || "";
  return String(explicitToken).replace(/^Bearer\s+/i, "") || getAccessToken();
};
const isJsonResponse = (response) => {
  if (response.config.responseType && response.config.responseType !== "json") return false;
  const contentType = response.headers?.get?.("content-type")
    || response.headers?.["content-type"]
    || "";
  return /(?:application|text)\/[^;]*json|application\/[^;]+\+json/i.test(contentType)
    && response.data !== undefined;
};

const readEntry = (key) => {
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    entries.delete(key);
    return null;
  }
  entries.delete(key);
  entries.set(key, entry);
  return entry;
};

export const clearResponseCache = () => {
  entries.clear();
  inFlightRequests.clear();
  retryDelays.clear();
  cacheGeneration += 1;
};

export const installResponseCache = (client, getAccessToken, getScope = () => "") => {
  client.interceptors.request.use((config) => {
    if (!Number.isSafeInteger(config._responseCacheGeneration)) {
      config._responseCacheGeneration = cacheGeneration;
    }
    if (
      config.method?.toLowerCase() !== "get"
      || config.cacheResponse === false
      || (config.responseType && config.responseType !== "json")
    ) return config;

    const token = getRequestToken(config, getAccessToken);
    if (!token && config.withCredentials) return config;

    const key = createCacheKey(config, token, getScope());
    const shouldCache = !isRedisBackedCatalogRequest(config);
    const canCoalesce = !config.signal && !config.cancelToken;
    const baseAdapter = config._responseCacheBaseAdapter || axios.getAdapter(config.adapter);
    config._responseCacheBaseAdapter = baseAdapter;
    config.adapter = async (requestConfig) => {
      const cached = shouldCache ? readEntry(key) : null;
      if (cached) {
        return {
          data: cloneJson(cached.data),
          status: cached.status,
          statusText: cached.statusText,
          headers: cached.headers,
          config: requestConfig,
        };
      }

      const pendingRequest = canCoalesce ? inFlightRequests.get(key) : null;
      if (pendingRequest) {
        const response = await pendingRequest;
        return {
          ...response,
          data: isJsonResponse(response) ? cloneJson(response.data) : response.data,
          config: requestConfig,
        };
      }

      const requestGeneration = cacheGeneration;
      const networkRequest = Promise.resolve().then(() => baseAdapter(requestConfig));
      if (canCoalesce) inFlightRequests.set(key, networkRequest);
      try {
        const response = await networkRequest;
        if (
          shouldCache
          && requestGeneration === cacheGeneration
          && response.status >= 200
          && response.status < 300
          && isJsonResponse(response)
        ) {
          entries.delete(key);
          entries.set(key, {
            data: cloneJson(response.data),
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
            expiresAt: Date.now() + CACHE_TTL_MS,
          });
          while (entries.size > MAX_CACHE_ENTRIES) {
            entries.delete(entries.keys().next().value);
          }
        }
        return response;
      } finally {
        if (canCoalesce && inFlightRequests.get(key) === networkRequest) inFlightRequests.delete(key);
      }
    };
    return config;
  });

  client.interceptors.response.use(
    (response) => {
      if (response.config.method?.toLowerCase() !== "get") clearResponseCache();
      return response;
    },
    async (error) => {
      const config = error.config;
      const retryCount = Number(config?._transientRetryCount || 0);
      const status = error.response?.status;
      const isRetryableStatus = [408, 429, 502, 503, 504].includes(status);
      const isRetryableNetworkFailure = !error.response && (
        Boolean(error.request)
        || ["ECONNABORTED", "ETIMEDOUT", "ERR_NETWORK"].includes(error.code)
      );
      if (
        !config
        || config.method?.toLowerCase() !== "get"
        || axios.isCancel(error)
        || (!isRetryableStatus && !isRetryableNetworkFailure)
        || retryCount >= MAX_TRANSIENT_RETRIES
      ) {
        return Promise.reject(error);
      }

      const retryAfterHeader = error.response?.headers?.get?.("retry-after")
        || error.response?.headers?.["retry-after"];
      const retryAfterSeconds = Number(retryAfterHeader);
      const retryAfterDate = Date.parse(retryAfterHeader || "");
      const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
        ? retryAfterSeconds * 1000
        : Number.isFinite(retryAfterDate)
          ? Math.max(0, retryAfterDate - Date.now())
          : null;
      const exponentialCeiling = Math.min(MAX_RETRY_DELAY_MS, 250 * (2 ** retryCount));
      const delayMs = retryAfterMs === null
        ? Math.random() * exponentialCeiling
        : Math.min(MAX_RETRY_DELAY_MS, retryAfterMs) + Math.random() * 250;

      const retryGeneration = config._responseCacheGeneration;
      config._transientRetryCount = retryCount + 1;
      const retryKey = createCacheKey(
        config,
        getRequestToken(config, getAccessToken),
        getScope(),
      );
      let sharedDelay = retryDelays.get(retryKey);
      if (!sharedDelay) {
        sharedDelay = new Promise((resolve) => setTimeout(resolve, delayMs));
        retryDelays.set(retryKey, sharedDelay);
      }
      try {
        await sharedDelay;
      } finally {
        if (retryDelays.get(retryKey) === sharedDelay) retryDelays.delete(retryKey);
      }
      if (config.signal?.aborted || retryGeneration !== cacheGeneration) {
        return Promise.reject(new axios.CanceledError("Request canceled during retry backoff.", config));
      }
      return client(config);
    },
  );
};
