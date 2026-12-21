import {
  getAdminOrderControlDetails,
  updateAdminOrderAddress,
} from "../services/adminOrderControlService.js";
import { cancelAdminOrder } from "../services/orderCancellationService.js";
import {
  adjustAdminOrderPrice,
  recordAdminOrderBankPayment,
  recordAdminOrderCodReceipt,
} from "../services/adminOrderPriceAndPaymentService.js";

export const getAdminOrderControl = async (req, res) => {
  try {
    const result = await getAdminOrderControlDetails(req.params.orderId);
    if (!result) {
      return res.status(404).json({
        success: false,
        code: "ORDER_NOT_FOUND",
        message: "Order not found.",
      });
    }
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error("getAdminOrderControl error:", error);
    return res.status(500).json({
      success: false,
      code: "ORDER_CONTROL_DETAILS_UNAVAILABLE",
      message: "Order control details could not be loaded.",
    });
  }
};

export const updateAdminOrderAddressControl = async (req, res) => {
  try {
    const result = await updateAdminOrderAddress({
      orderId: req.params.orderId,
      address: req.body?.address,
      reason: req.body?.reason,
      actorId: req.auth.accountId,
      actorRole: req.auth.role || "ADMIN",
      requestContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({
      success: true,
      message: result.rerouteAfterDispatch
        ? "Delivery address updated. The assigned distributor has been notified to reroute the active delivery."
        : "Delivery address updated.",
      rerouteAfterDispatch: result.rerouteAfterDispatch,
    });
  } catch (error) {
    console.error("updateAdminOrderAddressControl error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ORDER_ADDRESS_UPDATE_FAILED",
      message: error.message || "Order delivery address could not be updated.",
    });
  }
};

export const adjustAdminOrderPriceControl = async (req, res) => {
  try {
    const result = await adjustAdminOrderPrice({
      orderId: req.params.orderId,
      kind: req.body?.kind,
      amount: req.body?.amount,
      reason: req.body?.reason,
      idempotencyKey: req.body?.idempotencyKey,
      actorId: req.auth.accountId,
      actorRole: req.auth.role || "ADMIN",
      requestContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({
      success: true,
      ...result,
      message: result.alreadyProcessed
        ? "This price adjustment was already recorded."
        : "Order price adjustment recorded.",
    });
  } catch (error) {
    console.error("adjustAdminOrderPriceControl error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ORDER_PRICE_ADJUSTMENT_FAILED",
      message: error.message || "Order price could not be adjusted.",
    });
  }
};

export const recordAdminOrderBankPaymentControl = async (req, res) => {
  try {
    const result = await recordAdminOrderBankPayment({
      orderId: req.params.orderId,
      tenderMethod: req.body?.tenderMethod,
      amount: req.body?.amount,
      financialAccountId: req.body?.financialAccountId,
      evidenceReference: req.body?.evidenceReference,
      idempotencyKey: req.body?.idempotencyKey,
      actorId: req.auth.accountId,
      actorRole: req.auth.role || "ADMIN",
      requestContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({
      success: true,
      ...result,
      message: result.alreadyProcessed
        ? "This bank/QR payment was already recorded."
        : "Verified bank/QR payment recorded. Any remaining COD balance was updated without changing delivery status.",
    });
  } catch (error) {
    console.error("recordAdminOrderBankPaymentControl error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ORDER_PAYMENT_RECORD_FAILED",
      message: error.message || "Order payment could not be recorded.",
    });
  }
};

export const recordAdminOrderCodReceiptControl = async (req, res) => {
  try {
    const result = await recordAdminOrderCodReceipt({
      orderId: req.params.orderId,
      tenderMethod: req.body?.tenderMethod,
      financialAccountId: req.body?.financialAccountId,
      evidenceReference: req.body?.evidenceReference,
      idempotencyKey: req.body?.idempotencyKey,
      actorId: req.auth.accountId,
      actorRole: req.auth.role || "ADMIN",
      requestContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({
      success: true,
      ...result,
      message: result.alreadyProcessed
        ? "This COD receipt was already recorded."
        : "COD receipt recorded and remaining customer balance updated.",
    });
  } catch (error) {
    console.error("recordAdminOrderCodReceiptControl error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ORDER_COD_RECEIPT_FAILED",
      message: error.message || "COD receipt could not be recorded.",
    });
  }
};

export const cancelAdminOrderControl = async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 10 || reason.length > 500) {
    return res.status(400).json({
      success: false,
      code: "INVALID_CANCELLATION",
      message: "A cancellation reason between 10 and 500 characters is required.",
    });
  }

  try {
    const result = await cancelAdminOrder({
      orderId: req.params.orderId,
      actorId: req.auth.accountId,
      reason,
    });
    const order = result.order
      ? {
          ...result.order,
          date: result.order.date == null ? result.order.date : Number(result.order.date),
        }
      : result.order;
    return res.json({
      success: true,
      alreadyCancelled: result.alreadyCancelled,
      message: result.alreadyCancelled ? "This order was already cancelled." : "Order cancelled successfully.",
      order,
    });
  } catch (error) {
    console.error("cancelAdminOrderControl error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ORDER_CANCELLATION_FAILED",
      message: error.message || "Order could not be cancelled.",
    });
  }
};
