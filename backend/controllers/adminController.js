import { prisma } from "../config/db.js";
import bcrypt from "bcryptjs";
import { decryptPasswordEnvelope } from "../utils/passwordEncryption.js";
import { validateStrongPassword } from "../utils/passwordPolicy.js";
import { logAuthEvent } from "../services/authService.js";

/**
 * POST /api/user/admin/change-password
 * Protected by authAdmin middleware.
 * Body: authenticated AES-GCM password envelopes
 */
const adminChangePassword = async (req, res) => {
  try {
    const { accountId, profileId } = req.auth;
    const currentPassword = decryptPasswordEnvelope(req.body?.currentPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_CURRENT",
    });
    const newPassword = decryptPasswordEnvelope(req.body?.newPasswordEnvelope, {
      expectedPurpose: "PASSWORD_CHANGE_NEW",
    });
    const policyError = validateStrongPassword(newPassword);
    if (policyError) return res.status(400).json({ success: false, message: policyError });

    const [account, admin] = await Promise.all([
      prisma.authAccount.findUnique({ where: { id: accountId } }),
      prisma.admin.findUnique({ where: { id: profileId } }),
    ]);
    if (!account || !admin || admin.accountId !== account.id) {
      return res.json({ success: false, message: "Admin not found" });
    }

    const isMatch = await bcrypt.compare(currentPassword, account.passwordHash);
    if (!isMatch) {
      await logAuthEvent({
        accountId: account.id,
        identifier: account.email,
        action: "ADMIN_PASSWORD_CHANGE_FAILED",
        role: "ADMIN",
        portal: "ADMIN",
        ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
        userAgent: req.headers["user-agent"] || "",
        correlationId: req.correlationId || null,
        status: "FAILED",
        failureReason: "INVALID_CURRENT_PASSWORD",
      });
      return res.status(400).json({
        success: false,
        message: "Current password is incorrect",
      });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from the current password.",
      });
    }

    // Hash and save new password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    const now = new Date();
    await prisma.$transaction([
      prisma.authAccount.update({
        where: { id: account.id },
        data: {
          passwordHash: hashedPassword,
          passwordChangedAt: now,
          mustChangePassword: false,
        },
      }),
      prisma.admin.update({
        where: { id: admin.id },
        data: { password: hashedPassword },
      }),
    ]);

    await logAuthEvent({
      accountId: account.id,
      identifier: account.email,
      action: "ADMIN_PASSWORD_CHANGED",
      role: "ADMIN",
      portal: "ADMIN",
      ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
      userAgent: req.headers["user-agent"] || "",
      correlationId: req.correlationId || null,
      status: "SUCCESS",
    });
    res.json({ success: true, message: "Password changed successfully" });
  } catch (error) {
    const statusCode = error.statusCode || (error.code === "INVALID_PASSWORD_ENVELOPE" ? 400 : 500);
    res.status(statusCode).json({
      success: false,
      message: statusCode >= 500 ? "Password could not be changed." : error.message,
      code: error.code,
    });
  }
};

export { adminChangePassword };
