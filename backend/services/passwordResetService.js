import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import validator from "validator";
import { prisma } from "../config/db.js";
import { loadNotificationConfig } from "../notifications/config.js";
import { createNotificationInTransaction } from "../notifications/notificationService.js";
import { encryptNotificationText } from "../utils/secureNotificationPayload.js";
import { isValidMobileNumber, normalizePhoneNumber } from "../utils/socialCustomerProfile.js";
import { TOO_MANY_REQUESTS_MESSAGE } from "../utils/rateLimitMessage.js";
import {
  accountHasWorkspaceRole,
  hydrateDeliveryDriverProfile,
  isWorkspaceProfileActive,
  logAuthEvent,
} from "./authService.js";
import { loadOtpConfig } from "./otpService.js";

const PASSWORD_RESET_PORTALS = new Set(["CUSTOMER", "MANUFACTURER", "DISTRIBUTOR", "DRIVER", "ADMIN", "MARKETING_PARTNER"]);
const PASSWORD_RESET_OTP_LENGTH = 8;
const PASSWORD_RESET_OTP_LIMIT = 10 ** PASSWORD_RESET_OTP_LENGTH;
const PASSWORD_RESET_MAX_RESENDS = 3;
const PASSWORD_RESET_RESEND_COOLDOWN_SECONDS = 60;

const isPasswordResetEnabled = (env) => {
  const value = env.PASSWORD_RESET_ENABLED;
  if (value == null || String(value).trim() === "") return true;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw fail("PASSWORD_RESET_ENABLED must be set to true or false.", 500, "PASSWORD_RESET_CONFIG_INVALID");
};

const ensurePasswordResetAvailable = (env) => {
  if (!isPasswordResetEnabled(env)) {
    throw fail("Password recovery is disabled by configuration.", 503, "PASSWORD_RESET_DISABLED");
  }
  const nodeEnv = String(env.NODE_ENV || "").toLowerCase();
  if (!["development", "test", "staging", "production"].includes(nodeEnv)) {
    throw fail(
      "Password recovery is temporarily unavailable.",
      503,
      "PASSWORD_RESET_DISABLED",
    );
  }
};

const fail = (message, statusCode = 400, code = "PASSWORD_RESET_FAILED") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const readBoundedInteger = (env, name, fallback, minimum, maximum) => {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw fail(`${name} must be an integer between ${minimum} and ${maximum}.`, 500, "PASSWORD_RESET_CONFIG_INVALID");
  }
  return value;
};

const loadPasswordResetConfig = (env) => {
  const { expiryMinutes } = loadOtpConfig(env);
  return {
    expiryMinutes,
    maxAttempts: readBoundedInteger(env, "PASSWORD_RESET_MAX_ATTEMPTS", 5, 1, 10),
    tfaTokenLifetimeMinutes: readBoundedInteger(
      env,
      "PASSWORD_RESET_TFA_TOKEN_LIFETIME_MINUTES",
      5,
      1,
      30,
    ),
    maxResends: readBoundedInteger(env, "PASSWORD_RESET_MAX_RESENDS", PASSWORD_RESET_MAX_RESENDS, 1, 5),
    resendCooldownSeconds: readBoundedInteger(
      env,
      "PASSWORD_RESET_RESEND_COOLDOWN_SECONDS",
      PASSWORD_RESET_RESEND_COOLDOWN_SECONDS,
      30,
      900,
    ),
  };
};

const ensureProductionRecoveryConfiguration = (env, notificationConfig = null) => {
  const required = [
    "OTP_SERVER_SECRET",
    "OTP_EXPIRY_MINUTES",
    "PASSWORD_RESET_MAX_ATTEMPTS",
    "PASSWORD_RESET_MAX_RESENDS",
    "PASSWORD_RESET_RESEND_COOLDOWN_SECONDS",
    "PASSWORD_RESET_TFA_TOKEN_LIFETIME_MINUTES",
    "AUTH_RATE_LIMIT_WINDOW_MS",
    "AUTH_PASSWORD_RESET_REQUEST_IP_BUCKET_SIZE",
    "AUTH_PASSWORD_RESET_VERIFY_IP_BUCKET_SIZE",
    "AUTH_PASSWORD_RESET_COMPLETE_IP_BUCKET_SIZE",
  ];
  if (
    required.some((name) => !String(env[name] || "").trim()) ||
    (notificationConfig && (!notificationConfig.enabled || !notificationConfig.sms?.enabled && !notificationConfig.email?.enabled))
  ) {
    throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_NOT_CONFIGURED");
  }
};

