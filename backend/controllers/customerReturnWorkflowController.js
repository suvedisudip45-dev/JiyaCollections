import { getPagination } from "../utils/pagination.js";
import {
  createCustomerReturnRequest as createRequest,
  addCustomerReturnEvidence,
  decideCustomerReturnRequest,
  getAdminCustomerReturnOrderDetails,
  inspectDistributorNcmCustomerReturn,
  inspectCustomerReturn,
  listAdminCustomerReturns,
  listCustomerReturnRequests,
  listManufacturerCustomerReturns,
  markCustomerReturnRefunded,
  reconcileCustomerReturnNcmStatus,
  registerCustomerReturnNcmWaybills,
  resolveCustomerReturnException,
  resolveUnknownCustomerReturn,
  switchNcmCustomerReturnRefundToAdmin,
  updateCustomerReturnRecordedNcmCod,
} from "../services/customerReturnWorkflowService.js";
import {
  requestDistributorRefundAdjustment,
  reviewDistributorCustomerRefund,
  reviewDistributorRefundAdjustment,
  submitDistributorCustomerRefund,
} from "../services/distributorReturnRefundService.js";
import { updateCustomerReturnApprovedRefund } from "../services/returnExchangeAdminAmountService.js";
import { requestAccountingActionApproval } from "../services/accountingActionApprovalService.js";
import { deleteEvidenceImage, uploadEvidenceImage } from "../utils/evidenceImageUpload.js";
import {
  deleteCustomerReturnExchangeEvidence,
  exposeCustomerReturnExchangeEvidence,
  redactCustomerReturnExchangeEvidence,
  uploadCustomerReturnExchangeEvidence,
} from "../utils/customerReturnExchangeEvidence.js";
import { reconcileActiveNcmReturnExchange } from "../services/ncmReturnExchangeReconciliationService.js";

const sendError = (res, error) => res.status(error.statusCode || error.status || 400).json({
  success: false,
  code: error.code || "RETURN_REQUEST_FAILED",
  message: error.message || "Return request failed.",
});

const actorContextFromRequest = (req) => ({
  actorId: req.auth?.accountId,
  actorRole: req.auth?.role,
  portalSource: req.auth?.role || "ADMIN",
  ipAddress: req.ip || null,
  userAgent: req.headers["user-agent"] || null,
  correlationId: req.correlationId || null,
});

export const customerCreateReturnRequest = async (req, res) => {
  let evidence = [];
  try {
    evidence = await uploadCustomerReturnExchangeEvidence(
      req.files,
      `customer-return-exchange-evidence/${req.userId}`,
    );
    const result = await createRequest({
      orderId: req.body.orderId,
      customerId: req.userId,
      requestKey: req.body.requestKey,
      reason: req.body.reason,
      items: parseJsonArrayField(req.body.items, "items"),
      evidence,
      actorRole: "CUSTOMER",
    });
    if (result.duplicate) await deleteCustomerReturnExchangeEvidence(evidence);
    return res.status(result.duplicate ? 200 : 201).json({
      success: true,
      ...result,
      returnRecord: exposeCustomerReturnExchangeEvidence(result.returnRecord),
    });
  } catch (error) {
    await deleteCustomerReturnExchangeEvidence(evidence);
    return sendError(res, error);
  }
};

const parseJsonArrayField = (value, fieldName) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") {
    throw Object.assign(new Error(`A valid ${fieldName} list is required.`), {
      code: "INVALID_RETURN_REQUEST",
      statusCode: 400,
    });
  }
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // The request is rejected below; malformed JSON is never treated as an empty list.
  }
  throw Object.assign(new Error(`A valid ${fieldName} list is required.`), {
    code: "INVALID_RETURN_REQUEST",
    statusCode: 400,
  });
};

export const customerSubmitReturnEvidence = async (req, res) => {
  let evidence = [];
  try {
    evidence = await uploadCustomerReturnExchangeEvidence(
      req.files,
      `customer-return-exchange-evidence/${req.userId}`,
    );
    const result = await addCustomerReturnEvidence({
      returnId: req.params.id,
      customerId: req.userId,
      requestKey: req.body.requestKey,
      evidence,
      note: req.body.note,
    });
    if (result.duplicate) await deleteCustomerReturnExchangeEvidence(evidence);
    return res.status(200).json({
      success: true,
      ...result,
      returnRecord: exposeCustomerReturnExchangeEvidence(result.returnRecord),
    });
  } catch (error) {
    await deleteCustomerReturnExchangeEvidence(evidence);
    return sendError(res, error);
  }
};

