import express from "express";
import {
  getShippingConfig,
  updateShippingConfig,
  calculateShippingFee,
} from "../controllers/shippingController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const shippingRouter = express.Router();

shippingRouter.get("/config", storefrontResponseCache("shipping-config"), getShippingConfig);
shippingRouter.get("/calculate", calculateShippingFee);
shippingRouter.post("/calculate", calculateShippingFee);
shippingRouter.post("/update", authenticate, authorize("shipping:config_update"), updateShippingConfig);

export default shippingRouter;
