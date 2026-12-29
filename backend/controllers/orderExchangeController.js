import { getPagination } from "../utils/pagination.js";
import {
  createAdminExchangeRequest,
  createCustomerExchangeRequest,
  decideCustomerExchangeRequest,
  confirmExchangeOriginalItemDelivered,
  dispatchExchangeOriginalItemToCustomer,
  listAdminExchangeRequests,
  listDistributorExchangeRequests,
  listCustomerExchangeRequests,
  listCustomerExchangeReplacementOptions,
  recordExchangeInspection,
  registerNcmExchangeWaybills,
  reconcileCustomerExchange,
  recordExchangeReplacementRecovery,
  resolveUnknownExchangeSubmission,
  resolveCustomerExchangeException,
  submitApprovedExchange,
  submitDistributorApprovedExchange,
  verifyNcmExchangeReplacementItems,
} from "../services/orderExchangeService.js";
import { updateCustomerExchangeSettlementAmount } from "../services/returnExchangeAdminAmountService.js";
import { processDistributorExchange } from "../services/distributorExchangeService.js";
import { issueDistributorExchangeDeliveryOtp } from "../services/distributorDeliveryOtpService.js";
import {
  reviewDistributorExchangePaymentEvidence,
  submitDistributorExchangePaymentEvidence,
} from "../services/distributorExchangePaymentService.js";
import { deleteEvidenceImage, uploadEvidenceImage } from "../utils/evidenceImageUpload.js";

const sendError = (res, error) => res.status(error.statusCode || error.status || 400).json({
  success: false,
  code: error.code || "EXCHANGE_REQUEST_FAILED",
  message: error.message || "Exchange request failed.",
});

