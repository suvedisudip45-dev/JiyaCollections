import {
  getDistributorCashReconciliation,
  listDriverCashCollections,
  submitDriverCashHandover,
  verifyDriverCashHandover,
} from "../services/deliveryCashHandoverService.js";

const respondWithError = (res, error, fallbackMessage, fallbackCode) => {
  console.error(fallbackMessage, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || fallbackMessage,
    code: error.code || fallbackCode,
  });
};

export const getDriverCashCollectionsController = async (req, res) => {
  try {
    const records = await listDriverCashCollections({
      distributorId: req.distributorId,
      driverId: req.driverId,
    });
    return res.status(200).json({ success: true, records });
  } catch (error) {
    return respondWithError(res, error, "Driver COD collections could not be loaded.", "DRIVER_CASH_COLLECTIONS_LOAD_FAILED");
  }
};

export const submitDriverCashHandoverController = async (req, res) => {
  try {
    const result = await submitDriverCashHandover({
      distributorId: req.distributorId,
      driverId: req.driverId,
      actorAccountId: req.auth?.accountId,
      collectionEventIds: req.body?.collectionEventIds,
      submittedAmount: req.body?.submittedAmount,
      idempotencyKey: req.body?.idempotencyKey || req.headers?.["idempotency-key"],
      evidenceReference: req.body?.evidenceReference,
    });
    return res.status(result._replayed ? 200 : 201).json({
      success: true,
      handover: result,
      message: result._replayed
        ? "This COD cash handover was already submitted."
        : "COD cash handover submitted for distributor confirmation.",
    });
  } catch (error) {
    return respondWithError(res, error, "COD cash handover could not be submitted.", "DRIVER_CASH_HANDOVER_SUBMISSION_FAILED");
  }
};

export const getDistributorCashReconciliationController = async (req, res) => {
  try {
    const reconciliation = await getDistributorCashReconciliation({
      distributorId: req.distributorId,
    });
    return res.status(200).json(reconciliation);
  } catch (error) {
    return respondWithError(res, error, "Driver cash reconciliation could not be loaded.", "DRIVER_CASH_RECONCILIATION_LOAD_FAILED");
  }
};

export const verifyDistributorCashHandoverController = async (req, res) => {
  try {
    const handover = await verifyDriverCashHandover({
      distributorId: req.distributorId,
      handoverId: req.params.handoverId,
      actorAccountId: req.auth?.accountId,
      confirmedAmount: req.body?.confirmedAmount,
      reviewNotes: req.body?.reviewNotes,
    });
    return res.status(200).json({
      success: true,
      handover,
      message: handover._replayed
        ? "This cash handover confirmation was already recorded."
        : "Driver cash handover confirmed.",
    });
  } catch (error) {
    return respondWithError(res, error, "Driver cash handover could not be confirmed.", "DRIVER_CASH_HANDOVER_CONFIRMATION_FAILED");
  }
};
