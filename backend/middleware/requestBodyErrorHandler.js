import { logger } from "../utils/logger.js";

export const requestBodyErrorHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);

  if (error?.type === "entity.too.large") {
    logger.warn("Request body exceeded the configured limit.", {
      correlationId: _req.correlationId || null,
      method: _req.method,
      path: _req.path,
      errorType: error.type,
    });
    return res.status(413).json({
      success: false,
      message: "Request body exceeds the allowed size.",
      code: "REQUEST_BODY_TOO_LARGE",
    });
  }

  if (error?.type === "entity.parse.failed") {
    logger.warn("Request body contained invalid JSON.", {
      correlationId: _req.correlationId || null,
      method: _req.method,
      path: _req.path,
      errorType: error.type,
    });
    return res.status(400).json({
      success: false,
      message: "Request body is not valid JSON.",
      code: "INVALID_JSON_BODY",
    });
  }

  return next(error);
};
