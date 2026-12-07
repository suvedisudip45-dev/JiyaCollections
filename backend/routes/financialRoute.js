import express from "express";
import {
  getFinancialAnalyticsDashboard,
  getFixedAssets,
  getFixedAssetDepreciationHistory,
  getFixedAssetDepreciationPreview,
  createFixedAsset,
  runDepreciationBatch,
  recordAssetDamageOrDisposal,
  getCapTableAndValuation,
  getPartnershipOverview,
  savePartner,
  issueNewShares,
  transferOrSellShare,
  updateCompanyValuation,
  calculateAndExecuteProfitDistribution,
  getInvestorsAndLiabilities,
  getLoanSchedule,
  recordInvestorFinancing,
  recordLiabilityRepayment,
  getPayablesAndReceivables,
  getFinancialPayouts,
  createPayable,
  createReceivable,
  settlePayable,
  payManufacturer,
  getVATAndTaxReport,
  recordOperatingExpense,
  getFinancialStatements,
  getManufacturerFinancialSummary,
  revertSettlement,
} from "../controllers/financialController.js";
import {
  getTreasuryAccounts,
  createTreasuryAccount,
  mapTreasuryAccount,
  recordCashTransfer,
  getCashTransactions,
  collectReceivable,
} from "../controllers/treasuryAccountingController.js";
import { getCustomerReceiptReconciliationReport } from "../controllers/customerReceiptReconciliationController.js";
import {
  createBankStatementReconciliationAdmin,
  createCashCountReconciliationAdmin,
  listTreasuryReconciliationsAdmin,
  previewTreasuryStatement,
} from "../controllers/treasuryReconciliationController.js";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import {
  cancelTaxRegistrationVersionAdmin,
  cancelVatRateVersionAdmin,
  createTaxRegistrationVersionAdmin,
  createVatRateVersionAdmin,
  getSellerTaxProfileAdmin,
  getTaxRegistrationVersionsAdmin,
  getVatRateVersions,
  updateSellerTaxProfileAdmin,
} from "../controllers/vatRateController.js";
import {
  amendVatReturnAdmin,
  createVatFilingDraftAdmin,
  createVatFilingPaymentAdmin,
  fileVatReturnAdmin,
  getVatAssessmentAdjustmentAccountsAdmin,
  getVatFilingRecordsAdmin,
} from "../controllers/vatFilingController.js";
import {
  getSalesInvoicesAdmin,
  recordPaperSalesInvoiceAdmin,
} from "../controllers/salesInvoiceController.js";
import {
  cancelCorporateTaxPolicyVersionAdmin,
  createCorporateTaxPolicyVersionAdmin,
  getCorporateTaxPolicyVersionsAdmin,
} from "../controllers/corporateTaxPolicyController.js";
import {
  allocatePaperBillRangeAdmin,
  createPaperBillBookAdmin,
  getPaperBillControlDataAdmin,
  getPaperBillOrderReportAdmin,
  returnPaperBillRangeAdmin,
} from "../controllers/paperBillController.js";
import {
  deleteNepaliCalendarYearAdmin,
  listNepaliCalendarYears,
  saveNepaliCalendarYearAdmin,
} from "../controllers/nepaliCalendarController.js";
import { authorizeAny } from "../middleware/authorize.js";

const financialRouter = express.Router();

const setFinancialManufacturerContext = (req, res, next) => {
  if (req.auth.role === "ADMIN") {
    const manufacturerId = req.query?.manufacturerId || req.body?.manufacturerId;
    req.manufacturerId = manufacturerId || null;
    return next();
  }

  const manufacturerId = req.auth.manufacturerId || req.auth.profileId;
  if (!manufacturerId) {
    return res.status(403).json({ success: false, message: "Manufacturer context unavailable." });
  }
  req.manufacturerId = manufacturerId;
  next();
};

