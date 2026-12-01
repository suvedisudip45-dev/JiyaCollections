import {
  createBankStatementReconciliation,
  createCashCountReconciliation,
  listTreasuryReconciliations,
  previewTreasuryStatementCsv,
} from "../services/treasuryReconciliationService.js";

const respondWithError = (res, error, operation) => {
  if ((error.statusCode || 500) >= 500) console.error(`${operation} failed:`, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    code: error.code || "TREASURY_RECONCILIATION_FAILED",
    message: error.message || `${operation} could not be completed.`,
  });
};

export const previewTreasuryStatement = (req, res) => {
  try {
    const preview = previewTreasuryStatementCsv(req.body?.csvText);
    return res.json({ success: true, ...preview });
  } catch (error) {
    return respondWithError(res, error, "Statement CSV preview");
  }
};

export const createBankStatementReconciliationAdmin = async (req, res) => {
  try {
    const reconciliation = await createBankStatementReconciliation({
      ...req.body,
      createdByAccountId: req.auth?.accountId,
    });
    return res.status(201).json({ success: true, reconciliation });
  } catch (error) {
    return respondWithError(res, error, "Bank statement reconciliation");
  }
};

export const createCashCountReconciliationAdmin = async (req, res) => {
  try {
    const reconciliation = await createCashCountReconciliation({
      ...req.body,
      createdByAccountId: req.auth?.accountId,
    });
    return res.status(201).json({ success: true, reconciliation });
  } catch (error) {
    return respondWithError(res, error, "Cash count reconciliation");
  }
};

export const listTreasuryReconciliationsAdmin = async (req, res) => {
  try {
    const reconciliations = await listTreasuryReconciliations({ limit: req.query.limit || 20 });
    return res.json({ success: true, reconciliations });
  } catch (error) {
    return respondWithError(res, error, "Treasury reconciliation history");
  }
};
