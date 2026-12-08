import express from "express";
import {
  addSubCategory,
  updateSubCategory,
  listSubCategories,
  removeSubCategory,
} from "../controllers/subCategoryController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import { secureSingleImageUpload } from "../middleware/secureUpload.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const subCategoryRouter = express.Router();

subCategoryRouter.post("/add", authenticate, authorize("subcategory:create"), ...secureSingleImageUpload("image"), addSubCategory);
subCategoryRouter.post("/update", authenticate, authorize("subcategory:update"), ...secureSingleImageUpload("image"), updateSubCategory);
subCategoryRouter.get("/list", storefrontResponseCache("subcategory-list"), listSubCategories);
subCategoryRouter.post("/remove", authenticate, authorize("subcategory:delete"), removeSubCategory);

export default subCategoryRouter;
