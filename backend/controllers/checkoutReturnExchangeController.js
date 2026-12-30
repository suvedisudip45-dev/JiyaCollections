import {
  createMultiHubAdminExchangeRequest,
  createMultiHubAdminReturnRequest,
  createMultiHubCustomerExchangeRequest,
  createMultiHubCustomerReturnRequest,
  getAdminCheckoutGroupOrders,
  getCustomerCheckoutGroupOrders,
} from "../services/checkoutReturnExchangeService.js";
import {
  deleteCustomerReturnExchangeEvidence,
  uploadCustomerReturnExchangeEvidence,
} from "../utils/customerReturnExchangeEvidence.js";

const sendError = (res, error) => res.status(error.statusCode || error.status || 400).json({
  success: false,
  code: error.code || "MULTI_HUB_RETURN_EXCHANGE_FAILED",
  message: error.message || "Multi-hub return or exchange request failed.",
});

const parseJsonArrayField = (value, fieldName) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") {
    throw Object.assign(new Error(`A valid ${fieldName} list is required.`), {
      code: "INVALID_MULTI_HUB_SELECTION",
      statusCode: 400,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed)) return parsed;
  throw Object.assign(new Error(`A valid ${fieldName} list is required.`), {
    code: "INVALID_MULTI_HUB_SELECTION",
    statusCode: 400,
  });
};

export const customerGetCheckoutGroupOrders = async (req, res) => {
  try {
    const result = await getCustomerCheckoutGroupOrders({
      orderId: req.params.orderId,
      customerId: req.userId,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminGetCheckoutGroupOrders = async (req, res) => {
  try {
    const result = await getAdminCheckoutGroupOrders({ orderId: req.params.orderId });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const customerCreateMultiHubReturn = async (req, res) => {
  let evidence = [];
  try {
    evidence = await uploadCustomerReturnExchangeEvidence(
      req.files,
      `customer-return-exchange-evidence/${req.userId}`,
    );
    const result = await createMultiHubCustomerReturnRequest({
      customerId: req.userId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reason: req.body.reason,
      shipments: parseJsonArrayField(req.body.shipments, "shipments"),
      evidence,
    });
    if (result.duplicate) await deleteCustomerReturnExchangeEvidence(evidence);
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    await deleteCustomerReturnExchangeEvidence(evidence);
    return sendError(res, error);
  }
};

export const adminCreateMultiHubReturn = async (req, res) => {
  try {
    const result = await createMultiHubAdminReturnRequest({
      adminId: req.adminId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reason: req.body.reason,
      shipments: req.body.shipments,
    });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminCreateMultiHubExchange = async (req, res) => {
  try {
    const result = await createMultiHubAdminExchangeRequest({
      adminId: req.adminId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reasonCode: req.body.reasonCode,
      reasonDetails: req.body.reasonDetails,
      shipments: req.body.shipments,
    });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const customerCreateMultiHubExchange = async (req, res) => {
  let evidence = [];
  try {
    evidence = await uploadCustomerReturnExchangeEvidence(
      req.files,
      `customer-return-exchange-evidence/${req.userId}`,
    );
    const result = await createMultiHubCustomerExchangeRequest({
      customerId: req.userId,
      orderId: req.body.orderId,
      requestKey: req.body.requestKey,
      reasonCode: req.body.reasonCode,
      reasonDetails: req.body.reasonDetails,
      shipments: parseJsonArrayField(req.body.shipments, "shipments"),
      evidence,
    });
    if (result.duplicate) await deleteCustomerReturnExchangeEvidence(evidence);
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    await deleteCustomerReturnExchangeEvidence(evidence);
    return sendError(res, error);
  }
};
