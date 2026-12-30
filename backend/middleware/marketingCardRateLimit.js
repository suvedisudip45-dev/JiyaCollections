import { TOO_MANY_REQUESTS_MESSAGE } from "../utils/rateLimitMessage.js";
import { logger } from "../utils/logger.js";
import { consumeSharedRateLimit } from "./authRateLimit.js";

const WINDOW_MS = 15 * 60 * 1000;
const LIMITS = { link: 10, scan: 20, redeem: 20 };

const reject = (res, retryAfter) => {
  res.set("Retry-After", String(retryAfter));
  return res.status(429).json({
    success: false,
    message: TOO_MANY_REQUESTS_MESSAGE,
    code: "MARKETING_CARD_RATE_LIMITED",
  });
};

const unavailable = (res) => res.status(503).json({
  success: false,
  message: "Marketing card operations are temporarily unavailable.",
  code: "MARKETING_CARD_RATE_LIMIT_UNAVAILABLE",
});

export const createMarketingCardRateLimiter = ({
  sharedStore = { consume: consumeSharedRateLimit },
  isProduction = () => process.env.NODE_ENV === "production",
  now = Date.now,
} = {}) => {
  const windows = new Map();

  const cleanupExpired = (currentTime) => {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= currentTime) windows.delete(key);
    }
  };

  return (operation) => (req, res, next) => {
    const limit = LIMITS[operation] || 20;
    const identity = req.userId || req.ip || "anonymous";
    const key = `marketing-card:${operation}:${identity}`;

    const production = typeof isProduction === "function" ? isProduction() : isProduction;
    if (production) {
      void sharedStore.consume(`marketing-card:${operation}`, identity, limit, WINDOW_MS)
        .then((retryAfter) => {
          if (retryAfter === null) return unavailable(res);
          if (retryAfter > 0) return reject(res, retryAfter);
          return next();
        })
        .catch((error) => {
          logger.error("Shared marketing-card rate-limit check failed.", {
            operation,
            errorName: error?.name || "RedisError",
          });
          return unavailable(res);
        });
      return undefined;
    }

    const currentTime = now();
    cleanupExpired(currentTime);
    const current = windows.get(key) || { count: 0, resetAt: currentTime + WINDOW_MS };
    if (current.count >= limit) {
      return reject(res, Math.max(1, Math.ceil((current.resetAt - currentTime) / 1000)));
    }
    current.count += 1;
    windows.set(key, current);
    return next();
  };
};

const marketingCardRateLimit = createMarketingCardRateLimiter();

export default marketingCardRateLimit;
