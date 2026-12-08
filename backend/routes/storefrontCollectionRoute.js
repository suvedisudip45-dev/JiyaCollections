import express from "express";
import {
  createStorefrontCollection,
  getStorefrontCollection,
  listAdminStorefrontCollections,
  listStorefrontCollections,
  uploadStorefrontCollectionImage,
  updateStorefrontCollection,
} from "../controllers/storefrontCollectionController.js";
import { authenticate, authorize, authorizeAny } from "../middleware/unifiedAuth.js";
import { secureSingleImageUpload } from "../middleware/secureUpload.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const storefrontCollectionRouter = express.Router();

storefrontCollectionRouter.get(
  "/",
  storefrontResponseCache("storefront-collections", { ttlSeconds: 30 }),
  listStorefrontCollections,
);
storefrontCollectionRouter.get(
  "/admin",
  authenticate,
  authorizeAny("product:list_admin", "product:create", "product:update"),
  listAdminStorefrontCollections,
);
storefrontCollectionRouter.post(
  "/admin/upload-image",
  authenticate,
  authorizeAny("product:create", "product:update"),
  ...secureSingleImageUpload("image"),
  uploadStorefrontCollectionImage,
);
storefrontCollectionRouter.post(
  "/admin",
  authenticate,
  authorize("product:create"),
  createStorefrontCollection,
);
storefrontCollectionRouter.put(
  "/admin/:id",
  authenticate,
  authorize("product:update"),
  updateStorefrontCollection,
);
storefrontCollectionRouter.get(
  "/:slug",
  storefrontResponseCache("storefront-collection", { ttlSeconds: 30 }),
  getStorefrontCollection,
);

export default storefrontCollectionRouter;