const normalizePortal = (value) => String(value || "").trim().toUpperCase();
const maskPhone = (phone) => `${phone.slice(0, 2)}${"*".repeat(Math.max(4, phone.length - 4))}${phone.slice(-2)}`;
const maskEmail = (email) => {
  const [local, domain] = String(email || "").split("@");
  return local && domain ? `${local.slice(0, 1)}${"*".repeat(Math.max(3, Math.min(local.length - 1, 8)))}@${domain}` : "";
};
const getUtcMonthlyKey = (date) => date.toISOString().slice(0, 7);
const getPasswordResetOtpLength = () => PASSWORD_RESET_OTP_LENGTH;
export const generatePasswordResetOtp = (env = process.env) => {
  return crypto
    .randomInt(0, PASSWORD_RESET_OTP_LIMIT)
    .toString()
    .padStart(PASSWORD_RESET_OTP_LENGTH, "0");
};
const hashOtp = (challengeId, otp, secret) => crypto
  .createHmac("sha256", secret)
  .update(`password-reset-otp:v1:${challengeId}:${otp}`)
  .digest("hex");
const hashTfaToken = (challengeId, token, secret) => crypto
  .createHmac("sha256", secret)
  .update(`password-reset-tfa:v1:${challengeId}:${token}`)
  .digest("hex");
const constantTimeEqual = (left, right) => {
  const expected = Buffer.from(String(left || ""), "hex");
  const actual = Buffer.from(String(right || ""), "hex");
  return expected.length === actual.length && expected.length > 0 && crypto.timingSafeEqual(expected, actual);
};

const activeAccountForPortal = (account, portal) =>
  account?.status === "ACTIVE" &&
  String(account.role || "").toUpperCase() === portal &&
  accountHasWorkspaceRole(account, portal) &&
  isWorkspaceProfileActive(account, portal);

const makeOtp = (otpGenerator, env) => {
  const otp = otpGenerator(env);
  if (typeof otp !== "string" || !new RegExp(`^\\d{${getPasswordResetOtpLength(env)}}$`).test(otp)) {
    throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_CONFIG_INVALID");
  }
  return otp;
};

const genericResendResult = (challengeId) => ({
  challengeId: String(challengeId || ""),
  message: "If the request is valid and outside its cooldown, a new code will be sent.",
});

