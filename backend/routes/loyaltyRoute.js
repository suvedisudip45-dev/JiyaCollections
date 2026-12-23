import express from "express";
import {
  getAllLevels,
  createOrUpdateLevel,
  deleteLevel,
  getUserLoyaltyStatus,
  getCustomerLoyaltyByPhone,
  getHubCustomers,
  recordLoyaltyGift,
  getHubGifts,
} from "../controllers/loyaltyController.js";
import { authenticate, authorize, setDistributorContext } from "../middleware/unifiedAuth.js";
import requirePlatformFeature from "../middleware/requirePlatformFeature.js";
import { getMyPurchaseRewards } from "../controllers/purchaseRewardController.js";

const loyaltyRouter = express.Router();

// ── Public / Frontend & Admin read ──────────────────────────────────────────
loyaltyRouter.get("/levels", getAllLevels);

// ── Customer loyalty status ──────────────────────────────────────────────────
loyaltyRouter.get("/my-status", authenticate, authorize("customer:loyalty_read"), requirePlatformFeature("loyaltyEnabled"), getUserLoyaltyStatus);
loyaltyRouter.get("/my-purchase-rewards", authenticate, authorize("customer:order_read"), getMyPurchaseRewards);

// ── Admin level configuration ────────────────────────────────────────────────
loyaltyRouter.post("/level", authenticate, authorize("loyalty:level_manage"), createOrUpdateLevel);
loyaltyRouter.delete("/level/:id", authenticate, authorize("loyalty:level_manage"), deleteLevel);

// ── Distributor hub loyalty endpoints ────────────────────────────────────────
// Look up customer loyalty status by phone number
loyaltyRouter.get("/customer-by-phone", authenticate, authorize("distributor:loyalty_lookup"), requirePlatformFeature("loyaltyEnabled"), setDistributorContext, getCustomerLoyaltyByPhone);

// Get all hub customers (deduped from direct orders) with loyalty tiers
loyaltyRouter.get("/hub-customers", authenticate, authorize("distributor:hub_customers_read"), requirePlatformFeature("loyaltyEnabled"), setDistributorContext, getHubCustomers);

// Record a loyalty gift/perk physically given to a customer
loyaltyRouter.post("/hub-gift", authenticate, authorize("distributor:hub_gift_record"), requirePlatformFeature("loyaltyEnabled"), setDistributorContext, recordLoyaltyGift);

// Get all gift records for this distributor hub
loyaltyRouter.get("/hub-gifts", authenticate, authorize("distributor:hub_gifts_read"), requirePlatformFeature("loyaltyEnabled"), setDistributorContext, getHubGifts);

export default loyaltyRouter;
