import { isOriginAllowed } from "../config/cors.js";

export const requireTrustedOrigin = (req, res, next) => {
  const origin = req.get?.("origin") || req.headers?.origin;
  if (!origin || !isOriginAllowed(origin)) {
    return res.status(403).json({
      success: false,
      message: "A trusted browser origin is required for this request.",
      code: "UNTRUSTED_ORIGIN",
    });
  }
  return next();
};
