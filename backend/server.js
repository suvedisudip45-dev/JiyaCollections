import express from "express";
import cors from "cors";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import "dotenv/config";
import { flushLogs, logger } from "./utils/logger.js";
import { createCorsOptions } from "./config/cors.js";
import connectDB, { prisma } from "./config/db.js";
import connectCloudinary from "./config/cloudinary.js";
import { validateJwtConfig } from "./config/jwt.js";
import userRouter from "./routes/userRoute.js";
import productRouter from "./routes/productRoute.js";
import comboBundleRouter from "./routes/comboBundleRoute.js";
import cartRouter from "./routes/cartRoute.js";
import orderRouter from "./routes/orderRoute.js";
import categoryRouter from "./routes/categoryRoute.js";
import subCategoryRouter from "./routes/subCategoryRoute.js";
import colorRouter from "./routes/colorRoute.js";
import reviewRouter from "./routes/reviewRoute.js";
import shippingRouter from "./routes/shippingRoute.js";
import loyaltyRouter from "./routes/loyaltyRoute.js";
import customerRouter from "./routes/customerRoute.js";
import offerRouter from "./routes/offerRoute.js";
import cogsRouter from "./routes/cogsRoute.js";
import financialRouter from "./routes/financialRoute.js";
import returnsRouter from "./routes/returnsRoute.js";
import accountingRouter from "./routes/accountingRoute.js";
import manufacturerRouter from "./routes/manufacturerRoute.js";
import manufacturerInventoryRouter from "./routes/manufacturerInventoryRoute.js";
import manufacturerProductionRouter from "./routes/manufacturerProductionRoute.js";
import orderAssignmentRouter from "./routes/orderAssignmentRoute.js";
import distributorRouter from "./routes/distributorRoute.js";
import driverRouter from "./routes/driverRoute.js";
import adminDistributorApplicationRouter from "./routes/adminDistributorApplicationRoute.js";
import adminDistributorRateRouter, { adminDistributorFinanceRouter } from "./routes/adminDistributorRateRoute.js";
import adminDistributorDetailRouter from "./routes/adminDistributorDetailRoute.js";
import adminManufacturerDetailRouter from "./routes/adminManufacturerDetailRoute.js";
import adminManufacturerSettlementRouter from "./routes/adminManufacturerSettlementRoute.js";
import inventoryLedgerRouter from "./routes/inventoryLedgerRoute.js";
import adminStockTransferReconciliationRouter from "./routes/adminStockTransferReconciliationRoute.js";
import stockTransferRouter from "./routes/stockTransferRoute.js";
import adminGoodsRouter from "./routes/adminGoodsRoute.js";
import expenseRouter from "./routes/expenseRoute.js";
import deliveryRouter from "./routes/deliveryRoute.js";
import personalizedLetterRouter from "./routes/personalizedLetterRoute.js";
import storyLetterAdminRouter from "./routes/storyLetterAdminRoute.js";
import marketingCardRouter from "./routes/marketingCardRoute.js";
import productSalesAnalyticsRouter from "./routes/productSalesAnalyticsRoute.js";
import discountAnalyticsRouter from "./routes/discountAnalyticsRoute.js";
import platformFeatureRouter from "./routes/platformFeatureRoute.js";
import storefrontContentRouter from "./routes/storefrontContentRoute.js";
import storefrontCollectionRouter from "./routes/storefrontCollectionRoute.js";
import authRouter from "./routes/authRoute.js";
import accessManagementRouter from "./routes/accessManagementRoute.js";
import locationPricingRouter from "./routes/locationPricingRoute.js";
import locationLookupRouter from "./routes/locationLookupRoute.js";
import notificationRouter from "./routes/notificationRoute.js";
import portalNotificationRouter from "./routes/portalNotificationRoute.js";
import { adminGiftRouter, distributorGiftRouter } from "./routes/giftRoute.js";
import sanitizeMiddleware from "./middleware/sanitize.js";
import { startDeliveryAccountingOutboxWorker } from "./services/accountingOutboxService.js";
import { startSystemAuditOutboxWorker } from "./services/auditService.js";
import { syncAllProductsStock } from "./services/stockSyncService.js";
import {
  createReadinessHandler,
  createUptimeHandler,
  livenessHandler,
  markApplicationInitialized,
  setStockProjectionStatus,
} from "./services/runtimeStatus.js";
import { invalidatePrismaQueryCache } from "./utils/prismaQueryCache.js";
import {
  invalidateAllCustomerCartCaches,
  connectStorefrontRedisCache,
  closeStorefrontRedisCache,
  invalidateStorefrontRedisCache,
  invalidateCustomerStatusCaches,
  invalidatePortalNotificationCaches,
  shouldInvalidateStorefrontCache,
  shouldInvalidateCustomerStatusCache,
  shouldInvalidatePortalNotificationCache,
} from "./services/storefrontRedisCache.js";
import { requestBodyErrorHandler } from "./middleware/requestBodyErrorHandler.js";
import { apiErrorHandler } from "./middleware/apiErrorHandler.js";
import { startRuntimeTelemetry, trackActiveRequest } from "./utils/runtimeTelemetry.js";
import { closeAuthRateLimitStore, connectAuthRateLimitStore } from "./middleware/authRateLimit.js";

