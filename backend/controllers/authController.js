import bcrypt from "bcryptjs";
import { prisma } from "../config/db.js";
import {
  authenticateAccount,
  logAuthEvent,
  resolvePassword,
  resolveTargetPortal,
  revokeTokenFamily,
  rotateRefreshToken,
  getAccountWorkspaceRoles,
  hydrateDeliveryDriverProfile,
  isWorkspaceProfileActive,
  switchAccountWorkspace,
} from "../services/authService.js";
import {
  createOtpChallenge,
  verifyOtpChallenge,
} from "../services/otpService.js";
import { serializeLoginResponse, serializeSessionProfile } from "../dtos/authDto.js";
import { resolveAccountPermissions } from "../services/rbacService.js";
import {
  createPortalTwoFactorChallenge,
  resendPortalTwoFactorCode,
  sendPortalTwoFactorCode,
  verifyPortalTwoFactorCode,
} from "../services/portalTwoFactorService.js";
import {
  completePasswordReset,
  requestPasswordResetOtp,
  resendPasswordResetOtp,
  verifyPasswordResetOtp as verifyPasswordResetOtpService,
} from "../services/passwordResetService.js";
import {
  clearRefreshCookie,
  getRefreshCookie,
  normalizeRefreshPortal,
  setRefreshCookie,
} from "../utils/refreshCookie.js";
import { logger } from "../utils/logger.js";
import { getPasswordEncryptionKey, decryptPasswordEnvelope } from "../utils/passwordEncryption.js";
import { validateStrongPassword } from "../utils/passwordPolicy.js";

const PASSWORD_ENCRYPTED_PORTALS = new Set([
  "ADMIN",
  "MANUFACTURER",
  "DISTRIBUTOR",
  "DRIVER",
  "MARKETING_PARTNER",
]);

export const getPasswordEncryptionPublicKey = (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, ...getPasswordEncryptionKey() });
  } catch (error) {
    logger.error("Password encryption key is unavailable.", {
      correlationId: req.correlationId || null,
      errorCode: error.code || "PASSWORD_ENCRYPTION_NOT_CONFIGURED",
    });
    return res.status(error.statusCode || 503).json({
      success: false,
      message: "Password encryption is temporarily unavailable.",
      code: error.code || "PASSWORD_ENCRYPTION_NOT_CONFIGURED",
    });
  }
};

/**
 * Unified Login Endpoint
 * POST /api/auth/login
 */
export const login = async (req, res) => {
  const ipAddress = req.ip || req.headers["x-forwarded-for"] || "";
  const userAgent = req.headers["user-agent"] || "";

  try {
    const { email, phone, identifier, portal, targetPortal } = req.body;
    const loginIdentifier = identifier || email || phone;

    if (!loginIdentifier) {
      return res.status(400).json({
        success: false,
        message: "Email or mobile number is required.",
      });
    }

    const portalHint = resolveTargetPortal(portal || targetPortal);
    let password;
    try {
      password = resolvePassword(req.body, {
        expectedPurpose: "AUTH_LOGIN",
        requireEnvelope: PASSWORD_ENCRYPTED_PORTALS.has(portalHint),
      });
    } catch (err) {
      return res.status(err.statusCode || 400).json({
        success: false,
        message: err.message || "Encrypted password is required.",
        code: err.code,
      });
    }

    const authResult = await authenticateAccount({
      identifier: loginIdentifier,
      password,
      targetPortal: portalHint,
      ipAddress,
      userAgent,
      correlationId: req.correlationId || null,
    });
    if (authResult.requiresTwoFactor) {
      const challenge = await createPortalTwoFactorChallenge({
        accountId: authResult.account.id,
        portal: authResult.account.role,
        ipAddress,
        userAgent,
        correlationId: req.correlationId || null,
      });
      return res.json({
        success: true,
        message: "Additional verification required.",
        requiresTwoFactor: true,
        ...challenge,
      });
    }
    setRefreshCookie(res, authResult.account.role, authResult.refreshToken, authResult.refreshTokenExpiresAt);

    return res.json(serializeLoginResponse(authResult));
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Authentication failed.",
    });
  }
};

const sendTwoFactorResponse = async (req, res, expectedPortal = null) => {
  try {
    const result = await sendPortalTwoFactorCode({
      challengeId: req.body?.challengeId,
      method: req.body?.method,
    }, {
      expectedPortal,
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
    });
    return res.status(202).json({
      success: true,
      message: "Verification code queued for delivery.",
      method: result.method,
      expiresAt: result.expiresAt,
      resendAvailableAt: result.resendAvailableAt,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message || "Verification request failed.",
      code: error.code || "PORTAL_2FA_SEND_FAILED",
    });
  }
};

