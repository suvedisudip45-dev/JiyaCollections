import {
  authenticate,
  authorize,
  authorizeAny,
  setFulfillmentContext,
} from "../middleware/unifiedAuth.js";
import express from "express";
import {
  secureCustomerReturnEvidenceUpload,
  secureEvidenceUpload,
} from "../middleware/secureUpload.js";
import {
  adminCreateMultiHubExchange,
  adminCreateMultiHubReturn,
  adminGetCheckoutGroupOrders,
  customerCreateMultiHubExchange,
  customerCreateMultiHubReturn,
  customerGetCheckoutGroupOrders,
} from "../controllers/checkoutReturnExchangeController.js";
import {
  getCustomerReturns,
  createSupplierReturn,
  getSupplierReturns,
  getSupplierReturnInventoryOptions,
  getSupplierReturnApplicableBills,
  applySupplierReturnCredit,
  getSupplierReturnReconciliation,
} from "../controllers/returnsController.js";
import {
  adminCompleteReturnRefund,
  adminAdjustCustomerReturnRefund,
  adminSwitchNcmCustomerReturnRefundToAdmin,
  adminCreateReturnRequest,
  adminDecideReturnRequest,
  adminGetCustomerReturnOrderDetails,
  adminInspectReturn,
  adminListReturnRequests,
  adminReconcileCustomerReturnNcmStatus,
  adminUpdateCustomerReturnRecordedNcmCod,
  adminReconcileActiveNcmReturnExchange,
  adminRegisterCustomerReturnNcmWaybills,
  adminResolveUnknownReturn,
  adminResolveCustomerReturnException,
  adminReviewDistributorRefundAdjustment,
  adminReviewDistributorCustomerRefund,
  adminSettleDistributorRefundPayable,
  customerCreateReturnRequest,
  customerListReturnRequests,
  customerSubmitReturnEvidence,
  distributorInspectNcmCustomerReturn,
  distributorRequestRefundAdjustment,
  distributorSubmitCustomerRefund,
  manufacturerListReturnRequests,
} from "../controllers/customerReturnWorkflowController.js";
import {
  adminDecideExchangeRequest,
  adminAdjustExchangeSettlementAmount,
  adminCreateExchangeRequest,
  adminListExchangeRequests,
  adminRecordExchangeInspection,
  adminResolveUnknownExchange,
  adminResolveExchangeException,
  adminRecordExchangeReplacementRecovery,
  adminDispatchExchangeOriginalItem,
  adminConfirmExchangeOriginalItemDelivered,
  adminRegisterExchangeNcmWaybills,
  adminReconcileExchange,
  adminRetryExchangeSubmission,
  adminCreateNcmExchangeWaybills,
  customerCreateExchangeRequest,
  customerListExchangeRequests,
  customerSubmitExchangeEvidence,
  customerListExchangeReplacementOptions,
  distributorProcessExchangeRequest,
  distributorSubmitNcmExchange,
  distributorListExchangeRequests,
  distributorSubmitExchangePaymentEvidence,
  adminReviewExchangePaymentEvidence,
  distributorRequestExchangeDeliveryOtp,
  adminVerifyExchangeNcmReplacement,
} from "../controllers/orderExchangeController.js";
import {
  adminListManufacturerDamageClaims,
  adminExecuteManufacturerDamageCredit,
  adminPrepareManufacturerDamageReturn,
  adminDispatchManufacturerDamageReturn,
  adminPrepareManufacturerDamageReplacement,
  adminReviewManufacturerDamageReceiptDiscrepancy,
  adminApproveManufacturerDamageReceiptWriteOff,
  adminReviewManufacturerDamageClaim,
  distributorCreateManufacturerDamageClaim,
  distributorListManufacturerDamageClaimCandidates,
  distributorListManufacturerDamageClaims,
  manufacturerListDamageClaims,
  manufacturerReceiveDamageReturn,
  manufacturerRespondToDamageClaim,
} from "../controllers/manufacturerDamageClaimController.js";

const returnsRouter = express.Router();

