import express from "express";
import {
  getAdminDistributorExchanges,
  getAdminDistributorFinance,
  getAdminDistributorSettlementPositions,
  getAdminDistributorFinanceTransactions,
  getAdminDistributorEarningReconciliationReport,
  getAdminDistributorInventory,
  getAdminDistributorProfile,
  getAdminDistributorReturns,
  getAdminDistributorLoginHistory,
  getAdminDistributorSettlementActivity,
  getAdminDistributorSettlements,
  listAdminDistributors,
  getAdminDistributorGrowthRecommendations,
  evaluateAdminDistributorGrowth,
  reviewAdminDistributorGrowthRecommendation,
  getAdminDistributorHubSales,
  getAdminDistributorStockSourceAccess,
  updateAdminDistributorStockSourceAccess,
} from "../controllers/adminDistributorDetailController.js";
import {
  applyDistributorStockReturnDispositionController,
  collectDistributorStockReturn,
  createDistributorStockReturnRequest,
  getDistributorStockReturnAuditReportController,
  getDistributorStockReturns,
  inspectDistributorStockReturn,
  receiveDistributorStockReturn,
  reviewDistributorStockReturnDiscrepancy,
  reviewDistributorStockReturnRequest,
} from "../controllers/distributorStockReturnController.js";
import {
  getAdminDistributorCashRemittances,
  getAdminDistributorCashRemittanceEvidence,
  reviewDistributorCashRemittance,
  approveDistributorRefundNetting,
  reviewAdminDistributorSettlementRequest,
  recordAdminDistributorSettlementPayout,
  settleAdminDistributorBalances,
  adminRequestDistributorDeposit,
  adminHoldDistributorDeposit,
  adminRefundDistributorDeposit,
  getAdminDistributorDepositEvidence,
  adminSaveDistributorSalaryPlan,
  listAdminDistributorSalaryPlans,
} from "../controllers/distributorFinanceController.js";
import {
  getAdminDistributorDamageLossCases,
  reviewAdminDistributorDamageLossCase,
} from "../controllers/distributorDamageLossClaimController.js";
import {
  listAdminDistributorCycleCounts,
  reviewAdminDistributorCycleCount,
} from "../controllers/distributorWarehouseController.js";
import { createAdminDistributorHubSale } from "../controllers/distributorDirectOrderController.js";
import {
  getAdminDistributorDamagedGoodsCollections,
  recordAdminDistributorDamagedGoodsCollection,
  scheduleAdminDistributorDamagedGoodsCollection,
} from "../controllers/distributorDamagedGoodsCollectionController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import { secureEvidenceUpload } from "../middleware/secureUpload.js";

const adminDistributorDetailRouter = express.Router();

const requireAdminRole = (req, res, next) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can access distributor records.",
    });
  }
  return next();
};

const authorizeDamageLossDecision = (req, res, next) => {
  const decision = String(req.body?.decision || "").trim().toUpperCase();
  const permission = decision === "COMPANY_COMPENSATION"
    ? "finance:payable_settle"
    : decision === "DISTRIBUTOR_LIABILITY"
      ? "finance:receivable_collect"
      : null;
  return permission ? authorize(permission)(req, res, next) : next();
};