export const sendPortalTwoFactor = (req, res) => sendTwoFactorResponse(req, res);
export const sendAdminTwoFactor = (req, res) => sendTwoFactorResponse(req, res, "ADMIN");

export const resendPortalTwoFactor = async (req, res) => {
  try {
    const result = await resendPortalTwoFactorCode({ challengeId: req.body?.challengeId }, {
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
    });
    return res.status(202).json({
      success: true,
      message: "Verification code queued for delivery.",
      method: result.method,
      expiresAt: result.expiresAt,
      resendAvailableAt: result.resendAvailableAt,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.statusCode === 429 ? error.message : "Verification request failed.",
      code: error.code || "PORTAL_2FA_RESEND_FAILED",
    });
  }
};

const verifyTwoFactorResponse = async (req, res, expectedPortal = null) => {
  try {
    const result = await verifyPortalTwoFactorCode({
      challengeId: req.body?.challengeId,
      otp: req.body?.otp,
    }, {
      expectedPortal,
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
    });
    setRefreshCookie(res, result.account.role, result.tokenPair.refreshToken, result.tokenPair.refreshTokenExpiresAt);
    return res.json(serializeLoginResponse({ ...result.tokenPair, account: result.account }));
  } catch (error) {
    return res.status(error.statusCode || 401).json({
      success: false,
      message: error.statusCode === 503 || error.statusCode === 429
        ? error.message
        : "Invalid or expired verification code.",
      code: error.code || "PORTAL_2FA_INVALID",
    });
  }
};

export const verifyPortalTwoFactor = (req, res) => verifyTwoFactorResponse(req, res);
export const verifyAdminTwoFactor = (req, res) => verifyTwoFactorResponse(req, res, "ADMIN");

const passwordResetRequestContext = (req) => ({
  ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
  userAgent: req.headers["user-agent"] || "",
  correlationId: req.correlationId || null,
});

const sendPasswordResetError = (req, res, error, fallbackCode, fallbackMessage) => {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 503;
  if (statusCode >= 500) {
    logger.error("Password recovery operation failed.", {
      correlationId: req.correlationId || null,
      errorCode: error.code || error.name || "PASSWORD_RESET_ERROR",
    });
  }
  return res.status(statusCode).json({
    success: false,
    message: statusCode >= 500
      ? "Password recovery is temporarily unavailable."
      : fallbackMessage(error),
    code: error.code || fallbackCode,
  });
};

export const requestPasswordReset = async (req, res) => {
  try {
    const result = await requestPasswordResetOtp({
      email: req.body?.email,
      phone: req.body?.phone,
      method: req.body?.method,
      portal: req.body?.portal,
      ...passwordResetRequestContext(req),
    });
    return res.status(202).json({ success: true, ...result });
  } catch (error) {
    return sendPasswordResetError(
      req,
      res,
      error,
      "PASSWORD_RESET_REQUEST_FAILED",
      (requestError) => requestError.message || "Password recovery could not be started.",
    );
  }
};

export const resendPasswordReset = async (req, res) => {
  try {
    const result = await resendPasswordResetOtp({
      challengeId: req.body?.challengeId,
      portal: req.body?.portal,
      ...passwordResetRequestContext(req),
    });
    return res.status(202).json({ success: true, ...result });
  } catch (error) {
    return sendPasswordResetError(
      req,
      res,
      error,
      "PASSWORD_RESET_RESEND_FAILED",
      (requestError) => requestError.statusCode === 429
        ? requestError.message
        : "If the request is valid, a new code will be sent.",
    );
  }
};