// Executive Analytics & Overview
financialRouter.get("/dashboard", authenticate, authorize("finance:dashboard_read"), getFinancialAnalyticsDashboard);
financialRouter.get(
  "/nepali-calendar/years",
  authenticate,
  authorizeAny(
    "finance:dashboard_read",
    "finance:statements_read",
    "finance:tax_report_read",
    "finance:tax_configure",
    "accounting:fiscal_years_read",
    "accounting:journal_read",
    "accounting:journal_create",
    "accounting:ledger_read",
    "accounting:trial_balance_read",
  ),
  listNepaliCalendarYears,
);
financialRouter.post("/nepali-calendar/years", authenticate, authorize("finance:tax_configure"), saveNepaliCalendarYearAdmin);
financialRouter.put("/nepali-calendar/years/:year", authenticate, authorize("finance:tax_configure"), saveNepaliCalendarYearAdmin);
financialRouter.delete("/nepali-calendar/years/:year", authenticate, authorize("finance:tax_configure"), deleteNepaliCalendarYearAdmin);
financialRouter.get("/manufacturer-summary", authenticate, authorize("finance:manufacturer_summary"), setFinancialManufacturerContext, getManufacturerFinancialSummary);

// Treasury & Liquid Cash & Expenses
financialRouter.get("/treasury-accounts", authenticate, authorize("finance:treasury_read"), getTreasuryAccounts);
financialRouter.post("/create-account", authenticate, authorize("finance:treasury_create"), createTreasuryAccount);
financialRouter.post("/map-treasury-account", authenticate, authorize("finance:treasury_create"), mapTreasuryAccount);
financialRouter.post("/cash-transfer", authenticate, authorize("finance:cash_transfer"), recordCashTransfer);
financialRouter.post("/record-operating-expense", authenticate, authorize("finance:expense_record"), recordOperatingExpense);
financialRouter.get("/cash-transactions", authenticate, authorize("finance:transactions_read"), getCashTransactions);
financialRouter.get("/treasury-reconciliations", authenticate, authorize("finance:treasury_read"), listTreasuryReconciliationsAdmin);
financialRouter.post("/treasury-reconciliations/statement-preview", authenticate, authorize("finance:treasury_read"), previewTreasuryStatement);
financialRouter.post("/treasury-reconciliations/bank-statement", authenticate, authorize("finance:treasury_read"), createBankStatementReconciliationAdmin);
financialRouter.post("/treasury-reconciliations/cash-count", authenticate, authorize("finance:treasury_read"), createCashCountReconciliationAdmin);

// Fixed Assets & Depreciation
financialRouter.get("/fixed-assets", authenticate, authorize("finance:assets_read"), getFixedAssets);
financialRouter.get("/fixed-assets/depreciation-preview", authenticate, authorize("finance:assets_read"), getFixedAssetDepreciationPreview);
financialRouter.get("/fixed-assets/:assetId/depreciation-history", authenticate, authorize("finance:assets_read"), getFixedAssetDepreciationHistory);
financialRouter.post("/create-asset", authenticate, authorize("finance:asset_create"), createFixedAsset);
financialRouter.post("/run-depreciation", authenticate, authorize("finance:depreciation_run"), runDepreciationBatch);
financialRouter.post("/damage-asset", authenticate, authorize("finance:asset_damage"), recordAssetDamageOrDisposal);

// Cap Table, Shares, Company Valuation & Profit Distribution
financialRouter.get("/cap-table-valuation", authenticate, authorize("finance:captable_read"), getCapTableAndValuation);
financialRouter.get("/partnership-overview", authenticate, authorize("finance:partnership_read"), getPartnershipOverview);
financialRouter.post("/save-partner", authenticate, authorize("finance:partner_manage"), savePartner);
financialRouter.post("/issue-new-shares", authenticate, authorize("finance:shares_issue"), issueNewShares);
financialRouter.post("/transfer-share", authenticate, authorize("finance:shares_transfer"), transferOrSellShare);
financialRouter.post("/update-valuation", authenticate, authorize("finance:valuation_update"), updateCompanyValuation);
financialRouter.post("/profit-distribution", authenticate, authorize("finance:profit_distribute"), calculateAndExecuteProfitDistribution);

// Advanced Debt, Loans & Liabilities
financialRouter.get("/liabilities", authenticate, authorize("finance:liabilities_read"), getInvestorsAndLiabilities);
financialRouter.get("/loan-schedule/:id", authenticate, authorize("finance:loan_schedule_read"), getLoanSchedule);
financialRouter.post("/record-financing", authenticate, authorize("finance:financing_record"), recordInvestorFinancing);
financialRouter.post("/repay-liability", authenticate, authorize("finance:liability_repay"), recordLiabilityRepayment);