adminDistributorDetailRouter.use(authenticate, requireAdminRole);
adminDistributorDetailRouter.get("/settlement-positions", authorize("finance:payables_read"), getAdminDistributorSettlementPositions);
adminDistributorDetailRouter.get("/", authorize("distributor:admin_list"), listAdminDistributors);
adminDistributorDetailRouter.get("/:id/profile", authorize("distributor:admin_detail"), getAdminDistributorProfile);
adminDistributorDetailRouter.get("/:id/stock-source-access", authorize("transfer:admin_review"), getAdminDistributorStockSourceAccess);
adminDistributorDetailRouter.put("/:id/stock-source-access", authorize("transfer:admin_review"), updateAdminDistributorStockSourceAccess);
adminDistributorDetailRouter.get("/:id/hub-sales", authorize("distributor:admin_detail"), getAdminDistributorHubSales);
adminDistributorDetailRouter.get("/:id/growth/recommendations", authorize("distributor:admin_detail"), getAdminDistributorGrowthRecommendations);
adminDistributorDetailRouter.post("/:id/growth/evaluate", authorize("distributor:admin_review"), evaluateAdminDistributorGrowth);
adminDistributorDetailRouter.post("/:id/growth/recommendations/:recommendationId/review", authorize("distributor:admin_review"), reviewAdminDistributorGrowthRecommendation);
adminDistributorDetailRouter.post("/:id/deposits/request", authorize("finance:payable_settle"), adminRequestDistributorDeposit);
adminDistributorDetailRouter.get(
  "/:id/deposits/:depositId/evidence/:kind",
  authorize("finance:payable_settle"),
  getAdminDistributorDepositEvidence,
);
adminDistributorDetailRouter.post(
  "/:id/deposits/:depositId/hold",
  authorize("finance:payable_settle"),
  ...secureEvidenceUpload("evidence"),
  adminHoldDistributorDeposit,
);
adminDistributorDetailRouter.post(
  "/:id/deposits/:depositId/refund",
  authorize("finance:payable_settle"),
  ...secureEvidenceUpload("evidence"),
  adminRefundDistributorDeposit,
);
adminDistributorDetailRouter.get("/:id/salary-plans", authorize("distributor:admin_finance_read"), listAdminDistributorSalaryPlans);
adminDistributorDetailRouter.post("/:id/salary-plans", authorize("distributor:admin_review"), adminSaveDistributorSalaryPlan);
adminDistributorDetailRouter.get("/:id/login-history", authorize("distributor:admin_sessions_read"), getAdminDistributorLoginHistory);
adminDistributorDetailRouter.get("/:id/inventory", authorize("distributor:admin_inventory_read"), getAdminDistributorInventory);
adminDistributorDetailRouter.get("/:id/cycle-counts", authorize("distributor:admin_inventory_read"), listAdminDistributorCycleCounts);
adminDistributorDetailRouter.post(
  "/:id/cycle-counts/:countId/review",
  authorize("distributor:admin_stock_return"),
  reviewAdminDistributorCycleCount,
);
adminDistributorDetailRouter.get(
  "/:id/damaged-goods-collections",
  authorize("distributor:admin_inventory_read"),
  getAdminDistributorDamagedGoodsCollections,
);
adminDistributorDetailRouter.post(
  "/:id/damaged-goods-collections",
  authorize("distributor:admin_stock_return"),
  scheduleAdminDistributorDamagedGoodsCollection,
);
adminDistributorDetailRouter.post(
  "/:id/damaged-goods-collections/:collectionId/collect",
  authorize("distributor:admin_stock_return"),
  recordAdminDistributorDamagedGoodsCollection,
);
adminDistributorDetailRouter.post(
  "/:id/store-sales",
  authorize("order:control"),
  createAdminDistributorHubSale,
);
adminDistributorDetailRouter.get("/:id/stock-returns", authorize("distributor:admin_inventory_read"), getDistributorStockReturns);
adminDistributorDetailRouter.get("/:id/damage-loss-cases", authorize("distributor:admin_stock_return"), getAdminDistributorDamageLossCases);
adminDistributorDetailRouter.post(
  "/:id/damage-loss-cases/:discrepancyId/review",
  authorize("distributor:admin_stock_return"),
  authorizeDamageLossDecision,
  reviewAdminDistributorDamageLossCase,
);
adminDistributorDetailRouter.get("/:id/stock-returns/:returnId/audit-report", authorize("distributor:admin_inventory_read"), getDistributorStockReturnAuditReportController);
adminDistributorDetailRouter.post("/:id/stock-returns", authorize("distributor:admin_stock_return"), createDistributorStockReturnRequest);
adminDistributorDetailRouter.patch("/:id/stock-returns/:returnId/review", authorize("distributor:admin_stock_return"), reviewDistributorStockReturnRequest);
adminDistributorDetailRouter.post("/:id/stock-returns/:returnId/collections", authorize("distributor:admin_stock_return"), collectDistributorStockReturn);
adminDistributorDetailRouter.post("/:id/stock-returns/:returnId/collections/:collectionId/receipt", authorize("distributor:admin_stock_return"), receiveDistributorStockReturn);
adminDistributorDetailRouter.post("/:id/stock-returns/:returnId/collections/:collectionId/inspection", authorize("distributor:admin_stock_return"), inspectDistributorStockReturn);
adminDistributorDetailRouter.post("/:id/stock-returns/:returnId/collections/:collectionId/disposition", authorize("distributor:admin_stock_return"), applyDistributorStockReturnDispositionController);
adminDistributorDetailRouter.post("/:id/stock-returns/:returnId/discrepancies/:discrepancyId/reviews", authorize("distributor:admin_stock_return"), reviewDistributorStockReturnDiscrepancy);
adminDistributorDetailRouter.get("/:id/returns", authorize("distributor:admin_returns_read"), getAdminDistributorReturns);
adminDistributorDetailRouter.get("/:id/exchanges", authorize("distributor:admin_exchanges_read"), getAdminDistributorExchanges);
adminDistributorDetailRouter.get("/:id/finance", authorize("distributor:admin_finance_read"), getAdminDistributorFinance);
adminDistributorDetailRouter.get("/:id/finance/transactions", authorize("distributor:admin_finance_read"), getAdminDistributorFinanceTransactions);
adminDistributorDetailRouter.get("/:id/finance/earning-reconciliation", authorize("distributor:admin_finance_read"), getAdminDistributorEarningReconciliationReport);
adminDistributorDetailRouter.get("/:id/finance/settlements", authorize("distributor:admin_finance_read"), getAdminDistributorSettlements);
adminDistributorDetailRouter.get("/:id/finance/activity", authorize("distributor:admin_finance_read"), getAdminDistributorSettlementActivity);
adminDistributorDetailRouter.post(
  "/:id/finance/settlements",
  authorize("finance:receivable_collect"),
  authorize("finance:payable_settle"),
  settleAdminDistributorBalances,
);
adminDistributorDetailRouter.post(
  "/:id/finance/settlement-requests/:requestId/review",
  authorize("finance:receivable_collect"),
  reviewAdminDistributorSettlementRequest,
);
adminDistributorDetailRouter.post(
  "/:id/finance/settlement-requests/:requestId/payout",
  authorize("finance:payable_settle"),
  ...secureEvidenceUpload("evidence"),
  recordAdminDistributorSettlementPayout,
);
adminDistributorDetailRouter.get(
  "/:id/finance/remittances",
  authorize("distributor:admin_finance_read"),
  getAdminDistributorCashRemittances,
);
adminDistributorDetailRouter.get(
  "/:id/finance/remittances/:batchId/evidence",
  authorize("distributor:admin_finance_read"),
  getAdminDistributorCashRemittanceEvidence,
);
adminDistributorDetailRouter.post(
  "/:id/finance/remittances/:batchId/review",
  authorize("finance:receivable_collect"),
  reviewDistributorCashRemittance,
);
adminDistributorDetailRouter.post(
  "/:id/finance/refund-netting",
  authorize("finance:receivable_collect"),
  approveDistributorRefundNetting,
);

export default adminDistributorDetailRouter;