export const requestPasswordResetOtp = async ({
  email: rawEmail,
  phone: rawPhone,
  method: rawMethod,
  portal: rawPortal,
  ipAddress = "",
  userAgent = "",
  client = prisma,
  notificationConfig: suppliedNotificationConfig,
  otpGenerator = generatePasswordResetOtp,
  env = process.env,
  now = new Date(),
} = {}) => {
  const email = String(rawEmail || "").trim().toLowerCase();
  const phone = normalizePhoneNumber(rawPhone);
  const method = String(rawMethod || "SMS").trim().toUpperCase();
  const portal = normalizePortal(rawPortal);
  if (!validator.isEmail(email) || email.length > 255) {
    throw fail("Enter a valid account email address.", 400, "PASSWORD_RESET_EMAIL_INVALID");
  }
  if (!["SMS", "EMAIL"].includes(method)) throw fail("Delivery method must be SMS or EMAIL.", 400, "PASSWORD_RESET_METHOD_INVALID");
  if (method === "SMS" && !isValidMobileNumber(phone)) throw fail("Enter a valid Nepal mobile number.", 400, "PASSWORD_RESET_PHONE_INVALID");
  if (!PASSWORD_RESET_PORTALS.has(portal)) throw fail("Password recovery is not available for this portal.", 400, "PASSWORD_RESET_PORTAL_INVALID");
  ensurePasswordResetAvailable(env);

  const secret = String(env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) throw fail("SMS verification is not configured.", 503, "PASSWORD_RESET_NOT_CONFIGURED");
  const { expiryMinutes, maxAttempts } = loadPasswordResetConfig(env);
  const otpLength = getPasswordResetOtpLength(env);
  const notificationConfig = suppliedNotificationConfig || loadNotificationConfig(env);
  if (!notificationConfig.enabled || !notificationConfig[method.toLowerCase()]?.enabled) {
    throw fail(`${method} verification is temporarily unavailable.`, 503, `PASSWORD_RESET_${method}_UNAVAILABLE`);
  }
  if (!["development", "test"].includes(String(env.NODE_ENV || "").toLowerCase())) {
    ensureProductionRecoveryConfiguration(env, notificationConfig);
  }
  const monthlyKey = getUtcMonthlyKey(now);
  const requestIp = String(ipAddress || "").slice(0, 64) || null;
  const userAgentHash = userAgent
    ? crypto.createHash("sha256").update(String(userAgent)).digest("hex")
    : null;

  const requestResult = await client.$transaction(async (tx) => {
    const account = await tx.authAccount.findUnique({
      where: method === "SMS" ? { phone } : { email },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        passwordResetLastRequestedAt: true,
        passwordResetMonthlyKey: true,
        passwordResetMonthlyCount: true,
        customerProfile: { select: { id: true, isDisabled: true } },
        adminProfile: { select: { id: true } },
        marketingPartnerProfile: { select: { id: true } },
        manufacturerProfile: { select: { id: true } },
        distributorProfile: { select: { id: true, status: true, isActive: true } },
        roleMappings: {
          select: { isActive: true, role: { select: { code: true, isActive: true } } },
        },
      },
    });
    const accountWithDriver = await hydrateDeliveryDriverProfile(account, tx);

    if (
      !activeAccountForPortal(accountWithDriver, portal) ||
      (method === "SMS" && (!isValidMobileNumber(account.phone) || normalizePhoneNumber(account.phone) !== phone)) ||
      (method === "EMAIL" && phone && normalizePhoneNumber(account.phone) !== phone) ||
      String(account.email || "").trim().toLowerCase() !== email
    ) {
      throw fail(
        "No active account was found for this email and contact number in the selected portal. Check both details and try again.",
        404,
        "PASSWORD_RESET_ACCOUNT_NOT_FOUND",
      );
    }

    if (
      account.passwordResetLastRequestedAt &&
      now.getTime() - account.passwordResetLastRequestedAt.getTime() < 7 * 24 * 60 * 60 * 1000
    ) {
      throw fail(
        TOO_MANY_REQUESTS_MESSAGE,
        429,
        "PASSWORD_RESET_COOLDOWN",
      );
    }
    const monthlyCount = account.passwordResetMonthlyKey === monthlyKey
      ? Number(account.passwordResetMonthlyCount || 0)
      : 0;
    if (monthlyCount >= 3) {
      throw fail(
        TOO_MANY_REQUESTS_MESSAGE,
        429,
        "PASSWORD_RESET_MONTHLY_LIMIT",
      );
    }

    const updatedQuota = await tx.authAccount.updateMany({
      where: {
        id: account.id,
        passwordResetLastRequestedAt: account.passwordResetLastRequestedAt,
        passwordResetMonthlyKey: account.passwordResetMonthlyKey,
        passwordResetMonthlyCount: account.passwordResetMonthlyCount,
      },
      data: {
        passwordResetLastRequestedAt: now,
        passwordResetMonthlyKey: monthlyKey,
        passwordResetMonthlyCount: monthlyCount + 1,
      },
    });
    if (updatedQuota.count !== 1) {
      throw fail(
        "Another password reset request is being processed. Please try again shortly.",
        409,
        "PASSWORD_RESET_REQUEST_CONFLICT",
      );
    }

    const challengeId = crypto.randomUUID();
    const otp = makeOtp(otpGenerator, env);
    const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);
    await tx.adminTwoFactorChallenge.updateMany({
      where: {
        accountId: account.id,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        status: "PENDING",
      },
      data: { status: "CANCELLED", otpHash: null },
    });
    const challenge = await tx.adminTwoFactorChallenge.create({
      data: {
        id: challengeId,
        accountId: account.id,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        method,
        otpHash: hashOtp(challengeId, otp, secret),
        status: "PENDING",
        attemptCount: 0,
        maxAttempts,
        expiresAt,
        lastSentAt: now,
        requestIp,
        userAgentHash,
      },
    });

    const notification = await createNotificationInTransaction({
      channel: method,
      recipientAddress: method === "SMS" ? account.phone : account.email,
      recipientName: "Account holder",
      notificationType: "PASSWORD_RESET",
      template: "password-reset-code",
      idempotencyKey: `password-reset:${challengeId}`,
      payload: {
        ...(method === "EMAIL" ? { subject: "Password reset verification code" } : {}),
        secureContent: encryptNotificationText(
          `Your Pokhara Threads password reset code is ${otp}. It expires in ${expiryMinutes} minutes. Do not share this code.`,
          secret,
        ),
      },
    }, { tx, config: notificationConfig });

    await tx.adminTwoFactorChallenge.update({
      where: { id: challenge.id },
      data: { notificationId: notification.id },
    });

    return {
      challengeId: challenge.id,
      ...(method === "SMS" ? { maskedPhone: maskPhone(account.phone) } : { maskedEmail: maskEmail(account.email), method }),
      otpLength,
      message: "Verification code queued for delivery to the registered contact.",
      expiresAt: expiresAt.toISOString(),
    };
  });

  return requestResult;
};