// Accounts Payable & Receivable (Liabilities & Settlements)
financialRouter.get("/payables-receivables", authenticate, authorize("finance:payables_read"), getPayablesAndReceivables);
financialRouter.get("/payouts", authenticate, authorize("finance:payables_read"), getFinancialPayouts);
financialRouter.get(
  "/receipt-reconciliation",
  authenticate,
  authorize("finance:treasury_read"),
  getCustomerReceiptReconciliationReport,
);
financialRouter.post("/create-payable", authenticate, authorize("finance:payable_create"), createPayable);
financialRouter.post("/create-receivable", authenticate, authorize("finance:receivable_create"), createReceivable);
financialRouter.post("/settle-payable", authenticate, authorize("finance:payable_settle"), settlePayable);
financialRouter.post("/collect-receivable", authenticate, authorize("finance:receivable_collect"), collectReceivable);
financialRouter.post("/pay-manufacturer", authenticate, authorize("finance:payable_settle"), payManufacturer);
financialRouter.post("/revert-settlement", authenticate, authorize("finance:payable_settle"), revertSettlement);

// Tax & VAT
financialRouter.get("/tax-report", authenticate, authorize("finance:tax_report_read"), getVATAndTaxReport);
financialRouter.get("/corporate-tax-policies", authenticate, authorize("finance:tax_report_read"), getCorporateTaxPolicyVersionsAdmin);
financialRouter.post("/corporate-tax-policies", authenticate, authorize("finance:tax_configure"), createCorporateTaxPolicyVersionAdmin);
financialRouter.post("/corporate-tax-policies/:id/cancel", authenticate, authorize("finance:tax_configure"), cancelCorporateTaxPolicyVersionAdmin);
financialRouter.get("/tax-profile", authenticate, authorize("finance:tax_report_read"), getSellerTaxProfileAdmin);
financialRouter.patch("/tax-profile", authenticate, authorize("finance:tax_configure"), updateSellerTaxProfileAdmin);
financialRouter.get("/tax-registration-versions", authenticate, authorize("finance:tax_report_read"), getTaxRegistrationVersionsAdmin);
financialRouter.post("/tax-registration-versions", authenticate, authorize("finance:tax_configure"), createTaxRegistrationVersionAdmin);
financialRouter.post("/tax-registration-versions/:id/cancel", authenticate, authorize("finance:tax_configure"), cancelTaxRegistrationVersionAdmin);
financialRouter.get("/tax-filings", authenticate, authorize("finance:tax_report_read"), getVatFilingRecordsAdmin);
financialRouter.get("/tax-filings/adjustment-accounts", authenticate, authorize("finance:tax_configure"), getVatAssessmentAdjustmentAccountsAdmin);
financialRouter.post("/tax-filings", authenticate, authorize("finance:tax_configure"), createVatFilingDraftAdmin);
financialRouter.post("/tax-filings/:id/file", authenticate, authorize("finance:tax_configure"), fileVatReturnAdmin);
financialRouter.post("/tax-filings/:id/payments", authenticate, authorize("finance:tax_configure"), createVatFilingPaymentAdmin);
financialRouter.post("/tax-filings/:id/amendments", authenticate, authorize("finance:tax_configure"), amendVatReturnAdmin);
financialRouter.get("/sales-invoices", authenticate, authorize("finance:tax_report_read"), getSalesInvoicesAdmin);
financialRouter.post("/sales-invoices/:id/paper-issue", authenticate, authorize("finance:tax_configure"), recordPaperSalesInvoiceAdmin);
financialRouter.get("/paper-bill-books", authenticate, authorize("finance:tax_report_read"), getPaperBillControlDataAdmin);
financialRouter.post("/paper-bill-books", authenticate, authorize("finance:tax_configure"), createPaperBillBookAdmin);
financialRouter.post("/paper-bill-allocations", authenticate, authorize("finance:tax_configure"), allocatePaperBillRangeAdmin);
financialRouter.post("/paper-bill-allocations/:id/return", authenticate, authorize("finance:tax_configure"), returnPaperBillRangeAdmin);
financialRouter.get("/paper-bill-orders", authenticate, authorize("finance:tax_report_read"), getPaperBillOrderReportAdmin);
financialRouter.get("/vat-rates", authenticate, authorize("finance:tax_report_read"), getVatRateVersions);
financialRouter.post("/vat-rates", authenticate, authorize("finance:tax_configure"), createVatRateVersionAdmin);
financialRouter.post("/vat-rates/:id/cancel", authenticate, authorize("finance:tax_configure"), cancelVatRateVersionAdmin);

// Financial Statements
financialRouter.get("/statements", authenticate, authorize("finance:statements_read"), getFinancialStatements);

export default financialRouter;