export const verifyPasswordResetOtp = async (req, res) => {
  try {
    const result = await verifyPasswordResetOtpService({
      challengeId: req.body?.challengeId,
      otp: req.body?.otp,
      portal: req.body?.portal,
      ...passwordResetRequestContext(req),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendPasswordResetError(
      req,
      res,
      error,
      "PASSWORD_RESET_OTP_INVALID",
      () => "Invalid or expired verification code.",
    );
  }
};

export const resetPasswordWithTfaToken = async (req, res) => {
  try {
    const portal = String(req.body?.portal || "").trim().toUpperCase();
    const encryptedPortals = new Set(["CUSTOMER", "ADMIN", "MANUFACTURER", "DISTRIBUTOR", "DRIVER", "MARKETING_PARTNER"]);
    const newPassword = encryptedPortals.has(portal)
      ? decryptPasswordEnvelope(req.body?.newPasswordEnvelope, { expectedPurpose: "PASSWORD_RESET_NEW" })
      : req.body?.newPassword;
    const confirmPassword = encryptedPortals.has(portal)
      ? decryptPasswordEnvelope(req.body?.confirmPasswordEnvelope, { expectedPurpose: "PASSWORD_RESET_CONFIRM" })
      : req.body?.confirmPassword;
    if (encryptedPortals.has(portal)) {
      const policyError = validateStrongPassword(newPassword);
      if (policyError) return res.status(400).json({ success: false, message: policyError });
    }
    const result = await completePasswordReset({
      challengeId: req.body?.challengeId,
      tfaToken: req.body?.tfaToken,
      newPassword,
      confirmPassword,
      portal,
      ...passwordResetRequestContext(req),
    });
    return res.json({
      success: true,
      message: "Password reset successfully. You can now sign in.",
      ...result,
    });
  } catch (error) {
    return sendPasswordResetError(
      req,
      res,
      error,
      "PASSWORD_RESET_FAILED",
      (requestError) => requestError.message || "Password could not be reset.",
    );
  }
};

/**
 * Rotates a refresh token and returns a new access/refresh pair.
 * POST /api/auth/refresh
 */
export const refresh = async (req, res) => {
  const portal = normalizeRefreshPortal(req.body?.portal || req.headers["x-auth-portal"]);
  if (!portal) {
    return res.status(400).json({
      success: false,
      message: "A valid portal is required to refresh the session.",
      code: "REFRESH_PORTAL_REQUIRED",
    });
  }

  const refreshToken = getRefreshCookie(req, portal);
  if (!refreshToken) {
    clearRefreshCookie(res, portal);
    return res.status(400).json({
      success: false,
      message: "Refresh token is required.",
      code: "REFRESH_TOKEN_REQUIRED",
    });
  }

  try {
    const tokenPair = await rotateRefreshToken({
      refreshToken,
      targetPortal: portal,
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
    });
    setRefreshCookie(res, tokenPair.role, tokenPair.refreshToken, tokenPair.refreshTokenExpiresAt);

    return res.json({
      success: true,
      message: "Token refreshed successfully.",
      token: tokenPair.accessToken,
      accessToken: tokenPair.accessToken,
      refreshTokenExpiresAt: tokenPair.refreshTokenExpiresAt,
    });
  } catch (error) {
    clearRefreshCookie(res, portal);
    return res.status(401).json({
      success: false,
      message: error.message || "Invalid refresh token.",
      code: error.code || "INVALID_REFRESH_TOKEN",
    });
  }
};

/**
 * Session Profile Endpoint
 * GET /api/auth/me
 */
export const getMe = async (req, res) => {
  try {
    const { accountId, role } = req.auth;
    const account = await prisma.authAccount.findUnique({
      where: { id: accountId },
      include: {
        customerProfile: true,
        adminProfile: true,
        manufacturerProfile: true,
        distributorProfile: true,
        marketingPartnerProfile: true,
        roleMappings: {
          include: { role: { select: { id: true, code: true, name: true, isActive: true } } },
        },
      },
    });

    if (!account) {
      return res.status(404).json({ success: false, message: "Account not found." });
    }
    account.deliveryDriverProfile = (await hydrateDeliveryDriverProfile(account))?.deliveryDriverProfile || null;

    const availableWorkspaces = getAccountWorkspaceRoles(account)
      .filter((workspaceRole) => isWorkspaceProfileActive(account, workspaceRole))
      .map((code) => ({
        code,
        name: {
          MANUFACTURER: "Manufacturer",
          DISTRIBUTOR: "Distributor",
          ADMIN: "Administrator",
          CUSTOMER: "Customer",
          MARKETING_PARTNER: "Marketing partner",
          DRIVER: "Driver",
        }[code] || code,
      }));
    const sessionProfile = serializeSessionProfile({ ...account, availableWorkspaces }, role);
    const permissions = await resolveAccountPermissions(accountId, { principalRole: role });
    return res.json({
      ...sessionProfile,
      account: {
        ...sessionProfile.account,
        permissions: [...permissions].sort(),
        roles: availableWorkspaces,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const switchWorkspace = async (req, res) => {
  try {
    const targetRole = resolveTargetPortal(req.body?.role || req.body?.workspace);
    if (!targetRole) {
      return res.status(400).json({
        success: false,
        message: "A valid manufacturer or distributor workspace is required.",
        code: "WORKSPACE_INVALID",
      });
    }
    const result = await switchAccountWorkspace({
      accountId: req.auth.accountId,
      currentTokenFamilyId: req.auth.tokenFamilyId,
      targetRole,
      mfaVerified: req.auth.mfaVerified,
      authMethods: req.auth.authMethods,
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
    });
    if (targetRole !== req.auth.role) clearRefreshCookie(res, req.auth.role);
    setRefreshCookie(res, targetRole, result.refreshToken, result.refreshTokenExpiresAt);
    return res.json(serializeLoginResponse({
      accessToken: result.accessToken,
      refreshTokenExpiresAt: result.refreshTokenExpiresAt,
      account: result.account,
    }));
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Workspace could not be changed.",
      code: error.code || "WORKSPACE_SWITCH_FAILED",
    });
  }
};

/**
 * Logout Endpoint
 * POST /api/auth/logout
 */
export const logout = async (req, res) => {
  try {
    if (!req.auth?.accountId || !req.auth?.tokenFamilyId) {
      return res.status(401).json({
        success: false,
        message: "Authenticated session is required.",
        code: "INVALID_SESSION",
      });
    }

    await revokeTokenFamily({
      accountId: req.auth.accountId,
      tokenFamilyId: req.auth.tokenFamilyId,
      reason: "LOGOUT",
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
    });

    await logAuthEvent({
      accountId: req.auth.accountId,
      identifier: req.auth.email || req.auth.phone || "",
      action: "LOGOUT",
      role: req.auth.role,
      ipAddress: req.ip || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
      status: "SUCCESS",
    });
    clearRefreshCookie(res, req.auth.role);

    return res.json({ success: true, message: "Logged out successfully." });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Logout could not be completed.",
      code: "LOGOUT_FAILED",
    });
  }
};

/**
 * Change Password Endpoint
 * POST /api/auth/change-password
 */
export const changePassword = async (req, res) => {
  try {
    const { accountId } = req.auth;
    const currentPassword = decryptPasswordEnvelope(req.body?.currentPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_CURRENT",
    });
    const newPassword = decryptPasswordEnvelope(req.body?.newPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_NEW",
    });

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Current password and new password are required.",
      });
    }

    const policyError = validateStrongPassword(newPassword);
    if (policyError) {
      return res.status(400).json({
        success: false,
        message: policyError,
      });
    }

    const account = await prisma.authAccount.findUnique({
      where: { id: accountId },
      include: {
        customerProfile: { select: { id: true } },
        adminProfile: { select: { id: true } },
        manufacturerProfile: { select: { id: true } },
        marketingPartnerProfile: { select: { id: true } },
      },
    });
    if (!account) {
      return res.status(404).json({ success: false, message: "Account not found." });
    }

    const isMatch = await bcrypt.compare(currentPassword, account.passwordHash);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: "Incorrect current password." });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: "New password must be different from the current password." });
    }

    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(newPassword, salt);

    await prisma.$transaction(async (tx) => {
      await tx.authAccount.update({
        where: { id: accountId },
        data: {
          passwordHash: newHash,
          passwordChangedAt: new Date(),
          mustChangePassword: false,
        },
      });
      if (account.customerProfile) {
        await tx.user.update({ where: { id: account.customerProfile.id }, data: { password: newHash } });
      }
      if (account.adminProfile) {
        await tx.admin.update({ where: { id: account.adminProfile.id }, data: { password: newHash } });
      }
      if (account.manufacturerProfile) {
        await tx.manufacturer.update({ where: { id: account.manufacturerProfile.id }, data: { password: newHash } });
      }
      if (account.marketingPartnerProfile) {
        await tx.marketingPartner.update({
          where: { id: account.marketingPartnerProfile.id },
          data: { passwordHash: newHash },
        });
      }
    });

    await logAuthEvent({
      accountId,
      identifier: account.email,
      action: "PASSWORD_CHANGED",
      role: account.role,
      ipAddress: req.ip || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
      status: "SUCCESS",
    });

    return res.json({ success: true, message: "Password changed successfully." });
  } catch (error) {
    const statusCode = error.statusCode || (error.code === "INVALID_PASSWORD_ENVELOPE" ? 400 : 500);
    return res.status(statusCode).json({
      success: false,
      message: statusCode >= 500 ? "Password could not be changed." : error.message,
      code: error.code,
    });
  }
};

/**
 * Request OTP Challenge
 * POST /api/auth/otp/request
 */
export const requestOtp = async (req, res) => {
  try {
    const { destination, channel = "SMS", purpose = "LOGIN" } = req.body;
    if (!destination) {
      return res.status(400).json({ success: false, message: "Destination (email or phone) is required." });
    }

    const result = await createOtpChallenge({
      destination,
      channel,
      purpose,
    });

    return res.json({
      success: true,
      message: `OTP challenge created and dispatched via ${channel}.`,
      challenge: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

/**
 * Verify OTP Challenge
 * POST /api/auth/otp/verify
 */
export const verifyOtp = async (req, res) => {
  try {
    const { destination, code, purpose = "LOGIN" } = req.body;
    if (!destination || !code) {
      return res.status(400).json({ success: false, message: "Destination and OTP code are required." });
    }

    const result = await verifyOtpChallenge({
      destination,
      purpose,
      code,
    });

    return res.json({
      success: true,
      message: "OTP verified successfully.",
      data: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
};