export const customerListReturnRequests = async (req, res) => {
  try {
    const returns = await listCustomerReturnRequests({ customerId: req.userId });
    return res.json({ success: true, returns: exposeCustomerReturnExchangeEvidence(returns) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const manufacturerListReturnRequests = async (req, res) => {
  try {
    const returns = await listManufacturerCustomerReturns({
      manufacturerId: req.manufacturerId,
      distributorId: req.distributorId,
    });
    return res.json({ success: true, returns: redactCustomerReturnExchangeEvidence(returns) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorInspectNcmCustomerReturn = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.auth?.distributorId;
    if (!distributorId) {
      return res.status(403).json({ success: false, code: "DISTRIBUTOR_PROFILE_REQUIRED", message: "An approved distributor profile is required." });
    }
    const returnRecord = await inspectDistributorNcmCustomerReturn({
      returnId: req.params.id,
      distributorId,
      actorId: req.auth?.accountId || req.auth?.userId,
      items: req.body?.items,
      notes: req.body?.notes,
    });
    return res.json({ success: true, returnRecord: redactCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminCreateReturnRequest = async (req, res) => {
  try {
    const result = await createRequest({
      orderId: req.body.orderId,
      adminId: req.adminId,
      requestKey: req.body.requestKey,
      reason: req.body.reason,
      items: req.body.items,
      actorRole: "ADMIN",
    });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminGetCustomerReturnOrderDetails = async (req, res) => {
  try {
    const result = await getAdminCustomerReturnOrderDetails(req.params.orderIdentifier);
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminListReturnRequests = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const result = await listAdminCustomerReturns({
      skip: pagination.skip,
      take: pagination.limit,
      status: req.query.status,
      orderId: req.params.orderId || req.query.orderId,
    });
    return res.json({
      success: true,
      returns: exposeCustomerReturnExchangeEvidence(result.returns),
      pagination: { ...pagination, total: result.total, totalPages: Math.ceil(result.total / pagination.limit) },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminReconcileActiveNcmReturnExchange = async (req, res) => {
  try {
    const result = await reconcileActiveNcmReturnExchange({ limit: req.query.limit });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminDecideReturnRequest = async (req, res) => {
  try {
    const returnRecord = await decideCustomerReturnRequest({
      returnId: req.params.id,
      adminId: req.adminId,
      actorContext: actorContextFromRequest(req),
      decision: req.body.decision,
      reason: req.body.reason,
      refundPayer: req.body.refundPayer,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminRegisterCustomerReturnNcmWaybills = async (req, res) => {
  try {
    const returnRecord = await registerCustomerReturnNcmWaybills({
      returnId: req.params.id,
      adminId: req.adminId,
      pickupOrderId: req.body.pickupOrderId,
      dropoffOrderId: req.body.dropoffOrderId,
      pickupCodCharge: req.body.pickupCodCharge,
      dropoffCodCharge: req.body.dropoffCodCharge,
      reason: req.body.reason,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminInspectReturn = async (req, res) => {
  try {
    const returnRecord = await inspectCustomerReturn({
      returnId: req.params.id,
      adminId: req.adminId,
      actorContext: actorContextFromRequest(req),
      result: req.body.result,
      notes: req.body.notes,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminCompleteReturnRefund = async (req, res) => {
  try {
    const returnRecord = await markCustomerReturnRefunded({
      returnId: req.params.id,
      adminId: req.adminId,
      actorContext: actorContextFromRequest(req),
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminAdjustCustomerReturnRefund = async (req, res) => {
  try {
    const returnRecord = await updateCustomerReturnApprovedRefund({
      returnId: req.params.id,
      amount: req.body?.amount,
      reason: req.body?.reason,
      adminId: req.adminId,
      actorContext: actorContextFromRequest(req),
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminSwitchNcmCustomerReturnRefundToAdmin = async (req, res) => {
  try {
    const returnRecord = await switchNcmCustomerReturnRefundToAdmin({
      returnId: req.params.id,
      adminId: req.adminId,
      reason: req.body?.reason,
      actorContext: actorContextFromRequest(req),
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminReviewDistributorCustomerRefund = async (req, res) => {
  try {
    const result = await reviewDistributorCustomerRefund({
      distributorId: req.body?.distributorId,
      returnId: req.params.id,
      decision: req.body?.decision,
      reviewNotes: req.body?.reviewNotes,
      reviewerAccountId: req.auth?.accountId || req.auth?.userId || null,
      actorContext: actorContextFromRequest(req),
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorRequestRefundAdjustment = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.auth?.distributorId;
    if (!distributorId) {
      return res.status(403).json({ success: false, code: "DISTRIBUTOR_PROFILE_REQUIRED", message: "An approved distributor profile is required." });
    }
    const result = await requestDistributorRefundAdjustment({
      distributorId,
      returnId: req.params.id,
      amount: req.body?.amount,
      reason: req.body?.reason,
      idempotencyKey: req.body?.idempotencyKey || req.headers?.["idempotency-key"],
      recordedByAccountId: req.auth?.accountId || req.auth?.userId || null,
      actorContext: actorContextFromRequest(req),
    });
    return res.status(result.isReplay ? 200 : 201).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorSubmitCustomerRefund = async (req, res) => {
  let uploadedEvidence;
  try {
    const distributorId = req.distributorId || req.auth?.distributorId;
    if (!distributorId) {
      return res.status(403).json({ success: false, code: "DISTRIBUTOR_PROFILE_REQUIRED", message: "An approved distributor profile is required." });
    }
    uploadedEvidence = await uploadEvidenceImage(req.file, "aama_financial_evidence/customer_refunds");
    const result = await submitDistributorCustomerRefund({
      distributorId,
      returnId: req.params.id,
      amount: req.body?.amount,
      paymentMethod: req.body?.paymentMethod,
      externalReference: req.body?.externalReference,
      evidenceUrl: uploadedEvidence.secure_url,
      idempotencyKey: req.body?.idempotencyKey || req.headers?.["idempotency-key"],
      recordedByAccountId: req.auth?.accountId || req.auth?.userId || null,
    });
    if (result.isReplay && uploadedEvidence?.public_id) {
      await deleteEvidenceImage(uploadedEvidence.public_id);
    }
    return res.status(result.isReplay ? 200 : 201).json(result);
  } catch (error) {
    if (uploadedEvidence?.public_id) await deleteEvidenceImage(uploadedEvidence.public_id);
    return sendError(res, error);
  }
};

export const adminReviewDistributorRefundAdjustment = async (req, res) => {
  try {
    const result = await reviewDistributorRefundAdjustment({
      returnId: req.params.id,
      decision: req.body?.decision,
      reviewNotes: req.body?.reviewNotes,
      reviewerAccountId: req.auth?.accountId || req.auth?.userId || null,
      actorContext: actorContextFromRequest(req),
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminSettleDistributorRefundPayable = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "DISTRIBUTOR_REFUND_PAYOUT",
      requestKey: req.headers?.["idempotency-key"] || req.body?.idempotencyKey || "",
      payload: {
        distributorId: req.body?.distributorId,
        accountingDocumentId: req.params.documentId,
        financialAccountId: req.body?.financialAccountId,
        amount: req.body?.amount,
        reason: req.body?.reason,
      },
      actor: {
        accountId: req.auth?.accountId || req.auth?.userId || null,
        role: req.auth?.role,
      },
      auditContext: actorContextFromRequest(req),
    });
    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay ? "This distributor refund payout request already exists." : "Distributor refund payout submitted for independent Admin approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminResolveUnknownReturn = async (req, res) => {
  try {
    const returnRecord = await resolveUnknownCustomerReturn({
      returnId: req.params.id,
      adminId: req.adminId,
      outcome: req.body.outcome,
      reason: req.body.reason,
      ncmOrderId: req.body.ncmOrderId,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminReconcileCustomerReturnNcmStatus = async (req, res) => {
  try {
    const result = await reconcileCustomerReturnNcmStatus({
      returnId: req.params.id,
      adminId: req.adminId,
      refreshNcmCharges: true,
    });
    return res.json({
      success: true,
      ...result,
      ...(result.returnRecord
        ? { returnRecord: exposeCustomerReturnExchangeEvidence(result.returnRecord) }
        : {}),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminUpdateCustomerReturnRecordedNcmCod = async (req, res) => {
  try {
    const returnRecord = await updateCustomerReturnRecordedNcmCod({
      returnId: req.params.id,
      pickupCodCharge: req.body.pickupCodCharge,
      dropoffCodCharge: req.body.dropoffCodCharge,
      adminId: req.adminId,
      reason: req.body.reason,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminResolveCustomerReturnException = async (req, res) => {
  try {
    const returnRecord = await resolveCustomerReturnException({
      returnId: req.params.id,
      adminId: req.adminId,
      actorContext: actorContextFromRequest(req),
      action: req.body?.action,
      reason: req.body?.reason,
      evidenceReference: req.body?.evidenceReference,
    });
    return res.json({ success: true, returnRecord: exposeCustomerReturnExchangeEvidence(returnRecord) });
  } catch (error) {
    return sendError(res, error);
  }
};