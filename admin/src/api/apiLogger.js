const RESOURCE_SEGMENTS = new Set([
  "accounting",
  "applications",
  "assets",
  "batches",
  "branches",
  "campaigns",
  "categories",
  "customers",
  "deliveries",
  "delivery",
  "distributors",
  "expenses",
  "exchange",
  "exchanges",
  "fiscal-periods",
  "inventory",
  "journals",
  "manufacturers",
  "marketing-cards",
  "ncm",
  "notifications",
  "offers",
  "order",
  "orders",
  "partners",
  "permissions",
  "products",
  "returns",
  "roles",
  "stock-transfers",
  "tax",
  "users",
]);
const STATIC_ROUTE_SEGMENTS = new Set([
  "analytics",
  "count",
  "export",
  "list",
  "search",
  "stats",
  "summary",
]);
const installedClients = new WeakSet();
const DYNAMIC_SEGMENT = /^(?:\d+|[a-f\d]{24}|[a-f\d-]{36})$/i;

const emit = (level, event, details) => {
  console[level]("[admin.api]", { event, ...details });
};

const safeRoutePath = (config = {}) => {
  try {
    const base = config.baseURL || globalThis.location?.origin || "http://localhost";
    const pathname = new URL(config.url || "", base).pathname;
    let previousSegment = "";
    return pathname.split("/").map((rawSegment) => {
      if (!rawSegment) return rawSegment;
      let segment = rawSegment;
      try {
        segment = decodeURIComponent(rawSegment);
      } catch {
        return ":param";
      }
      const dynamicByParent = RESOURCE_SEGMENTS.has(previousSegment.toLowerCase()) &&
        !STATIC_ROUTE_SEGMENTS.has(segment.toLowerCase());
      if (
        dynamicByParent ||
        DYNAMIC_SEGMENT.test(segment) ||
        segment.includes("@") ||
        segment.length >= 24
      ) {
        previousSegment = ":param";
        return ":param";
      }
      previousSegment = segment;
      return segment;
    }).join("/");
  } catch {
    return "unknown";
  }
};

const getRequestDetails = (config = {}) => ({
  method: String(config.method || "GET").toUpperCase(),
  route: safeRoutePath(config),
  durationMs: Math.max(0, Date.now() - (config.__adminApiStartedAt || Date.now())),
});

const logResponse = (response) => {
  const details = {
    ...getRequestDetails(response.config),
    status: response.status ?? null,
  };
  if (response.data?.success === false) {
    emit("warn", "api.response.rejected", details);
  } else {
    emit("info", "api.response.completed", details);
  }
};

const logFailure = (error, client) => {
  const status = error?.response?.status ?? null;
  if (client.isCancel?.(error) || error?.code === "ERR_CANCELED") {
    emit("info", "api.request.cancelled", {
      ...getRequestDetails(error?.config),
      status,
    });
    return;
  }
  emit(status >= 400 && status < 500 ? "warn" : "error", "api.request.failed", {
    ...getRequestDetails(error?.config),
    status,
    errorCode: error?.code || error?.name || "REQUEST_FAILED",
  });
};

export const installApiLogging = (client) => {
  if (!client || installedClients.has(client)) return;
  installedClients.add(client);
  client.interceptors.request.use((config) => {
    config.__adminApiStartedAt = Date.now();
    return config;
  });
  client.interceptors.response.use(
    (response) => {
      logResponse(response);
      return response;
    },
    (error) => {
      logFailure(error, client);
      return Promise.reject(error);
    },
  );
};

export const runLoggedFetch = async ({ operation, method, request }) => {
  const startedAt = Date.now();
  const details = {
    method: String(method || "GET").toUpperCase(),
    route: operation,
  };
  try {
    const response = await request();
    const responseDetails = {
      ...details,
      status: response.status,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    if (!response.ok) {
      emit(response.status >= 500 ? "error" : "warn", "api.response.rejected", responseDetails);
    } else {
      emit("info", "api.response.completed", responseDetails);
    }
    return response;
  } catch (error) {
    emit("error", "api.request.failed", {
      ...details,
      status: null,
      errorCode: error?.code || error?.name || "REQUEST_FAILED",
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    throw error;
  }
};
