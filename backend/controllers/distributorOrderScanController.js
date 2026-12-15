import { prisma } from "../config/db.js";
import {
  getDistributorOrderScanProgress,
  recordDistributorOrderScan,
} from "../services/distributorOrderScanService.js";

const respondError = (res, error) => res.status(error.statusCode || 500).json({
  success: false,
  code: error.code || "DISTRIBUTOR_ORDER_SCAN_FAILED",
  message: error.statusCode ? error.message : "The order scan could not be recorded.",
});

export const getDistributorOrderScanProgressController = async (req, res) => {
  try {
    const progress = await prisma.$transaction((tx) => getDistributorOrderScanProgress({
      tx,
      distributorId: req.distributorId,
      contextType: req.params.contextType,
      contextId: req.params.contextId,
    }));
    return res.json({ success: true, progress });
  } catch (error) {
    return respondError(res, error);
  }
};

export const recordDistributorOrderScanController = async (req, res) => {
  try {
    const progress = await prisma.$transaction((tx) => recordDistributorOrderScan({
      tx,
      distributorId: req.distributorId,
      actorId: req.auth?.accountId || req.auth?.userId || null,
      contextType: req.body?.contextType,
      contextId: req.body?.contextId,
      action: req.body?.action,
      scanCode: req.body?.scanCode,
      condition: req.body?.condition,
      scanId: req.body?.scanId,
      idempotencyKey: req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    }), { isolationLevel: "Serializable" });
    return res.json({ success: true, progress });
  } catch (error) {
    return respondError(res, error);
  }
};