export const resendPasswordResetOtp = async ({
  challengeId,
  portal: rawPortal,
  ipAddress = "",
  userAgent = "",
  client = prisma,
  notificationConfig: suppliedNotificationConfig,
  otpGenerator = generatePasswordResetOtp,
  env = process.env,
  now = new Date(),
} = {}) => {
  const portal = normalizePortal(rawPortal);
  if (!PASSWORD_RESET_PORTALS.has(portal)) throw fail("Password recovery is not available for this portal.", 400, "PASSWORD_RESET_PORTAL_INVALID");
  ensurePasswordResetAvailable(env);

  const secret = String(env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_NOT_CONFIGURED");
  const { expiryMinutes, maxAttempts, maxResends, resendCooldownSeconds } = loadPasswordResetConfig(env);
  const notificationConfig = suppliedNotificationConfig || loadNotificationConfig(env);
  if (!notificationConfig.enabled) {
    throw fail("Verification delivery is temporarily unavailable.", 503, "PASSWORD_RESET_DELIVERY_UNAVAILABLE");
  }
  if (!["development", "test"].includes(String(env.NODE_ENV || "").toLowerCase())) {
    ensureProductionRecoveryConfiguration(env, notificationConfig);
  }

  const normalizedChallengeId = String(challengeId || "");
  if (!/^[0-9a-f-]{36}$/i.test(normalizedChallengeId)) return genericResendResult(normalizedChallengeId);

  let resendFailure = null;
  await client.$transaction(async (tx) => {
    const challenge = await tx.adminTwoFactorChallenge.findUnique({
      where: { id: normalizedChallengeId },
      include: {
        account: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            status: true,
            customerProfile: { select: { id: true, isDisabled: true } },
            adminProfile: { select: { id: true } },
            marketingPartnerProfile: { select: { id: true } },
            manufacturerProfile: { select: { id: true } },
            distributorProfile: { select: { id: true, status: true, isActive: true } },
            roleMappings: {
              select: { isActive: true, role: { select: { code: true, isActive: true } } },
            },
          },
        },
      },
    });
    const challengeAccount = await hydrateDeliveryDriverProfile(challenge?.account, tx);
    if (
      !challenge ||
      challenge.purpose !== "PASSWORD_RESET" ||
      challenge.targetPortal !== portal ||
      !["SMS", "EMAIL"].includes(challenge.method) ||
      challenge.status !== "PENDING" ||
      !challenge.otpHash ||
      !activeAccountForPortal(challengeAccount, portal)
    ) return;

    if (challenge.expiresAt <= now) {
      await tx.adminTwoFactorChallenge.updateMany({
        where: {
          id: challenge.id,
          status: "PENDING",
          purpose: "PASSWORD_RESET",
          expiresAt: { lte: now },
        },
        data: { status: "EXPIRED", otpHash: null },
      });
      return;
    }
    if (challenge.attemptCount >= challenge.maxAttempts) {
      await tx.adminTwoFactorChallenge.updateMany({
        where: { id: challenge.id, status: "PENDING", attemptCount: challenge.attemptCount },
        data: { status: "LOCKED", otpHash: null },
      });
      resendFailure = fail(TOO_MANY_REQUESTS_MESSAGE, 429, "PASSWORD_RESET_OTP_ATTEMPTS_EXCEEDED");
      return;
    }
    if (challenge.resendCount >= maxResends) {
      throw fail(TOO_MANY_REQUESTS_MESSAGE, 429, "PASSWORD_RESET_RESEND_LIMITED");
    }
    if (challenge.lastSentAt && now.getTime() - challenge.lastSentAt.getTime() < resendCooldownSeconds * 1000) {
      throw fail(TOO_MANY_REQUESTS_MESSAGE, 429, "PASSWORD_RESET_RESEND_COOLDOWN");
    }
    const method = challenge.method;
    if (!notificationConfig[method.toLowerCase()]?.enabled) {
      throw fail(`${method} verification is temporarily unavailable.`, 503, `PASSWORD_RESET_${method}_UNAVAILABLE`);
    }

    const otp = makeOtp(otpGenerator, env);
    const otpHash = hashOtp(challenge.id, otp, secret);
    const nextResendCount = challenge.resendCount + 1;
    const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);
    const claimed = await tx.adminTwoFactorChallenge.updateMany({
      where: {
        id: challenge.id,
        accountId: challenge.accountId,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        method,
        status: "PENDING",
        attemptCount: challenge.attemptCount,
        resendCount: challenge.resendCount,
        otpHash: challenge.otpHash,
        notificationId: challenge.notificationId,
        expiresAt: { gt: now },
      },
      data: {
        otpHash,
        expiresAt,
        lastSentAt: now,
        resendCount: { increment: 1 },
        notificationId: null,
      },
    });
    if (claimed.count !== 1) return;

    if (challenge.notificationId) {
      const cancelled = await tx.notification.updateMany({
        where: {
          id: challenge.notificationId,
          status: { in: ["PENDING", "QUEUED", "PROCESSING"] },
        },
        data: {
          status: "CANCELLED",
          failureCode: "PASSWORD_RESET_OTP_RESENT",
          failureReason: "A newer password reset code replaced this notification.",
          claimToken: null,
          claimExpiresAt: null,
        },
      });
      if (cancelled.count === 1) {
        await tx.notificationEvent.create({
          data: {
            notificationId: challenge.notificationId,
            eventType: "CANCELLED",
            eventTimestamp: now,
          },
        });
      }
    }

    const notification = await createNotificationInTransaction({
      channel: method,
      recipientAddress: method === "SMS" ? challenge.account.phone : challenge.account.email,
      recipientName: "Account holder",
      notificationType: "PASSWORD_RESET",
      template: "password-reset-code",
      idempotencyKey: `password-reset:${challenge.id}:resend:${nextResendCount}`,
      payload: {
        ...(method === "EMAIL" ? { subject: "Password reset verification code" } : {}),
        secureContent: encryptNotificationText(
          `Your Pokhara Threads password reset code is ${otp}. It expires in ${expiryMinutes} minutes. Do not share this code.`,
          secret,
        ),
      },
    }, { tx, config: notificationConfig });

    const linkedNotification = await tx.adminTwoFactorChallenge.updateMany({
      where: {
        id: challenge.id,
        status: "PENDING",
        resendCount: nextResendCount,
        otpHash,
        notificationId: null,
      },
      data: { notificationId: notification.id },
    });
    if (linkedNotification.count !== 1) {
      throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_RESEND_FAILED");
    }

    await logAuthEvent({
      accountId: challenge.accountId,
      identifier: challenge.account.email,
      action: "PASSWORD_RESET_OTP_RESENT",
      role: portal,
      portal,
      ipAddress,
      userAgent,
      status: "SUCCESS",
      metadata: { method },
    }, { client: tx });
  });

  if (resendFailure) throw resendFailure;
  return genericResendResult(normalizedChallengeId);
};