// App Config
const app = express();
app.disable("x-powered-by");
const port = process.env.PORT || 4000;
let httpServer = null;
let stopRuntimeTelemetry = null;
let shutdownPromise = null;
let stockSyncPromise = null;

const startServer = async () => {
  validateJwtConfig();
  const [, connected] = await Promise.all([
    connectAuthRateLimitStore(),
    connectDB(),
  ]);
  if (!connected) throw new Error("Database connection is required before startup.");
  await connectCloudinary();

  markApplicationInitialized();
  setStockProjectionStatus("syncing");
  httpServer = app.listen(port, () => {
    logger.info("Server started", { port });
  });
  stopRuntimeTelemetry = startRuntimeTelemetry({ database: prisma });

  void (async () => {
    await connectStorefrontRedisCache();
    await Promise.allSettled([
      invalidateAllCustomerCartCaches(),
      invalidateCustomerStatusCaches(),
      invalidatePortalNotificationCaches(),
      invalidateStorefrontRedisCache(),
    ]);
    startSystemAuditOutboxWorker();
    startDeliveryAccountingOutboxWorker();
  })().catch((error) => {
    logger.error("Deferred server initialization failed.", {
      error: error.message,
      name: error.name,
    });
  });

  stockSyncPromise = syncAllProductsStock()
    .then((syncedCount) => {
      setStockProjectionStatus("ready");
      logger.info("Startup stock projection synchronization completed.", { syncedCount });
      void invalidateStorefrontRedisCache().catch((error) => {
        logger.error("Unable to invalidate storefront Redis cache after stock synchronization.", {
          error: error.message,
        });
      });
    })
    .catch((error) => {
      setStockProjectionStatus("failed");
      logger.error("Startup stock projection synchronization failed.", {
        error: error.message,
        name: error.name,
      });
    });
};

// Middleware
app.use((req, res, next) => {
  const suppliedId = String(req.headers["x-correlation-id"] || "").trim();
  req.correlationId = /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedId) ? suppliedId : randomUUID();
  res.setHeader("X-Correlation-ID", req.correlationId);
  next();
});

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
  next();
});

app.use((req, res, next) => {
  const start = Date.now();
  res.once("finish", () => {
    const durationMs = Date.now() - start;
    logger.request(req, res, durationMs);
  });
  next();
});

app.use(trackActiveRequest);
app.use(cors(createCorsOptions()));

app.use(express.json({ limit: "1mb" }));

