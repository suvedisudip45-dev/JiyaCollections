import {
  createManufacturerDamageClaim,
  executeManufacturerDamageCredit,
  listManufacturerDamageClaimCandidates,
  prepareManufacturerDamageReturn,
  dispatchManufacturerDamageReturn,
  receiveManufacturerDamageReturn,
  recordManufacturerDamageReceiptDiscrepancyReview,
  approveManufacturerDamageReceiptWriteOff,
  prepareManufacturerDamageReplacement,
  listManufacturerDamageClaims,
  respondManufacturerDamageClaim,
  reviewManufacturerDamageClaim,
} from "../services/manufacturerDamageClaimService.js";

const sendError = (res, error) => res.status(error.statusCode || 400).json({
  success: false,
  code: error.code || "MANUFACTURER_DAMAGE_CLAIM_FAILED",
  message: error.message || "Manufacturer damage claim request failed.",
});

export const distributorCreateManufacturerDamageClaim = async (req, res) => {
  try {
    const result = await createManufacturerDamageClaim({
      distributorId: req.distributorId,
      actorId: req.auth?.accountId || req.auth?.userId,
      input: { ...req.body, requestKey: req.headers["idempotency-key"] || req.body?.requestKey },
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      claim: result.claim,
      replayed: result.replayed,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorListManufacturerDamageClaims = async (req, res) => {
  try {
    const claims = await listManufacturerDamageClaims({ distributorId: req.distributorId });
    return res.json({ success: true, claims });
  } catch (error) {
    return sendError(res, error);
  }
};

export const distributorListManufacturerDamageClaimCandidates = async (req, res) => {
  try {
    const result = await listManufacturerDamageClaimCandidates({
      distributorId: req.distributorId,
      sourceType: req.query?.sourceType,
      sourceId: req.query?.sourceId,
      manufacturerId: req.query?.manufacturerId,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const manufacturerListDamageClaims = async (req, res) => {
  try {
    const claims = await listManufacturerDamageClaims({ manufacturerId: req.manufacturerId });
    return res.json({ success: true, claims });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminListManufacturerDamageClaims = async (_req, res) => {
  try {
    const claims = await listManufacturerDamageClaims({ admin: true });
    return res.json({ success: true, claims });
  } catch (error) {
    return sendError(res, error);
  }
};

export const manufacturerRespondToDamageClaim = async (req, res) => {
  try {
    const claim = await respondManufacturerDamageClaim({
      claimId: req.params.id,
      manufacturerId: req.manufacturerId,
      resolutionType: req.body?.resolutionType,
      decision: req.body?.decision,
      evidence: req.body?.evidence,
    });
    return res.json({ success: true, claim });
  } catch (error) {
    return sendError(res, error);
  }
};

export const manufacturerReceiveDamageReturn = async (req, res) => {
  try {
    const claim = await receiveManufacturerDamageReturn({
      claimId: req.params.id,
      manufacturerId: req.manufacturerId,
      actorId: req.auth?.accountId || req.auth?.userId,
      input: {
        ...req.body,
        requestKey: req.headers["idempotency-key"] || req.body?.requestKey,
      },
    });
    return res.json({ success: true, claim });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminReviewManufacturerDamageClaim = async (req, res) => {
  try {
    const claim = await reviewManufacturerDamageClaim({
      claimId: req.params.id,
      decision: req.body?.decision,
      reason: req.body?.reason,
    });
    return res.json({ success: true, claim });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminExecuteManufacturerDamageCredit = async (req, res) => {
  try {
    const claim = await executeManufacturerDamageCredit({
      claimId: req.params.id,
      actorId: req.auth?.accountId || req.auth?.userId,
    });
    return res.json({ success: true, claim });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminPrepareManufacturerDamageReplacement = async (req, res) => {
  try {
    const result = await prepareManufacturerDamageReplacement({
      claimId: req.params.id,
      actorId: req.auth?.accountId || req.auth?.userId,
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed
        ? "Replacement stock transfer already prepared."
        : "Replacement stock transfer prepared from verified factory stock.",
      ...result,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminPrepareManufacturerDamageReturn = async (req, res) => {
  try {
    const result = await prepareManufacturerDamageReturn({
      claimId: req.params.id,
      actorId: req.auth?.accountId || req.auth?.userId,
    });
    return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminDispatchManufacturerDamageReturn = async (req, res) => {
  try {
    const claim = await dispatchManufacturerDamageReturn({
      claimId: req.params.id,
      actorId: req.auth?.accountId || req.auth?.userId,
    });
    return res.json({ success: true, claim });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminReviewManufacturerDamageReceiptDiscrepancy = async (req, res) => {
  try {
    const result = await recordManufacturerDamageReceiptDiscrepancyReview({
      claimId: req.params.id,
      discrepancyId: req.params.discrepancyId,
      actorId: req.auth?.accountId || req.auth?.userId,
      input: {
        ...req.body,
        requestKey: req.headers["idempotency-key"] || req.body?.requestKey,
      },
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed
        ? "Receipt discrepancy investigation note already recorded."
        : "Investigation note recorded; discrepancy remains open and under review.",
      ...result,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

export const adminApproveManufacturerDamageReceiptWriteOff = async (req, res) => {
  try {
    const claim = await approveManufacturerDamageReceiptWriteOff({
      claimId: req.params.id,
      actorId: req.auth?.accountId || req.auth?.userId,
      input: {
        ...req.body,
        requestKey: req.headers["idempotency-key"] || req.body?.requestKey,
      },
    });
    return res.json({
      success: true,
      message: "Short-receipt write-off approved and recorded; no additional COGS journal was posted.",
      claim,
    });
  } catch (error) {
    return sendError(res, error);
  }
};
