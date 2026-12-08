import express from "express";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import { getPublicPlatformFeatures, updatePlatformFeatureSettings } from "../controllers/platformFeatureController.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const platformFeatureRouter = express.Router();

platformFeatureRouter.get("/", storefrontResponseCache("platform-features"), getPublicPlatformFeatures);
platformFeatureRouter.patch(
  "/",
  authenticate,
  authorize("platform:features_manage"),
  updatePlatformFeatureSettings
);

export default platformFeatureRouter;
