import express from "express";
import {
  login,
  getPasswordEncryptionPublicKey,
  refresh,
  getMe,
  switchWorkspace,
  logout,
  changePassword,
  requestOtp,
  verifyOtp,
  sendPortalTwoFactor,
  resendPortalTwoFactor,
  verifyPortalTwoFactor,
  sendAdminTwoFactor,
  verifyAdminTwoFactor,
  requestPasswordReset,
  resendPasswordReset,
  verifyPasswordResetOtp,
  resetPasswordWithTfaToken,
} from "../controllers/authController.js";
import {
  requireProfileImageWorkspace,
  updateAccountProfileImage,
} from "../controllers/accountProfileController.js";
import { authenticate } from "../middleware/unifiedAuth.js";
import { secureProfileImageUpload } from "../middleware/secureUpload.js";
import {
  loginRateLimit,
  publicRegistrationRateLimit,
  resetLoginRateLimitOnSuccess,
  passwordResetRequestRateLimit,
  passwordResetVerifyRateLimit,
  passwordResetCompleteRateLimit,
} from "../middleware/authRateLimit.js";
import { googleCustomerAuth } from "../controllers/googleAuthController.js";
import { requireTrustedOrigin } from "../middleware/requireTrustedOrigin.js";

const authRouter = express.Router();
const limitGoogleCustomerRegistration = (req, res, next) => (
  req.body?.phone ? publicRegistrationRateLimit(req, res, next) : next()
);

// Public Authentication Endpoints
authRouter.get("/password-encryption-key", getPasswordEncryptionPublicKey);
authRouter.post("/login", loginRateLimit, resetLoginRateLimitOnSuccess, login);
authRouter.post("/google/customer", loginRateLimit, limitGoogleCustomerRegistration, googleCustomerAuth);
authRouter.post("/refresh", requireTrustedOrigin, refresh);
authRouter.post("/workspace", authenticate, switchWorkspace);
authRouter.post("/2fa/send", sendPortalTwoFactor);
authRouter.post("/2fa/resend", resendPortalTwoFactor);
authRouter.post("/2fa/verify", resetLoginRateLimitOnSuccess, verifyPortalTwoFactor);
authRouter.post("/admin/2fa/send", sendAdminTwoFactor);
authRouter.post("/admin/2fa/verify", resetLoginRateLimitOnSuccess, verifyAdminTwoFactor);
authRouter.post("/password-reset/request", passwordResetRequestRateLimit, requestPasswordReset);
authRouter.post("/password-reset/resend", passwordResetRequestRateLimit, resendPasswordReset);
authRouter.post("/password-reset/verify", passwordResetVerifyRateLimit, verifyPasswordResetOtp);
authRouter.post("/password-reset/complete", passwordResetCompleteRateLimit, resetPasswordWithTfaToken);
authRouter.post("/logout", authenticate, logout);

// OTP Endpoints
authRouter.post("/otp/request", requestOtp);
authRouter.post("/otp/verify", verifyOtp);

// Authenticated Account Endpoints
authRouter.get("/me", authenticate, getMe);
authRouter.post(
  "/profile-image",
  authenticate,
  requireProfileImageWorkspace,
  ...secureProfileImageUpload,
  updateAccountProfileImage,
);
authRouter.post("/change-password", authenticate, changePassword);

export default authRouter;