export const customerCreateExchangeRequest = async (req, res) => {
  try {
    const result = await createCustomerExchangeRequest({
      customerId: req.userId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reasonCode: req.body.reasonCode,
      reasonDetails: req.body.reasonDetails,
      items: req.body.items,
      replacementItems: req.body.replacementItems,
    });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const customerListExchangeRequests = async (req, res) => {
  try {
    const requests = await listCustomerExchangeRequests({ customerId: req.userId, orderId: req.query.orderId });
    return res.json({ success: true, requests });
  } catch (error) {
    return sendError(res, error);
  }
};

export const customerListExchangeReplacementOptions = async (req, res) => {
  try {
    const result = await listCustomerExchangeReplacementOptions({
      customerId: req.userId,
      orderId: req.query.orderId,
      search: req.query.search,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorListExchangeRequests = async (req, res) => {
  try {
    const requests = await listDistributorExchangeRequests({ distributorId: req.distributorId });
    return res.json({ success: true, requests });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorProcessExchangeRequest = async (req, res) => {
  try {
    const request = await processDistributorExchange({
      requestId: req.params.id,
      distributorId: req.distributorId,
      actorId: req.auth?.accountId || req.auth?.userId,
      action: req.body.action,
      inspectedItems: req.body.items,
      notes: req.body.notes,
      deliveryOtpCode: req.body.deliveryOtpCode,
    });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorRequestExchangeDeliveryOtp = async (req, res) => {
  try {
    const result = await issueDistributorExchangeDeliveryOtp({
      exchangeRequestId: req.params.id,
      distributorId: req.distributorId,
      actorId: req.auth?.accountId || req.auth?.userId,
      requestIp: req.ip,
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorSubmitNcmExchange = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.auth?.distributorId;
    if (!distributorId) {
      return res.status(403).json({ success: false, code: "DISTRIBUTOR_PROFILE_REQUIRED", message: "An approved distributor profile is required." });
    }
    const request = await submitDistributorApprovedExchange({
      requestId: req.params.id,
      distributorId,
      actorId: req.auth?.accountId || req.auth?.userId,
      packageDetails: req.body?.packageDetails,
    });
    return res.json({ success: true, request, ncmSubmission: "NCM_SUBMITTED" });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorSubmitExchangePaymentEvidence = async (req, res) => {
  let uploadedEvidence;
  try {
    const distributorId = req.distributorId || req.auth?.distributorId;
    if (!distributorId) {
      return res.status(403).json({ success: false, code: "DISTRIBUTOR_PROFILE_REQUIRED", message: "An approved distributor profile is required." });
    }
    uploadedEvidence = await uploadEvidenceImage(req.file, "aama_financial_evidence/exchange_payments");
    const result = await submitDistributorExchangePaymentEvidence({
      distributorId,
      requestId: req.params.id,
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

export const adminReviewExchangePaymentEvidence = async (req, res) => {
  try {
    const result = await reviewDistributorExchangePaymentEvidence({
      requestId: req.params.id,
      cashEventId: req.body?.cashEventId,
      decision: req.body?.decision,
      reviewNotes: req.body?.reviewNotes,
      reviewerAccountId: req.auth?.accountId || req.auth?.userId || null,
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminListExchangeRequests = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const result = await listAdminExchangeRequests({
      status: req.query.status,
      skip: pagination.skip,
      take: pagination.limit,
      orderId: req.params.orderId || req.query.orderId,
    });
    return res.json({
      success: true,
      requests: result.requests,
      pagination: { ...pagination, total: result.total, totalPages: Math.ceil(result.total / pagination.limit) },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminDecideExchangeRequest = async (req, res) => {
  try {
    const result = await decideCustomerExchangeRequest({
      requestId: req.params.id,
      adminId: req.adminId,
      decision: req.body.decision,
      reason: req.body.reason,
      customerExchangeCharge: req.body.customerExchangeCharge,
      replacementCodAmount: req.body.replacementCodAmount,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminAdjustExchangeSettlementAmount = async (req, res) => {
  try {
    const request = await updateCustomerExchangeSettlementAmount({
      requestId: req.params.id,
      amount: req.body?.amount,
      reason: req.body?.reason,
      adminId: req.adminId,
      actorContext: {
        actorId: req.auth?.accountId,
        actorRole: req.auth?.role,
        portalSource: req.auth?.role || "ADMIN",
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminRetryExchangeSubmission = async (req, res) => {
  try {
    const request = await submitApprovedExchange(req.params.id, { adminNormalizationOnly: true });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminCreateNcmExchangeWaybills = async (req, res) => {
  return res.status(403).json({
    success: false,
    code: "NCM_EXCHANGE_DISTRIBUTOR_CONTROL_REQUIRED",
    message: "The assigned distributor must create NCM exchange waybills.",
  });
};

export const adminReconcileExchange = async (req, res) => {
  try {
    const result = await reconcileCustomerExchange(req.params.id, { refreshNcmCharges: true });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminRecordExchangeInspection = async (req, res) => {
  try {
    const request = await recordExchangeInspection({
      requestId: req.params.id,
      adminId: req.adminId,
      result: req.body.result,
      notes: req.body.notes,
    });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminResolveExchangeException = async (req, res) => {
  try {
    const result = await resolveCustomerExchangeException({
      requestId: req.params.id,
      adminId: req.adminId,
      actorContext: {
        actorId: req.auth?.accountId,
        actorRole: req.auth?.role,
        portalSource: req.auth?.role || "ADMIN",
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
      action: req.body?.action,
      reason: req.body?.reason,
      evidenceReference: req.body?.evidenceReference,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

const exchangeActorContext = (req) => ({
  actorId: req.auth?.accountId,
  actorRole: req.auth?.role,
  portalSource: req.auth?.role || "ADMIN",
  ipAddress: req.ip || null,
  userAgent: req.headers["user-agent"] || null,
  correlationId: req.correlationId || null,
});

export const adminRecordExchangeReplacementRecovery = async (req, res) => {
  try {
    const result = await recordExchangeReplacementRecovery({
      requestId: req.params.id,
      adminId: req.adminId,
      items: req.body?.items,
      reason: req.body?.reason,
      evidenceReference: req.body?.evidenceReference,
      actorContext: exchangeActorContext(req),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminDispatchExchangeOriginalItem = async (req, res) => {
  try {
    const result = await dispatchExchangeOriginalItemToCustomer({
      requestId: req.params.id,
      adminId: req.adminId,
      deliveryMode: req.body?.deliveryMode,
      trackingReference: req.body?.trackingReference,
      reason: req.body?.reason,
      actorContext: exchangeActorContext(req),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminConfirmExchangeOriginalItemDelivered = async (req, res) => {
  try {
    const result = await confirmExchangeOriginalItemDelivered({
      requestId: req.params.id,
      adminId: req.adminId,
      evidenceReference: req.body?.evidenceReference,
      reason: req.body?.reason,
      actorContext: exchangeActorContext(req),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminResolveUnknownExchange = async (req, res) => {
  try {
    const request = await resolveUnknownExchangeSubmission({
      requestId: req.params.id,
      adminId: req.adminId,
      outcome: req.body.outcome,
      ncmReturnOrderId: req.body.ncmReturnOrderId,
      ncmReplacementOrderId: req.body.ncmReplacementOrderId,
      returnPickupMode: req.body.returnPickupMode,
      reason: req.body.reason,
    });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminRegisterExchangeNcmWaybills = async (req, res) => {
  try {
    const request = await registerNcmExchangeWaybills({
      requestId: req.params.id,
      adminId: req.adminId,
      ncmReturnOrderId: req.body.ncmReturnOrderId,
      ncmReplacementOrderId: req.body.ncmReplacementOrderId,
      returnPickupMode: req.body.returnPickupMode,
      replacementItemsVerified: req.body.replacementItemsVerified,
      reason: req.body.reason,
    });
    return res.json({ success: true, request });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminVerifyExchangeNcmReplacement = async (req, res) => {
  try {
    const result = await verifyNcmExchangeReplacementItems({
      requestId: req.params.id,
      adminId: req.adminId,
      reason: req.body.reason,
      verifiedInNcmPortal: req.body.verifiedInNcmPortal,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminCreateExchangeRequest = async (req, res) => {
  try {
    const result = await createAdminExchangeRequest({
      adminId: req.adminId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reasonCode: req.body.reasonCode,
      reasonDetails: req.body.reasonDetails,
      items: req.body.items,
      replacementItems: req.body.replacementItems,
    });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};