const requireAdminRole = (req, res, next) => {
  if (req.auth?.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only administrators can access supplier-return accounting controls.",
    });
  }
  return next();
};

returnsRouter.post("/exchange/customer", authenticate, authorize("exchange:customer_request"), secureCustomerReturnEvidenceUpload, customerCreateExchangeRequest);
returnsRouter.post("/exchange/customer/multi-hub", authenticate, authorize("exchange:customer_request"), secureCustomerReturnEvidenceUpload, customerCreateMultiHubExchange);
returnsRouter.post("/exchange/customer/:id/evidence", authenticate, authorize("exchange:customer_request"), secureCustomerReturnEvidenceUpload, customerSubmitExchangeEvidence);
returnsRouter.post("/exchange/admin/multi-hub", authenticate, authorize("exchange:admin_create"), adminCreateMultiHubExchange);
returnsRouter.get("/customer/admin/checkout-group/:orderId", authenticate, authorizeAny("returns:admin_read", "returns:admin_create", "exchange:admin_read", "exchange:admin_create"), adminGetCheckoutGroupOrders);
returnsRouter.post("/customer/admin/multi-hub", authenticate, authorize("returns:admin_create"), adminCreateMultiHubReturn);
returnsRouter.get("/customer/checkout-group/:orderId", authenticate, authorizeAny("returns:customer_read", "exchange:customer_read"), customerGetCheckoutGroupOrders);
returnsRouter.post("/customer/multi-hub", authenticate, authorize("returns:customer_create"), secureCustomerReturnEvidenceUpload, customerCreateMultiHubReturn);
returnsRouter.get("/exchange/customer", authenticate, authorize("exchange:customer_read"), customerListExchangeRequests);
returnsRouter.get("/exchange/customer/replacement-options", authenticate, authorize("exchange:customer_read"), customerListExchangeReplacementOptions);
returnsRouter.get("/exchange/distributor", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorListExchangeRequests);
returnsRouter.post("/exchange/distributor/:id/delivery-otp", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorRequestExchangeDeliveryOtp);
returnsRouter.post("/exchange/distributor/:id/process", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorProcessExchangeRequest);
returnsRouter.post("/exchange/distributor/:id/submit-ncm", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorSubmitNcmExchange);
returnsRouter.post("/exchange/distributor/:id/payment-evidence", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, ...secureEvidenceUpload("evidence"), distributorSubmitExchangePaymentEvidence);
returnsRouter.post("/damage-claims/distributor", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorCreateManufacturerDamageClaim);
returnsRouter.get("/damage-claims/distributor", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorListManufacturerDamageClaims);
returnsRouter.get("/damage-claims/distributor/candidates", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorListManufacturerDamageClaimCandidates);
returnsRouter.get("/damage-claims/manufacturer", authenticate, authorize("manufacturer:delivery_return"), setFulfillmentContext, manufacturerListDamageClaims);
returnsRouter.post("/damage-claims/manufacturer/:id/receive-return", authenticate, authorize("manufacturer:delivery_return"), setFulfillmentContext, manufacturerReceiveDamageReturn);
returnsRouter.get("/damage-claims/admin", authenticate, authorize("returns:admin_read"), adminListManufacturerDamageClaims);
returnsRouter.post("/damage-claims/manufacturer/:id/respond", authenticate, authorize("manufacturer:delivery_return"), setFulfillmentContext, manufacturerRespondToDamageClaim);
returnsRouter.post("/damage-claims/admin/:id/review", authenticate, authorize("returns:admin_review"), adminReviewManufacturerDamageClaim);
returnsRouter.post("/damage-claims/admin/:id/execute-credit", authenticate, authorize("returns:admin_refund"), adminExecuteManufacturerDamageCredit);
returnsRouter.post("/damage-claims/admin/:id/prepare-return", authenticate, authorize("returns:admin_review"), adminPrepareManufacturerDamageReturn);
returnsRouter.post("/damage-claims/admin/:id/prepare-replacement", authenticate, authorize("returns:admin_review"), adminPrepareManufacturerDamageReplacement);
returnsRouter.post("/damage-claims/admin/:id/dispatch-return", authenticate, authorize("returns:admin_review"), adminDispatchManufacturerDamageReturn);
returnsRouter.post("/damage-claims/admin/:id/receipt-discrepancies/:discrepancyId/reviews", authenticate, authorize("returns:admin_review"), adminReviewManufacturerDamageReceiptDiscrepancy);
returnsRouter.post("/damage-claims/admin/:id/receipt-exception/approve-writeoff", authenticate, authorize("returns:admin_review"), adminApproveManufacturerDamageReceiptWriteOff);
returnsRouter.get("/exchange/admin/order/:orderId", authenticate, authorizeAny("exchange:admin_read", "exchange:admin_create"), adminListExchangeRequests);
returnsRouter.get("/exchange/admin", authenticate, authorize("exchange:admin_read"), adminListExchangeRequests);
returnsRouter.post("/exchange/admin", authenticate, authorize("exchange:admin_create"), adminCreateExchangeRequest);
returnsRouter.post("/exchange/admin/:id/decision", authenticate, authorize("exchange:admin_review"), adminDecideExchangeRequest);
returnsRouter.post("/exchange/admin/:id/settlement-amount", authenticate, authorize("exchange:admin_review"), adminAdjustExchangeSettlementAmount);
returnsRouter.post("/exchange/admin/:id/exception-resolution", authenticate, authorize("exchange:admin_review"), adminResolveExchangeException);
returnsRouter.post("/exchange/admin/:id/replacement-recovery", authenticate, authorize("exchange:admin_review"), adminRecordExchangeReplacementRecovery);
returnsRouter.post("/exchange/admin/:id/original-item/dispatch", authenticate, authorize("exchange:admin_review"), adminDispatchExchangeOriginalItem);
returnsRouter.post("/exchange/admin/:id/original-item/delivered", authenticate, authorize("exchange:admin_review"), adminConfirmExchangeOriginalItemDelivered);
returnsRouter.post("/exchange/admin/:id/create-ncm-waybills", authenticate, authorize("exchange:admin_review"), adminCreateNcmExchangeWaybills);
returnsRouter.post("/exchange/admin/:id/retry-ncm", authenticate, authorize("exchange:admin_review"), adminRetryExchangeSubmission);
returnsRouter.post("/exchange/admin/:id/reconcile", authenticate, authorize("exchange:admin_reconcile"), adminReconcileExchange);
returnsRouter.post("/exchange/admin/:id/inspection", authenticate, authorize("exchange:admin_review"), adminRecordExchangeInspection);
returnsRouter.post("/exchange/admin/:id/resolve-ncm", authenticate, authorize("exchange:admin_review"), adminResolveUnknownExchange);
returnsRouter.post("/exchange/admin/:id/ncm-waybills", authenticate, authorize("exchange:admin_review"), adminRegisterExchangeNcmWaybills);
returnsRouter.post("/exchange/admin/:id/verify-replacement", authenticate, authorize("exchange:admin_review"), adminVerifyExchangeNcmReplacement);
returnsRouter.post("/exchange/admin/:id/payment-review", authenticate, authorize("exchange:admin_review"), adminReviewExchangePaymentEvidence);

