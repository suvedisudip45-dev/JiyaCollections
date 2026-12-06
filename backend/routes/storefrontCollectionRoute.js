import express from "express";
import {
  createStorefrontCollection,
  getStorefrontCollection,
  listAdminStorefrontCollections,
  listStorefrontCollections,
  updateStorefrontCollection,
} from "../controllers/storefrontCollectionController.js";
import { authenticate, authorize, authorizeAny } from "../middleware/unifiedAuth.js";

const storefrontCollectionRouter = express.Router();

storefrontCollectionRouter.get("/", listStorefrontCollections);
storefrontCollectionRouter.get(
  "/admin",
  authenticate,
  authorizeAny("product:list_admin", "product:create", "product:update"),
  listAdminStorefrontCollections,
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
storefrontCollectionRouter.get("/:slug", getStorefrontCollection);

export default storefrontCollectionRouter;
