import express from "express";
import {
  loginManufacturer,
  getProfile,
  updateAvailability,
  registerManufacturer,
  registerManufacturerSelf,
  listManufacturers,
  syncRatings,
  updateQualityRating,
  updateContractStatus,
  uploadContractDoc,
  updateManufacturer,
  updatePickupProfile,
  getManufacturerStats,
  getAvailableNcmBranches,
  syncNcmBranches,
} from "../controllers/manufacturerController.js";
import { requestManufacturerDistributorAccess } from "../controllers/distributorController.js";
import { dispatchStockTransferRequest } from "../controllers/stockTransferController.js";
import {
  createAdminProductionRequest,
  submitManufacturerProductionQuote,
  submitProductionForAdminAcceptance,
  startProduction,
  submitPreProductionChecklist,
} from "../controllers/manufacturerProductionController.js";
import {
  createManufacturerSettlementRequest,
  getManufacturerFinanceDashboard,
  getManufacturerSettlementRequests,
} from "../controllers/manufacturerFinanceController.js";
import { authenticate, authorize, setManufacturerContext } from "../middleware/unifiedAuth.js";
import { requireManufacturerTransferSourceLocation } from "../middleware/locationScope.js";
import { loginRateLimitForPortal, publicRegistrationRateLimit, resetLoginRateLimitOnSuccess } from "../middleware/authRateLimit.js";
import { securePdfUpload } from "../middleware/secureUpload.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const manufacturerRouter = express.Router();
const requireAdminRole = (req, res, next) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can create manufacturer production orders.",
    });
  }
  return next();
};

// Public
manufacturerRouter.post("/login", loginRateLimitForPortal("MANUFACTURER"), resetLoginRateLimitOnSuccess, loginManufacturer);
manufacturerRouter.get(
  "/branches",
  storefrontResponseCache("ncm-branches", { ttlSeconds: 600 }),
  getAvailableNcmBranches,
);
manufacturerRouter.post("/admin/branches/sync", authenticate, authorize("manufacturer:branches_sync"), syncNcmBranches);
manufacturerRouter.post("/register", publicRegistrationRateLimit, ...securePdfUpload("contractDoc"), registerManufacturerSelf);
manufacturerRouter.post(
  "/apply-distributor",
  authenticate,
  authorize("manufacturer:distributor_request"),
  setManufacturerContext,
  requestManufacturerDistributorAccess,
);
manufacturerRouter.post(
  "/distributor-access-request",
  authenticate,
  authorize("manufacturer:distributor_request"),
  setManufacturerContext,
  requestManufacturerDistributorAccess,
);
manufacturerRouter.post(
  "/stock-requests/:id/dispatch",
  authenticate,
  authorize("transfer:manufacturer_dispatch"),
  setManufacturerContext,
  requireManufacturerTransferSourceLocation,
  dispatchStockTransferRequest,
);
manufacturerRouter.post(
  "/production/create",
  authenticate,
  requireAdminRole,
  authorize("manufacturer:production_admin"),
  createAdminProductionRequest,
);
manufacturerRouter.patch(
  "/production/:id/pre-check",
  authenticate,
  authorize("manufacturer:production_manage"),
  setManufacturerContext,
  submitPreProductionChecklist,
);
manufacturerRouter.patch(
  "/production/:id/quote",
  authenticate,
  authorize("manufacturer:production_manage"),
  setManufacturerContext,
  submitManufacturerProductionQuote,
);
manufacturerRouter.post(
  "/production/:id/start",
  authenticate,
  authorize("manufacturer:production_manage"),
  setManufacturerContext,
  startProduction,
);
manufacturerRouter.patch(
  "/production/:id/post-check",
  authenticate,
  authorize("manufacturer:production_manage"),
  setManufacturerContext,
  submitProductionForAdminAcceptance,
);
manufacturerRouter.get(
  "/finance/dashboard",
  authenticate,
  authorize("manufacturer:finance_dashboard"),
  setManufacturerContext,
  getManufacturerFinanceDashboard,
);
manufacturerRouter.get(
  "/finance/settlement-requests",
  authenticate,
  authorize("manufacturer:finance_dashboard"),
  setManufacturerContext,
  getManufacturerSettlementRequests,
);
manufacturerRouter.post(
  "/finance/settlement-request",
  authenticate,
  authorize("manufacturer:settlement_request"),
  setManufacturerContext,
  createManufacturerSettlementRequest,
);

