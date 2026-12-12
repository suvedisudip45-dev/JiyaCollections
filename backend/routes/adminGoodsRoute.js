import express from "express";
import {
  createAdminGoodsPurchase,
  getAdminGoodsCatalog,
  listAdminGoodsPurchases,
  listAdminGoodsTreasuryAccounts,
  reviewAdminGoodsPurchaseVat,
  createAdminGoodsInboundFreightBill,
  reviewAdminGoodsInboundFreightVat,
} from "../controllers/adminGoodsController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";

const adminGoodsRouter = express.Router();
const requireAdminRole = (req, res, next) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can manage Admin Hub goods.",
    });
  }
  return next();
};

adminGoodsRouter.get(
  "/catalog",
  authenticate,
  requireAdminRole,
  authorize("product:list_admin"),
  getAdminGoodsCatalog,
);
adminGoodsRouter.get(
  "/purchases",
  authenticate,
  requireAdminRole,
  authorize("finance:payables_read"),
  listAdminGoodsPurchases,
);
adminGoodsRouter.get(
  "/treasury-accounts",
  authenticate,
  requireAdminRole,
  authorize("finance:treasury_read"),
  listAdminGoodsTreasuryAccounts,
);
adminGoodsRouter.post(
  "/purchases",
  authenticate,
  requireAdminRole,
  authorize("finance:payable_create"),
  authorize("transfer:admin_review"),
  createAdminGoodsPurchase,
);
adminGoodsRouter.patch(
  "/purchases/:id/vat-review",
  authenticate,
  requireAdminRole,
  authorize("finance:tax_configure"),
  reviewAdminGoodsPurchaseVat,
);
adminGoodsRouter.post(
  "/purchases/:id/freight-bills",
  authenticate,
  requireAdminRole,
  authorize("finance:payable_create"),
  authorize("transfer:admin_review"),
  createAdminGoodsInboundFreightBill,
);
adminGoodsRouter.patch(
  "/freight-bills/:billId/vat-review",
  authenticate,
  requireAdminRole,
  authorize("finance:tax_configure"),
  reviewAdminGoodsInboundFreightVat,
);

export default adminGoodsRouter;
