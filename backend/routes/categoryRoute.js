import express from "express";
import {
  addCategory,
  listCategories,
  listCategoryNavigation,
  removeCategory,
} from "../controllers/categoryController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const categoryRouter = express.Router();

categoryRouter.post("/add", authenticate, authorize("category:create"), addCategory);
categoryRouter.get("/list", storefrontResponseCache("category-list"), listCategories);
categoryRouter.get("/navigation", storefrontResponseCache("category-navigation"), listCategoryNavigation);
categoryRouter.post("/remove", authenticate, authorize("category:delete"), removeCategory);

export default categoryRouter;
