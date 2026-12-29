const emit = (level, event, details) => {
  console[level]("[orders.api]", { event, ...details });
};

export const runLoggedApiRequest = async ({ operation, method, request }) => {
  const startedAt = Date.now();
  const context = {
    scope: "customer.orders",
    operation,
    method,
  };

  try {
    const response = await request();
    const details = {
      ...context,
      status: response?.status ?? null,
      durationMs: Math.max(0, Date.now() - startedAt),
    };

    if (response?.data?.success === false) {
      emit("warn", "api.response.rejected", details);
    } else {
      emit("info", "api.response.completed", details);
    }

    return response;
  } catch (error) {
    const status = error?.response?.status ?? null;
    emit(status >= 400 && status < 500 ? "warn" : "error", "api.request.failed", {
      ...context,
      status,
      errorCode: error?.code || error?.name || "REQUEST_FAILED",
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    throw error;
  }
};

export const trackFrontendEvent = (action) => {
  console.info("[orders.track]", {
    event: "ui.action",
    scope: "customer.orders",
    action,
  });
};

export const logFrontendWarning = (event) => {
  emit("warn", event, { scope: "customer.orders" });
};
