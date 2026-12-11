import { logger } from "../utils/logger.js";

const getSafeStatusCode = (error) => {
  const statusCode = Number(error?.statusCode || error?.status);
  return Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : 500;
};

export const createApiErrorHandler = (log = logger) => (error, req, res, next) => {
  if (res.headersSent) return next(error);

  const statusCode = getSafeStatusCode(error);
  const isCorsRejection = error?.code === "CORS_ORIGIN_DENIED";
  const correlationId = req.correlationId || null;

  if (isCorsRejection) {
    log.warn("CORS request rejected.", {
      correlationId,
      method: req.method,
      path: req.path,
      origin: String(req.get?.("origin") || "").slice(0, 512),
    });
  } else {
    log.error("Unhandled request middleware error.", {
      correlationId,
      method: req.method,
      path: req.path,
      statusCode,
      errorName: error?.name || "Error",
      errorCode: error?.code || null,
      errorType: error?.type || null,
    });
  }

  if (isCorsRejection) {
    res.vary("Origin");
    res.set({
      "Cache-Control": "no-store, private, max-age=0",
      "CDN-Cache-Control": "no-store",
      "Surrogate-Control": "no-store",
    });
    return res.status(403).json({
      success: false,
      message: "Origin is not allowed.",
      code: "CORS_ORIGIN_DENIED",
      correlationId,
    });
  }

  return res.status(statusCode).json({
    success: false,
    message: statusCode >= 500
      ? "An unexpected server error occurred."
      : "The request could not be completed.",
    code: statusCode >= 500 ? "INTERNAL_SERVER_ERROR" : "REQUEST_ERROR",
    correlationId,
  });
};

export const apiErrorHandler = createApiErrorHandler();