app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const invalidatesStorefrontCache = shouldInvalidateStorefrontCache(req.method, req.path);
  const invalidatesCustomerStatus = shouldInvalidateCustomerStatusCache(req.method, req.path);
  const invalidatesPortalNotifications = shouldInvalidatePortalNotificationCache(req.method, req.path);
  const invalidatesCustomerCartCaches =
    invalidatesStorefrontCache && req.path.startsWith("/api/product/");
  let cacheInvalidation;
  const invalidateCachesAfterMutation = () => {
    if (!cacheInvalidation) {
      const invalidations = [];
      if (invalidatesStorefrontCache) {
        invalidations.push(invalidateStorefrontRedisCache());
      }
      if (invalidatesCustomerCartCaches) {
        invalidations.push(invalidateAllCustomerCartCaches());
      }
      if (invalidatesCustomerStatus) {
        invalidations.push(invalidateCustomerStatusCaches());
      }
      cacheInvalidation = Promise.all(invalidations).catch((error) => {
        logger.error("Unable to invalidate Redis caches after a successful mutation.", {
          method: req.method,
          path: req.path,
          error: error.message,
        });
      });
    }
    return cacheInvalidation;
  };

  if (invalidatesStorefrontCache || invalidatesCustomerStatus) {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        void invalidateCachesAfterMutation().finally(() => originalJson(body));
        return res;
      }
      return originalJson(body);
    };
    res.once("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        void invalidateCachesAfterMutation();
      }
    });
  }

  if (invalidatesPortalNotifications) {
    let notificationInvalidation;
    const invalidateNotificationCache = () => {
      if (!notificationInvalidation) {
        notificationInvalidation = invalidatePortalNotificationCaches().catch((error) => {
          logger.error("Unable to invalidate portal notification Redis cache after mutation.", {
            method: req.method,
            path: req.path,
            error: error.message,
          });
        });
      }
      return notificationInvalidation;
    };
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        void invalidateNotificationCache();
      }
      return originalJson(body);
    };
    res.once("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        void invalidateNotificationCache();
      }
    });
  }

  res.once("finish", () => {
    if (res.statusCode >= 200 && res.statusCode < 400) invalidatePrismaQueryCache();
  });
  next();
});

app.use(sanitizeMiddleware);

app.get("/health", createReadinessHandler());
app.get("/health/live", livenessHandler);
app.get("/health/ready", createReadinessHandler());
app.get("/health/uptime", createUptimeHandler());
app.get("/api/health/uptime", createUptimeHandler());
app.get("/api/health/uptime/database", createUptimeHandler({
  checkName: "database_context",
  check: (database) => database.$queryRaw`SELECT DATABASE()`,
}));
app.get("/api/health/uptime/products", createUptimeHandler({
  checkName: "products",
  check: (database) => database.product.findFirst({ select: { id: true } }),
}));
app.get("/api/health/uptime/inventory", createUptimeHandler({
  checkName: "inventory_skus",
  check: (database) => database.inventorySku.findFirst({ select: { id: true } }),
}));