// Manufacturer-authenticated
manufacturerRouter.get("/profile", authenticate, authorize("manufacturer:profile_read"), setManufacturerContext, getProfile);
manufacturerRouter.post("/profile", authenticate, authorize("manufacturer:profile_read"), setManufacturerContext, getProfile);
manufacturerRouter.put("/availability", authenticate, authorize("manufacturer:availability_update"), setManufacturerContext, updateAvailability);
manufacturerRouter.post("/availability", authenticate, authorize("manufacturer:availability_update"), setManufacturerContext, updateAvailability);
manufacturerRouter.get("/stats", authenticate, authorize("manufacturer:stats_read"), setManufacturerContext, getManufacturerStats);
manufacturerRouter.post("/pickup-profile", authenticate, authorize("manufacturer:pickup_update"), setManufacturerContext, updatePickupProfile);
manufacturerRouter.put("/pickup-profile", authenticate, authorize("manufacturer:pickup_update"), setManufacturerContext, updatePickupProfile);
manufacturerRouter.get("/pickup-profile", authenticate, authorize("manufacturer:profile_read"), setManufacturerContext, getProfile);
// Admin-only (support both direct and /admin/ prefixed paths)
manufacturerRouter.get("/list", authenticate, authorize("manufacturer:admin_list"), listManufacturers);
manufacturerRouter.get("/admin/list", authenticate, authorize("manufacturer:admin_list"), listManufacturers);
manufacturerRouter.post("/sync-ratings", authenticate, authorize("manufacturer:admin_sync_ratings"), syncRatings);
manufacturerRouter.post("/admin/sync-ratings", authenticate, authorize("manufacturer:admin_sync_ratings"), syncRatings);

manufacturerRouter.post("/register", authenticate, authorize("manufacturer:admin_register"), ...securePdfUpload("contractDoc"), registerManufacturer);
manufacturerRouter.post("/admin/register", authenticate, authorize("manufacturer:admin_register"), ...securePdfUpload("contractDoc"), registerManufacturer);

manufacturerRouter.post("/quality-rating", authenticate, authorize("manufacturer:admin_quality_update"), updateQualityRating);
manufacturerRouter.put("/admin/quality/:id", authenticate, authorize("manufacturer:admin_quality_update"), updateQualityRating);
manufacturerRouter.put("/quality/:id", authenticate, authorize("manufacturer:admin_quality_update"), updateQualityRating);

manufacturerRouter.post("/contract-status", authenticate, authorize("manufacturer:admin_contract_update"), updateContractStatus);
manufacturerRouter.put("/admin/contract/:id", authenticate, authorize("manufacturer:admin_contract_update"), updateContractStatus);
manufacturerRouter.put("/contract/:id", authenticate, authorize("manufacturer:admin_contract_update"), updateContractStatus);

manufacturerRouter.post("/upload-contract", authenticate, authorize("manufacturer:admin_contract_upload"), ...securePdfUpload("contractDoc"), uploadContractDoc);
manufacturerRouter.post("/admin/contract-upload/:id", authenticate, authorize("manufacturer:admin_contract_upload"), ...securePdfUpload("contractDoc"), uploadContractDoc);
manufacturerRouter.post("/contract-upload/:id", authenticate, authorize("manufacturer:admin_contract_upload"), ...securePdfUpload("contractDoc"), uploadContractDoc);

manufacturerRouter.post("/update", authenticate, authorize("manufacturer:admin_update"), updateManufacturer);
manufacturerRouter.post("/admin/update", authenticate, authorize("manufacturer:admin_update"), updateManufacturer);
manufacturerRouter.put("/admin/update/:id", authenticate, authorize("manufacturer:admin_update"), updateManufacturer);

export default manufacturerRouter;
