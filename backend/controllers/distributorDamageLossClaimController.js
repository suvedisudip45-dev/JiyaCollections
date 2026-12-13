import {
  listAdminDistributorDamageLossCases,
  reviewDistributorDamageLossCase,
} from "../services/distributorDamageLossClaimService.js";

const adminActor = (req) => ({
  accountId: req.auth?.accountId || req.auth?.userId || null,
  ipAddress: req.ip || null,
  userAgent: req.get("user-agent") || null,
  correlationId: req.requestId || req.correlationId || null,
});

export const getAdminDistributorDamageLossCases = async (req, res) => {
  try {
    const result = await listAdminDistributorDamageLossCases(req.params.id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error("getAdminDistributorDamageLossCases error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to load distributor damage/loss cases.",
      code: error.code || "DISTRIBUTOR_DAMAGE_LOSS_CASES_ERROR",
    });
  }
};

export const reviewAdminDistributorDamageLossCase = async (req, res) => {
  try {
    const result = await reviewDistributorDamageLossCase({
      ...req.body,
      distributorId: req.params.id,
      discrepancyId: req.params.discrepancyId,
    }, adminActor(req));
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      replayed: result.replayed,
      claim: result.claim,
      message: result.replayed ? "This damage/loss decision was already recorded." : "Damage/loss decision recorded.",
    });
  } catch (error) {
    console.error("reviewAdminDistributorDamageLossCase error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to record the damage/loss decision.",
      code: error.code || "DISTRIBUTOR_DAMAGE_LOSS_REVIEW_ERROR",
    });
  }
};