//  Api Endpoints
app.use("/api/auth", authRouter);
app.use("/api/distributor", distributorRouter);
app.use("/api/driver", driverRouter);
app.use("/api/admin/distributor-applications", adminDistributorApplicationRouter);
app.use("/api/admin/distributor-rates", adminDistributorRateRouter);
app.use("/api/admin/distributor-finance", adminDistributorFinanceRouter);
app.use("/api/admin/distributors", adminDistributorDetailRouter);
app.use("/api/admin/manufacturers", adminManufacturerDetailRouter);
app.use("/api/admin/finance", adminManufacturerSettlementRouter);
app.use("/api/admin/inventory-ledger", inventoryLedgerRouter);
app.use("/api/admin/accounting", adminStockTransferReconciliationRouter);
app.use("/api/stock-transfers", stockTransferRouter);
app.use("/api/admin-goods", adminGoodsRouter);
app.use("/api/admin/access", accessManagementRouter);
app.use("/api/admin", locationPricingRouter);
app.use("/api/admin/product-analytics", productSalesAnalyticsRouter);
app.use("/api/admin/discount-analytics", discountAnalyticsRouter);
app.use("/api/lookups", locationLookupRouter);
app.use("/api/admin/gifts", adminGiftRouter);
app.use("/api/notifications", notificationRouter);
app.use("/api/portal-notifications", portalNotificationRouter);
app.use("/api/distributor/gifts", distributorGiftRouter);
app.use("/api/user", userRouter);
app.use("/api/product", productRouter);
app.use("/api/combo-bundles", comboBundleRouter);
app.use("/api/cart", cartRouter);
app.use("/api/order", orderRouter);
app.use("/api/category", categoryRouter);
app.use("/api/subcategory", subCategoryRouter);
app.use("/api/color", colorRouter);
app.use("/api/review", reviewRouter);
app.use("/api/shipping", shippingRouter);
app.use("/api/loyalty", loyaltyRouter);
app.use("/api/customer", customerRouter);
app.use("/api/offer", offerRouter);
app.use("/api/cogs", cogsRouter);
app.use("/api/finance", financialRouter);
app.use("/api/returns", returnsRouter);
app.use("/api/accounting", accountingRouter);
// Manufacturer system
app.use("/api/manufacturer", manufacturerRouter);
app.use("/api/manufacturer-inventory", manufacturerInventoryRouter);
app.use("/api/manufacturer-production", manufacturerProductionRouter);
app.use("/api/assignment", orderAssignmentRouter);
app.use("/api/order-assignment", orderAssignmentRouter);
app.use("/api/expense", expenseRouter);
app.use("/api/delivery", deliveryRouter);
app.use("/api/delivery-job", deliveryRouter);
app.use("/api/personalized-letter", personalizedLetterRouter);
app.use("/api/admin/story-letter", storyLetterAdminRouter);
app.use("/api/marketing-cards", marketingCardRouter);
app.use("/api/features", platformFeatureRouter);
app.use("/api/storefront-content", storefrontContentRouter);
app.use("/api/storefront-collections", storefrontCollectionRouter);
app.use("/webhooks", deliveryRouter);
app.use("/api/ncm-webhook", deliveryRouter);

app.get("/", (req, res) => {
  res.send("API Working");
});

app.use(requestBodyErrorHandler);
app.use(apiErrorHandler);

process.on("uncaughtExceptionMonitor", (error, origin) => {
  logger.error("Uncaught exception observed; Node.js will terminate.", {
    origin,
    errorName: error?.name || "Error",
    errorCode: error?.code || null,
  });
});

const shutdown = (signal) => {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    logger.info("Graceful shutdown started.", { signal });
    stopRuntimeTelemetry?.();

    const forceExitTimer = setTimeout(() => {
      logger.error("Graceful shutdown exceeded its 15-second deadline.", { signal });
      httpServer?.closeAllConnections?.();
      process.exit(1);
    }, 15_000);

    try {
      if (httpServer) {
        const closed = once(httpServer, "close");
        httpServer.close();
        httpServer.closeIdleConnections?.();
        await closed;
      }

      await Promise.all([
        stopSystemAuditOutboxWorker(),
        stopDeliveryAccountingOutboxWorker(),
      ]);
      await stockSyncPromise;
      await Promise.all([
        prisma.$disconnect(),
        closeStorefrontRedisCache(),
        closeAuthRateLimitStore(),
      ]);
      logger.info("Graceful shutdown completed.", { signal });
    } finally {
      clearTimeout(forceExitTimer);
      await flushLogs();
    }
  })();
  return shutdownPromise;
};

process.on("SIGTERM", () => {
  void shutdown("SIGTERM").catch((error) => {
    logger.error("Graceful shutdown failed.", {
      signal: "SIGTERM",
      errorName: error?.name || "Error",
      errorCode: error?.code || null,
    });
    process.exitCode = 1;
  });
});
process.on("SIGINT", () => {
  void shutdown("SIGINT").catch((error) => {
    logger.error("Graceful shutdown failed.", {
      signal: "SIGINT",
      errorName: error?.name || "Error",
      errorCode: error?.code || null,
    });
    process.exitCode = 1;
  });
});

startServer().catch(async (error) => {
  logger.error("Server startup failed; the API will not listen.", {
    error: error.message,
    name: error.name,
  });
  await prisma.$disconnect().catch((disconnectError) => {
    console.error("Database disconnect after startup failure failed:", disconnectError.message);
  });
  await flushLogs().catch((flushError) => {
    console.error("Could not flush startup failure logs:", flushError.message);
  });
  process.exitCode = 1;
});
