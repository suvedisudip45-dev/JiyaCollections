import { prisma } from "../config/db.js";
import {
  addPurchaseRewardVoucherCodes,
  getCustomerPurchaseRewards,
  listPurchaseRewardCampaigns,
  savePurchaseRewardCampaign,
} from "../services/purchaseRewardService.js";

const sendError = (res, error) => res.status(error.statusCode || (error.code ? 409 : 400)).json({
  success: false,
  message: error.message || "Reward promotion operation failed.",
  ...(error.code ? { code: error.code } : {}),
});

const actorContext = (req) => ({
  actorId: req.auth?.accountId || null,
  actorRole: req.auth?.role || "ADMIN",
  portalSource: req.auth?.role || "ADMIN",
  ipAddress: req.ip || null,
  userAgent: req.headers["user-agent"] || null,
  correlationId: req.correlationId || null,
});

export const listAdminPurchaseRewardCampaigns = async (_req, res) => {
  try {
    const campaigns = await listPurchaseRewardCampaigns();
    return res.json({ success: true, campaigns });
  } catch (error) {
    return sendError(res, error);
  }
};

export const saveAdminPurchaseRewardCampaign = async (req, res) => {
  try {
    const campaign = await prisma.$transaction((tx) =>
      savePurchaseRewardCampaign(req.body || {}, tx, actorContext(req))
    );
    return res.json({ success: true, campaign });
  } catch (error) {
    return sendError(res, error);
  }
};

export const addAdminPurchaseRewardCodes = async (req, res) => {
  try {
    const result = await prisma.$transaction((tx) => addPurchaseRewardVoucherCodes({
      campaignId: req.params.campaignId,
      codes: req.body?.codes,
      client: tx,
      actorContext: actorContext(req),
    }));
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error);
  }
};

export const getMyPurchaseRewards = async (req, res) => {
  try {
    const rewards = await getCustomerPurchaseRewards({ customerId: req.userId });
    return res.json({ success: true, rewards });
  } catch (error) {
    return sendError(res, error);
  }
};
