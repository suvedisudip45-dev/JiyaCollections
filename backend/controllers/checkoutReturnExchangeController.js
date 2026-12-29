import {
  createMultiHubAdminExchangeRequest,
  createMultiHubAdminReturnRequest,
  createMultiHubCustomerExchangeRequest,
  createMultiHubCustomerReturnRequest,
  getAdminCheckoutGroupOrders,
  getCustomerCheckoutGroupOrders,
} from "../services/checkoutReturnExchangeService.js";

const sendError = (res, error) => res.status(error.statusCode || error.status || 400).json({
  success: false,
  code: error.code || "MULTI_HUB_RETURN_EXCHANGE_FAILED",
  message: error.message || "Multi-hub return or exchange request failed.",
});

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
  try {
    const result = await createMultiHubCustomerReturnRequest({
      customerId: req.userId,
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
  try {
    const result = await createMultiHubCustomerExchangeRequest({
      customerId: req.userId,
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
