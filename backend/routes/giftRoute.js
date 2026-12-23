import express from "express";
import { authenticate, authorize, setDistributorContext } from "../middleware/unifiedAuth.js";
import {
  getGiftCatalog,
  getAdminGiftStock,
  adjustAdminGiftStock,
  cancelAdminGiftAllocation,
  getAdminGiftAssignments,
  getAdminGiftOptions,
  updateAdminOrderGift,
  saveGiftEntry,
  deleteGiftEntry,
  getTierConfigs,
  saveTierConfig,
  archiveTierConfig,
  createDistributorGiftDistribution,
  getDistributorGiftQueue,
  getDistributorOrderGiftOptions,
  respondToDistributorGiftQueue,
  markGiftReturned,
  markDistributorGiftReturned,
} from "../controllers/giftController.js";
import {
  createAdminGiftPurchase,
  listAdminGiftPurchases,
  listAdminGiftTreasuryAccounts,
  listAdminGiftInventory,
  reviewAdminGiftPurchaseVat,
  writeOffAdminGiftInventory,
} from "../controllers/adminGiftInventoryController.js";
import {
  addAdminPurchaseRewardCodes,
  listAdminPurchaseRewardCampaigns,
  saveAdminPurchaseRewardCampaign,
} from "../controllers/purchaseRewardController.js";

const adminGiftRouter = express.Router();
const distributorGiftRouter = express.Router();
const requireAdminRole = (req, res, next) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can manage Admin gift inventory.",
    });
  }
  return next();
};

adminGiftRouter.get("/catalog", authenticate, authorize("loyalty:level_manage"), getGiftCatalog);
adminGiftRouter.post("/catalog", authenticate, authorize("loyalty:level_manage"), saveGiftEntry);
adminGiftRouter.delete("/catalog/:id", authenticate, authorize("loyalty:level_manage"), deleteGiftEntry);
adminGiftRouter.get("/stock", authenticate, authorize("loyalty:level_manage"), getAdminGiftStock);
adminGiftRouter.get("/stock/admin", authenticate, requireAdminRole, authorize("loyalty:level_manage"), listAdminGiftInventory);
adminGiftRouter.get("/purchases", authenticate, requireAdminRole, authorize("finance:payables_read"), listAdminGiftPurchases);
adminGiftRouter.get("/treasury-accounts", authenticate, requireAdminRole, authorize("finance:treasury_read"), listAdminGiftTreasuryAccounts);
adminGiftRouter.post("/purchases", authenticate, requireAdminRole, authorize("loyalty:level_manage"), authorize("finance:payable_create"), createAdminGiftPurchase);
adminGiftRouter.patch("/purchases/:id/vat-review", authenticate, requireAdminRole, authorize("finance:tax_configure"), reviewAdminGiftPurchaseVat);
adminGiftRouter.post("/stock/write-offs", authenticate, requireAdminRole, authorize("loyalty:level_manage"), authorize("finance:payable_create"), writeOffAdminGiftInventory);
adminGiftRouter.post("/stock/:inventoryId/adjust", authenticate, authorize("loyalty:level_manage"), adjustAdminGiftStock);
adminGiftRouter.post("/stock/:inventoryId/cancel", authenticate, authorize("loyalty:level_manage"), cancelAdminGiftAllocation);
adminGiftRouter.get("/orders", authenticate, authorize("loyalty:level_manage"), getAdminGiftAssignments);
adminGiftRouter.get("/orders/:orderId/options", authenticate, authorize("loyalty:level_manage"), getAdminGiftOptions);
adminGiftRouter.put("/orders/:orderId/gift", authenticate, authorize("loyalty:level_manage"), updateAdminOrderGift);
adminGiftRouter.get("/tiers", authenticate, authorize("loyalty:level_manage"), getTierConfigs);
adminGiftRouter.post("/tiers", authenticate, authorize("loyalty:level_manage"), saveTierConfig);
adminGiftRouter.delete("/tiers/:id", authenticate, authorize("loyalty:level_manage"), archiveTierConfig);
adminGiftRouter.get("/reward-campaigns", authenticate, authorize("loyalty:level_manage"), listAdminPurchaseRewardCampaigns);
adminGiftRouter.post("/reward-campaigns", authenticate, authorize("loyalty:level_manage"), saveAdminPurchaseRewardCampaign);
adminGiftRouter.post("/reward-campaigns/:campaignId/codes", authenticate, authorize("loyalty:level_manage"), addAdminPurchaseRewardCodes);
adminGiftRouter.post("/assign-distributor", authenticate, requireAdminRole, authorize("loyalty:level_manage"), createDistributorGiftDistribution);
adminGiftRouter.post("/returned/:orderId", authenticate, authorize("returns:admin_review"), markGiftReturned);

distributorGiftRouter.get("/inbound", authenticate, authorize("distributor:hub_gifts_read"), setDistributorContext, getDistributorGiftQueue);
distributorGiftRouter.get("/order-options/:orderId", authenticate, authorize("distributor:assignment_status_update"), setDistributorContext, getDistributorOrderGiftOptions);
distributorGiftRouter.post("/:id/respond", authenticate, authorize("distributor:hub_gift_record"), setDistributorContext, respondToDistributorGiftQueue);
distributorGiftRouter.post("/returned/:orderId", authenticate, authorize("distributor:delivery_return"), setDistributorContext, markDistributorGiftReturned);

export { adminGiftRouter, distributorGiftRouter };
export default adminGiftRouter;