// Customer Returns (RMA)
returnsRouter.post("/customer/request", authenticate, authorize("returns:customer_create"), secureCustomerReturnEvidenceUpload, customerCreateReturnRequest);
returnsRouter.post("/customer/requests/:id/evidence", authenticate, authorize("returns:customer_create"), secureCustomerReturnEvidenceUpload, customerSubmitReturnEvidence);
returnsRouter.get("/customer/requests", authenticate, authorize("returns:customer_read"), customerListReturnRequests);
returnsRouter.get("/customer/manufacturer", authenticate, authorizeAny("distributor:delivery_return", "manufacturer:delivery_return", "returns:customer_read", "returns:admin_read"), setFulfillmentContext, manufacturerListReturnRequests);
returnsRouter.post("/customer/distributor/:id/inspection", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorInspectNcmCustomerReturn);
returnsRouter.post("/customer/distributor/:id/refund-adjustment", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, distributorRequestRefundAdjustment);
returnsRouter.post("/customer/distributor/:id/refund-payment", authenticate, authorize("distributor:delivery_return"), setFulfillmentContext, ...secureEvidenceUpload("evidence"), distributorSubmitCustomerRefund);
returnsRouter.get("/customer/list", authenticate, authorize("returns:admin_read"), getCustomerReturns);
returnsRouter.get("/customer/admin/order/:orderIdentifier", authenticate, authorize("returns:admin_create"), adminGetCustomerReturnOrderDetails);
returnsRouter.post("/customer/create", authenticate, authorize("returns:admin_create"), adminCreateReturnRequest);
returnsRouter.get("/customer/admin/requests/order/:orderId", authenticate, authorizeAny("returns:admin_read", "returns:admin_create"), adminListReturnRequests);
returnsRouter.get("/customer/admin/requests", authenticate, authorize("returns:admin_read"), adminListReturnRequests);
returnsRouter.post("/admin/ncm/reconcile-active", authenticate, authorizeAny("returns:admin_review", "exchange:admin_reconcile"), adminReconcileActiveNcmReturnExchange);
returnsRouter.post("/customer/admin/:id/decision", authenticate, authorize("returns:admin_review"), adminDecideReturnRequest);
returnsRouter.post("/customer/admin/:id/reconcile-ncm", authenticate, authorize("returns:admin_review"), adminReconcileCustomerReturnNcmStatus);
returnsRouter.post("/customer/admin/:id/ncm-cod", authenticate, authorize("returns:admin_review"), adminUpdateCustomerReturnRecordedNcmCod);
returnsRouter.post("/customer/admin/:id/ncm-waybills", authenticate, authorize("returns:admin_review"), adminRegisterCustomerReturnNcmWaybills);
returnsRouter.post("/customer/admin/:id/resolve-ncm", authenticate, authorize("returns:admin_review"), adminResolveUnknownReturn);
returnsRouter.post("/customer/admin/:id/exception-resolution", authenticate, authorize("returns:admin_review"), adminResolveCustomerReturnException);
returnsRouter.post("/customer/admin/:id/inspection", authenticate, authorize("returns:admin_inspect"), adminInspectReturn);
returnsRouter.post("/customer/admin/:id/refunded", authenticate, authorize("returns:admin_refund"), adminCompleteReturnRefund);
returnsRouter.post("/customer/admin/:id/refund-amount", authenticate, authorize("returns:admin_refund"), adminAdjustCustomerReturnRefund);
returnsRouter.post("/customer/admin/:id/refund-payer", authenticate, authorize("returns:admin_refund"), adminSwitchNcmCustomerReturnRefundToAdmin);
returnsRouter.post("/customer/admin/:id/distributor-refund-review", authenticate, authorize("returns:admin_refund"), adminReviewDistributorCustomerRefund);
returnsRouter.post("/customer/admin/:id/distributor-refund-adjustment-review", authenticate, authorize("returns:admin_refund"), adminReviewDistributorRefundAdjustment);
returnsRouter.post("/customer/admin/distributor-refunds/:documentId/settle", authenticate, authorize("returns:admin_refund"), adminSettleDistributorRefundPayable);

// Supplier Returns (Debit Notes)
returnsRouter.post("/supplier/create", authenticate, authorize("returns:supplier_create"), createSupplierReturn);
returnsRouter.get("/supplier/list", authenticate, authorize("returns:supplier_read"), getSupplierReturns);
returnsRouter.get("/supplier/inventory-options", authenticate, requireAdminRole, authorize("returns:supplier_create"), getSupplierReturnInventoryOptions);
returnsRouter.get("/supplier/reconciliation", authenticate, requireAdminRole, authorize("finance:payables_read"), getSupplierReturnReconciliation);
returnsRouter.get("/supplier/:id/applicable-bills", authenticate, requireAdminRole, authorize("finance:payable_settle"), getSupplierReturnApplicableBills);
returnsRouter.post("/supplier/:id/apply-credit", authenticate, requireAdminRole, authorize("finance:payable_settle"), applySupplierReturnCredit);

export default returnsRouter;
