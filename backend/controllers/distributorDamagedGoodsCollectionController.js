import {
  listDistributorDamagedGoodsCollections,
  recordDistributorDamagedGoodsCollection,
  scheduleDistributorDamagedGoodsCollection,
} from "../services/distributorDamagedGoodsCollectionService.js";

const adminActor = (req) => ({
  accountId: req.auth?.accountId || null,
  ipAddress: req.ip || null,
  userAgent: req.get("user-agent") || null,
  correlationId: req.requestId || req.correlationId || null,
});

const respondError = (res, error, action) => {
  console.error(`${action} error:`, error);
  if (error.code === "P2034") {
    error = Object.assign(new Error("Inventory changed during pickup processing. Refresh the damaged-stock list and retry."), {
      statusCode: 409,
      code: "DAMAGED_GOODS_RETRY",
    });
  } else if (error.code === "P2021" || error.code === "P2022") {
    error = Object.assign(new Error("Damaged-goods pickup storage is unavailable; apply the distributor stock reconciliation migration."), {
      statusCode: 503,
      code: "DAMAGED_GOODS_SCHEMA_NOT_READY",
    });
  }
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : "Unable to process the damaged-goods pickup.",
    ...(error.code ? { code: error.code } : {}),
  });
};

export const getAdminDistributorDamagedGoodsCollections = async (req, res) => {
  try {
    const result = await listDistributorDamagedGoodsCollections(req.params.id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return respondError(res, error, "getAdminDistributorDamagedGoodsCollections");
  }
};

export const scheduleAdminDistributorDamagedGoodsCollection = async (req, res) => {
  try {
    const result = await scheduleDistributorDamagedGoodsCollection({
      distributorId: req.params.id,
      scheduledFor: req.body?.scheduledFor,
      notes: req.body?.notes,
      lines: req.body?.lines,
      idempotencyKey: req.get("Idempotency-Key"),
      actor: adminActor(req),
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed ? "Damaged-goods pickup schedule already exists." : "Damaged-goods pickup scheduled.",
      ...result,
    });
  } catch (error) {
    return respondError(res, error, "scheduleAdminDistributorDamagedGoodsCollection");
  }
};

export const recordAdminDistributorDamagedGoodsCollection = async (req, res) => {
  try {
    const result = await recordDistributorDamagedGoodsCollection({
      distributorId: req.params.id,
      collectionId: req.params.collectionId,
      lines: req.body?.lines,
      notes: req.body?.notes,
      evidence: req.body?.evidence,
      idempotencyKey: req.get("Idempotency-Key"),
      actor: adminActor(req),
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed
        ? "Damaged-goods pickup receipt already recorded."
        : "Physical pickup recorded and goods moved to Admin return quarantine.",
      ...result,
    });
  } catch (error) {
    return respondError(res, error, "recordAdminDistributorDamagedGoodsCollection");
  }
};