export const verifyPasswordResetOtp = async ({
  challengeId,
  otp,
  portal: rawPortal,
  ipAddress = "",
  userAgent = "",
  client = prisma,
  env = process.env,
  now = new Date(),
} = {}) => {
  const portal = normalizePortal(rawPortal);
  if (!PASSWORD_RESET_PORTALS.has(portal)) throw fail("Invalid or expired verification code.", 401, "PASSWORD_RESET_OTP_INVALID");
  ensurePasswordResetAvailable(env);
  const secret = String(env.OTP_SERVER_SECRET || "");
  if (
    secret.length < 32
  ) {
    throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_NOT_CONFIGURED");
  }
  if (!["development", "test"].includes(String(env.NODE_ENV || "").toLowerCase())) {
    ensureProductionRecoveryConfiguration(env);
  }
  if (
    !/^[0-9a-f-]{36}$/i.test(String(challengeId || "")) ||
    !new RegExp(`^\\d{${getPasswordResetOtpLength(env)}}$`).test(String(otp || ""))
  ) {
    throw fail("Invalid or expired verification code.", 401, "PASSWORD_RESET_OTP_INVALID");
  }

  const { tfaTokenLifetimeMinutes } = loadPasswordResetConfig(env);
  const tfaTokenExpiresAt = new Date(now.getTime() + tfaTokenLifetimeMinutes * 60 * 1000);
  const tfaToken = crypto.randomBytes(32).toString("base64url");
  const verification = await client.$transaction(async (tx) => {
    const challenge = await tx.adminTwoFactorChallenge.findUnique({
      where: { id: challengeId },
      include: {
        account: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            status: true,
            customerProfile: { select: { id: true, isDisabled: true } },
            adminProfile: { select: { id: true } },
            marketingPartnerProfile: { select: { id: true } },
            manufacturerProfile: { select: { id: true } },
            distributorProfile: { select: { id: true, status: true, isActive: true } },
            roleMappings: {
              select: { isActive: true, role: { select: { code: true, isActive: true } } },
            },
          },
        },
      },
      });
    if (!challenge || challenge.purpose !== "PASSWORD_RESET" || challenge.targetPortal !== portal ||
      challenge.method !== "SMS" || challenge.status !== "PENDING" || !challenge.otpHash) return null;

    const challengeAccount = await hydrateDeliveryDriverProfile(challenge.account, tx);
    if (!activeAccountForPortal(challengeAccount, portal)) return null;
    if (challenge.expiresAt <= now) {
      await tx.adminTwoFactorChallenge.updateMany({
        where: {
          id: challenge.id,
          targetPortal: portal,
          purpose: "PASSWORD_RESET",
          status: "PENDING",
          expiresAt: { lte: now },
        },
        data: { status: "EXPIRED", otpHash: null },
      });
      return null;
    }

    const maxAttempts = Number(challenge.maxAttempts || 5);
    if (challenge.attemptCount >= maxAttempts) {
      await tx.adminTwoFactorChallenge.updateMany({
        where: {
          id: challenge.id,
          status: "PENDING",
          attemptCount: challenge.attemptCount,
          otpHash: challenge.otpHash,
        },
        data: { status: "LOCKED", otpHash: null },
      });
      return null;
    }

    const nextAttemptCount = challenge.attemptCount + 1;
    const attemptClaim = await tx.adminTwoFactorChallenge.updateMany({
      where: {
        id: challenge.id,
        accountId: challenge.accountId,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        method: "SMS",
        status: "PENDING",
        attemptCount: challenge.attemptCount,
        otpHash: challenge.otpHash,
        expiresAt: { gt: now },
      },
      data: { attemptCount: { increment: 1 } },
    });
    if (attemptClaim.count !== 1) return null;

    if (!constantTimeEqual(hashOtp(challenge.id, String(otp), secret), challenge.otpHash)) {
      if (nextAttemptCount >= maxAttempts) {
        await tx.adminTwoFactorChallenge.updateMany({
          where: {
            id: challenge.id,
            status: "PENDING",
            attemptCount: nextAttemptCount,
            otpHash: challenge.otpHash,
          },
          data: { status: "LOCKED", otpHash: null },
        });
      }
      await logAuthEvent({
        accountId: challenge.accountId,
        identifier: challenge.account.email,
        action: "PASSWORD_RESET_OTP_FAILED",
        role: portal,
        portal,
        ipAddress,
        userAgent,
        status: "FAILED",
        failureReason: "INVALID_OTP",
      }, { client: tx });
      return null;
    }

    const consumedOtp = await tx.adminTwoFactorChallenge.updateMany({
      where: {
        id: challenge.id,
        accountId: challenge.accountId,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        method: "SMS",
        status: "PENDING",
        otpHash: challenge.otpHash,
        attemptCount: nextAttemptCount,
        expiresAt: { gt: now },
      },
      data: {
        status: "VERIFIED",
        otpHash: hashTfaToken(challenge.id, tfaToken, secret),
        verifiedAt: now,
        expiresAt: tfaTokenExpiresAt,
      },
    });
    if (consumedOtp.count !== 1) throw fail("Invalid or expired verification code.", 401, "PASSWORD_RESET_OTP_INVALID");

    await logAuthEvent({
      accountId: challenge.accountId,
      identifier: challenge.account.email,
      action: "PASSWORD_RESET_OTP_VERIFIED",
      role: portal,
      portal,
      ipAddress,
      userAgent,
      status: "SUCCESS",
      metadata: { method: "SMS" },
    }, { client: tx });
    return { challengeId: challenge.id };
  });
  if (!verification) throw fail("Invalid or expired verification code.", 401, "PASSWORD_RESET_OTP_INVALID");

  return {
    success: true,
    challengeId: verification.challengeId,
    tfaToken,
    expiresAt: tfaTokenExpiresAt.toISOString(),
  };
};

