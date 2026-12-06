import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { prisma } from "../config/db.js";
import {
  getPartnerById,
  getPartnerCampaigns,
  getPartnerCampaignDetail,
  getPartnerCards,
  getPartnerCardDetail,
  getPartnerMetrics,
  getPartnerRedemptions,
  validatePartnerQr,
} from "../services/marketingPartnerService.js";
import { assignAccountRole } from "../services/rbacService.js";
import { login as unifiedLogin } from "./authController.js";
import { decryptPasswordEnvelope } from "../utils/passwordEncryption.js";
import { validateStrongPassword } from "../utils/passwordPolicy.js";
import { logAuthEvent } from "../services/authService.js";

const sendError = (res, error) => {
  const status =
    error.code === "PARTNER_FORBIDDEN" ? 403 :
    error.code === "INVALID_INPUT" ? 400 : 400;
  return res.status(status).json({
    success: false,
    message: error.message || "Operation failed.",
    code: error.code || "PARTNER_ERROR",
  });
};

// POST /partner/login
export const partnerLogin = (req, res) => {
  req.body = { ...(req.body || {}), portal: "MARKETING_PARTNER", targetPortal: "MARKETING_PARTNER" };
  return unifiedLogin(req, res);
};

// POST /partner/signup
export const partnerSignup = async (req, res) => {
  try {
    const { name, email, passwordEnvelope, contactPhone, website, address } = req.body || {};
    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!String(name || "").trim() || !normalizedEmail || !passwordEnvelope) {
      return res.status(400).json({ success: false, message: "Business name, email, and password are required." });
    }
    const password = decryptPasswordEnvelope(passwordEnvelope, { expectedPurpose: "PARTNER_SIGNUP" });
    const policyError = validateStrongPassword(password);
    if (policyError) return res.status(400).json({ success: false, message: policyError });

    const existing = await prisma.authAccount.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
    if (existing) return res.status(409).json({ success: false, message: "An account with this email already exists." });

    const passwordHash = await bcrypt.hash(String(password), 10);
    const code = `PENDING-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

    await prisma.$transaction(async (tx) => {
      const account = await tx.authAccount.create({
        data: {
          email: normalizedEmail,
          phone: contactPhone ? String(contactPhone).trim() : null,
          passwordHash,
          role: "MARKETING_PARTNER",
          status: "PENDING_APPROVAL",
          isEmailVerified: false,
          isPhoneVerified: false,
        },
      });
      await assignAccountRole(account.id, "MARKETING_PARTNER", { client: tx });

      await tx.marketingPartner.create({
        data: {
          accountId: account.id,
          code,
          name: String(name).trim(),
          email: normalizedEmail,
          passwordHash,
          status: "PENDING",
          contactPhone: contactPhone ? String(contactPhone).trim() : null,
          website: website ? String(website).trim() : null,
          address: address ? String(address).trim() : null,
        },
      });
    });

    return res.status(201).json({ success: true, message: "Signup submitted. An administrator must verify your account and assign your partner code before login." });
  } catch (error) {
    if (error.code === "P2002") return res.status(409).json({ success: false, message: "An account with this email already exists." });
    const statusCode = error.statusCode || (error.code === "INVALID_PASSWORD_ENVELOPE" ? 400 : 500);
    return res.status(statusCode).json({
      success: false,
      message: statusCode >= 500 ? "Signup could not be completed." : error.message || "Signup failed.",
      code: error.code,
    });
  }
};

// GET /partner/profile
export const getProfile = async (req, res) => {
  try {
    const partner = await getPartnerById(req.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: "Partner not found." });
    return res.json({ success: true, partner });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/campaigns
export const listCampaigns = async (req, res) => {
  try {
    const result = await getPartnerCampaigns({
      partnerId: req.partnerId,
      status: req.query.status,
      page: req.query.page,
      limit: req.query.limit,
      search: String(req.query.search || "").trim() || undefined,
    });
    return res.json(Array.isArray(result) ? { success: true, campaigns: result } : { success: true, ...result });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/campaigns/:id
export const getCampaignDetail = async (req, res) => {
  try {
    const campaign = await getPartnerCampaignDetail({ partnerId: req.partnerId, campaignId: req.params.id });
    return res.json({ success: true, campaign });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/cards
export const listCards = async (req, res) => {
  try {
    const { campaignId, status, page = 1, limit = 50 } = req.query;
    const [cards, total] = await getPartnerCards({ partnerId: req.partnerId, campaignId, status, page, limit });
    return res.json({ success: true, cards, total, page: Number(page), limit: Number(limit) });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/cards/:id
export const getCardDetail = async (req, res) => {
  try {
    const card = await getPartnerCardDetail({ partnerId: req.partnerId, cardId: req.params.id });
    return res.json({ success: true, card });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/metrics
export const getMetrics = async (req, res) => {
  try {
    const metrics = await getPartnerMetrics(req.partnerId);
    return res.json({ success: true, metrics });
  } catch (error) { return sendError(res, error); }
};

// GET /partner/redemptions
export const listRedemptions = async (req, res) => {
  try {
    const { campaignId, status, page = 1, limit = 50 } = req.query;
    const [redemptions, total] = await getPartnerRedemptions({ partnerId: req.partnerId, campaignId, status, page, limit });
    return res.json({ success: true, redemptions, total, page: Number(page), limit: Number(limit) });
  } catch (error) { return sendError(res, error); }
};

// POST /partner/qr/validate
export const validateQr = async (req, res) => {
  try {
    const { cardCode } = req.body;
    const result = await validatePartnerQr({ partnerId: req.partnerId, cardCode });
    return res.json({ success: true, ...result });
  } catch (error) { return sendError(res, error); }
};

// POST /partner/redemptions/redeem
export const redeemBenefit = async (req, res) => {
  try {
    const { cardCode, benefitId } = req.body;
    if (!cardCode || !benefitId) {
      return res.status(400).json({ success: false, message: "cardCode and benefitId are required." });
    }
    const result = await (await import("../services/marketingPartnerService.js")).redeemPartnerBenefit({
      partnerId: req.partnerId,
      cardCode,
      benefitId,
    });
    return res.json({ success: true, ...result });
  } catch (error) { return sendError(res, error); }
};

// POST /partner/redemptions/reject
export const rejectCard = async (req, res) => {
  try {
    const { cardCode, reason } = req.body;
    if (!cardCode) {
      return res.status(400).json({ success: false, message: "cardCode is required." });
    }
    const result = await (await import("../services/marketingPartnerService.js")).rejectPartnerCard({
      partnerId: req.partnerId,
      cardCode,
      reason,
    });
    return res.json({ success: true, ...result });
  } catch (error) { return sendError(res, error); }
};


// PUT /partner/profile
export const updateProfile = async (req, res) => {
  try {
    const { name, contactPhone, website, address } = req.body;
    const partner = await (await import("../services/marketingPartnerService.js")).updatePartnerProfile({
      partnerId: req.partnerId,
      name,
      contactPhone,
      website,
      address,
    });
    return res.json({ success: true, partner });
  } catch (error) { return sendError(res, error); }
};

// POST /partner/change-password
export const changePassword = async (req, res) => {
  try {
    const currentPassword = decryptPasswordEnvelope(req.body?.currentPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_CURRENT",
    });
    const newPassword = decryptPasswordEnvelope(req.body?.newPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_NEW",
    });
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: "Both current and new password are required." });
    }
    const policyError = validateStrongPassword(newPassword);
    if (policyError) return res.status(400).json({ success: false, message: policyError });

    const partner = await prisma.marketingPartner.findUnique({
      where: { id: req.partnerId },
      select: { id: true, accountId: true },
    });
    const account = partner?.accountId
      ? await prisma.authAccount.findUnique({ where: { id: partner.accountId } })
      : null;
    if (!partner || !account) {
      return res.status(404).json({ success: false, message: "Partner not found." });
    }
    const isMatch = await bcrypt.compare(currentPassword, account.passwordHash);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: "Incorrect current password." });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: "New password must be different from the current password." });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    const now = new Date();
    await prisma.$transaction([
      prisma.authAccount.update({
        where: { id: account.id },
        data: { passwordHash: newHash, passwordChangedAt: now, mustChangePassword: false },
      }),
      prisma.marketingPartner.update({
        where: { id: req.partnerId },
        data: { passwordHash: newHash },
      }),
    ]);
    await logAuthEvent({
      accountId: account.id,
      identifier: account.email,
      action: "PASSWORD_CHANGED",
      role: "MARKETING_PARTNER",
      portal: "MARKETING_PARTNER",
      ipAddress: req.ip || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
      status: "SUCCESS",
    });
    return res.json({ success: true, message: "Password updated successfully." });
  } catch (error) {
    return res.status(error.statusCode || (error.code === "INVALID_PASSWORD_ENVELOPE" ? 400 : 500)).json({
      success: false,
      message: error.statusCode >= 500 ? "Password could not be changed." : error.message || "Password could not be changed.",
      code: error.code,
    });
  }
};