export const completePasswordReset = async ({
  challengeId,
  tfaToken,
  newPassword,
  confirmPassword,
  portal: rawPortal,
  ipAddress = "",
  userAgent = "",
  correlationId = null,
  client = prisma,
  env = process.env,
  now = new Date(),
} = {}) => {
  const portal = normalizePortal(rawPortal);
  if (!PASSWORD_RESET_PORTALS.has(portal)) throw fail("Password recovery is not available for this portal.", 400, "PASSWORD_RESET_PORTAL_INVALID");
  ensurePasswordResetAvailable(env);
  const secret = String(env.OTP_SERVER_SECRET || "");
  if (
    secret.length < 32
  ) throw fail("Password recovery is temporarily unavailable.", 503, "PASSWORD_RESET_NOT_CONFIGURED");
  if (!["development", "test"].includes(String(env.NODE_ENV || "").toLowerCase())) {
    ensureProductionRecoveryConfiguration(env);
  }
  if (
    !/^[0-9a-f-]{36}$/i.test(String(challengeId || "")) ||
    !/^[A-Za-z0-9_-]{43}$/.test(String(tfaToken || ""))
  ) {
    throw fail("A valid verification token is required.", 401, "PASSWORD_RESET_TFA_REQUIRED");
  }
  if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
    throw fail("Password must be between 8 and 128 characters.", 400, "PASSWORD_RESET_PASSWORD_INVALID");
  }
  if (newPassword !== confirmPassword) throw fail("Passwords do not match.", 400, "PASSWORD_RESET_PASSWORD_MISMATCH");

  const tokenHash = hashTfaToken(challengeId, String(tfaToken), secret);
  const challenge = await client.adminTwoFactorChallenge.findUnique({
    where: { id: challengeId },
    include: {
      account: {
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          customerProfile: { select: { id: true, isDisabled: true } },
          adminProfile: { select: { id: true } },
          marketingPartnerProfile: { select: { id: true } },
          manufacturerProfile: { select: { id: true } },
          distributorProfile: { select: { id: true, status: true, isActive: true } },
          roleMappings: {
            select: { isActive: true, role: { select: { code: true, isActive: true } } },
          },
        },
      },
    },
  });
  const challengeAccount = await hydrateDeliveryDriverProfile(challenge?.account, client);
  if (
    !challenge ||
    challenge.purpose !== "PASSWORD_RESET" ||
    challenge.targetPortal !== portal ||
    challenge.status !== "VERIFIED" ||
    challenge.consumedAt ||
    challenge.expiresAt <= now ||
    !activeAccountForPortal(challengeAccount, portal) ||
    !constantTimeEqual(tokenHash, challenge.otpHash)
  ) {
    throw fail("The verification token is invalid, expired, or already used.", 401, "PASSWORD_RESET_TFA_INVALID");
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  const completedChallenge = await client.$transaction(async (tx) => {
    const currentChallenge = await tx.adminTwoFactorChallenge.findUnique({
      where: { id: challenge.id },
      include: {
        account: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            status: true,
            customerProfile: { select: { id: true, isDisabled: true } },
            adminProfile: { select: { id: true } },
            marketingPartnerProfile: { select: { id: true } },
            manufacturerProfile: { select: { id: true } },
            distributorProfile: { select: { id: true, status: true, isActive: true } },
            roleMappings: {
              select: { isActive: true, role: { select: { code: true, isActive: true } } },
            },
          },
        },
      },
    });
    const currentAccount = await hydrateDeliveryDriverProfile(currentChallenge?.account, tx);
    if (
      !currentChallenge ||
      currentChallenge.purpose !== "PASSWORD_RESET" ||
      currentChallenge.targetPortal !== portal ||
      currentChallenge.status !== "VERIFIED" ||
      currentChallenge.consumedAt ||
      currentChallenge.expiresAt <= now ||
      !activeAccountForPortal(currentAccount, portal) ||
      !constantTimeEqual(tokenHash, currentChallenge.otpHash)
    ) {
      throw fail("The verification token is invalid, expired, or already used.", 401, "PASSWORD_RESET_TFA_INVALID");
    }

    const claimed = await tx.adminTwoFactorChallenge.updateMany({
      where: {
        id: currentChallenge.id,
        accountId: currentChallenge.accountId,
        targetPortal: portal,
        purpose: "PASSWORD_RESET",
        status: "VERIFIED",
        consumedAt: null,
        otpHash: tokenHash,
        expiresAt: { gt: now },
      },
      data: {
        status: "COMPLETED",
        consumedAt: now,
        otpHash: null,
      },
    });
    if (claimed.count !== 1) throw fail("The verification token is invalid, expired, or already used.", 401, "PASSWORD_RESET_TFA_INVALID");

    await tx.authAccount.update({
      where: { id: currentChallenge.accountId },
      data: {
        passwordHash,
        passwordChangedAt: now,
        mustChangePassword: false,
      },
    });
    await tx.authSession.updateMany({
      where: { accountId: currentChallenge.accountId, revokedAt: null },
      data: { revokedAt: now, revocationReason: "PASSWORD_RESET" },
    });
    return currentChallenge;
  });

  await logAuthEvent({
    accountId: completedChallenge.accountId,
    identifier: completedChallenge.account?.email || "",
    action: "PASSWORD_RESET_COMPLETED",
    role: portal,
    portal,
    ipAddress,
    userAgent,
    correlationId,
    status: "SUCCESS",
  }, { client });

  return { success: true };
};
