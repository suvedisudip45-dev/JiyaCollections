import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import validator from "validator";
import { prisma } from "../config/db.js";
import { assignAccountRole } from "../services/rbacService.js";
import {
  createLoginTokenPair,
  getAccountWorkspaceRoles,
  isWorkspaceProfileActive,
  logAuthEvent,
} from "../services/authService.js";
import { recordCustomerTermsAcceptance } from "../services/storefrontContentService.js";
import {
  exchangeGoogleAuthorizationCode,
  fetchGoogleProfileDetails,
  verifyGoogleIdToken,
} from "../services/googleIdentityService.js";
import { sanitizeText } from "../middleware/sanitize.js";
import {
  generateSocialCustomerCode,
  isValidMobileNumber,
  normalizeGender,
  normalizePhoneNumber,
} from "../utils/socialCustomerProfile.js";
import { setRefreshCookie } from "../utils/refreshCookie.js";
import { logger } from "../utils/logger.js";
import { isOriginAllowed } from "../config/cors.js";

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const getCustomerResponse = (profile) => ({
  id: profile.id,
  firstName: profile.firstName || "",
  lastName: profile.lastName || "",
  name: profile.name || `${profile.firstName || ""} ${profile.lastName || ""}`.trim(),
  email: profile.email,
  phone: profile.phone || "",
  socialCustomerCode: profile.socialCustomerCode || "",
  gender: profile.gender || "PREFER_NOT_TO_SAY",
  addresses: parseJsonArray(profile.addresses),
});

const sendGoogleSession = (res, result) => {
  setRefreshCookie(res, "CUSTOMER", result.refreshToken, result.refreshTokenExpiresAt);
  return res.json({
    success: true,
    token: result.accessToken,
    accessToken: result.accessToken,
    refreshTokenExpiresAt: result.refreshTokenExpiresAt,
    user: getCustomerResponse(result.profile),
  });
};

const issueGoogleSession = async ({
  account,
  profile,
  action,
  req,
  isNewAccount = false,
  client = prisma,
}) => {
  const ipAddress = req.ip || req.headers["x-forwarded-for"] || "";
  const userAgent = req.headers["user-agent"] || "";

  const createSession = async (tx) => {
    const activeAccount = await tx.authAccount.update({
      where: { id: account.id },
      data: {
        isEmailVerified: true,
        lastLoginAt: new Date(),
        lastLoginIp: String(ipAddress).slice(0, 64) || null,
        failedLoginAttempts: 0,
        accountLockedUntil: null,
      },
    });
    const tokenPair = await createLoginTokenPair({
      account: { ...account, ...activeAccount },
      profile,
      role: "CUSTOMER",
      ipAddress,
      userAgent,
      authMethods: ["GOOGLE"],
      tx,
    });
    await logAuthEvent({
      accountId: account.id,
      identifier: account.email,
      action,
      role: "CUSTOMER",
      portal: "CUSTOMER",
      ipAddress,
      userAgent,
      correlationId: req.correlationId || null,
      metadata: { authMethod: "GOOGLE", accountCreated: isNewAccount },
    }, { client: tx });
    return { ...tokenPair, profile };
  };
  return client === prisma ? prisma.$transaction(createSession) : createSession(client);
};

export const googleCustomerAuth = async (req, res) => {
  try {
    const isAuthorizationCodeFlow = Object.hasOwn(req.body || {}, "code");
    let identity;
    let googleCredential = req.body?.credential;
    let googleAccessToken = "";
    if (isAuthorizationCodeFlow) {
      const requestOrigin = req.headers?.origin || "";
      const requestedWith = String(
        req.get?.("X-Requested-With") || req.headers?.["x-requested-with"] || "",
      );
      if (
        requestedWith.toLowerCase() !== "xmlhttprequest" ||
        !requestOrigin ||
        !isOriginAllowed(requestOrigin)
      ) {
        return res.status(403).json({
          success: false,
          code: "GOOGLE_AUTH_REQUEST_INVALID",
          message: "The Google sign-in request could not be verified.",
        });
      }

      const exchanged = await exchangeGoogleAuthorizationCode(req.body.code, {
        redirectUri: requestOrigin,
      });
      identity = exchanged.identity;
      googleCredential = exchanged.idToken;
      googleAccessToken = exchanged.accessToken;
    } else {
      identity = await verifyGoogleIdToken(req.body?.credential);
    }

    if (!validator.isEmail(identity.email)) {
      return res.status(401).json({
        success: false,
        code: "GOOGLE_CREDENTIAL_INVALID",
        message: "The Google account could not be verified.",
      });
    }

    const account = await prisma.authAccount.findUnique({
      where: { email: identity.email },
      include: {
        customerProfile: true,
        roleMappings: { include: { role: { select: { code: true, isActive: true } } } },
      },
    });

    if (account) {
      if (account.accountLockedUntil && account.accountLockedUntil > new Date()) {
        await logAuthEvent({
          accountId: account.id,
          identifier: identity.email,
          action: "LOGIN_BLOCKED",
          role: account.role,
          portal: "CUSTOMER",
          ipAddress: req.ip || req.headers["x-forwarded-for"] || "",
          userAgent: req.headers["user-agent"] || "",
          correlationId: req.correlationId || null,
          status: "BLOCKED",
          failureReason: "ACCOUNT_LOCKED",
          metadata: { authMethod: "GOOGLE" },
        });
        return res.status(423).json({
          success: false,
          code: "ACCOUNT_LOCKED",
          message: "This account is temporarily locked. Please try again later.",
        });
      }
      if (
        account.status !== "ACTIVE" ||
        !getAccountWorkspaceRoles(account).includes("CUSTOMER") ||
        !isWorkspaceProfileActive(account, "CUSTOMER") ||
        account.customerProfile.isInactiveProfile ||
        account.mustChangePassword
      ) {
        return res.status(403).json({
          success: false,
          code: "CUSTOMER_ACCOUNT_UNAVAILABLE",
          message: account.mustChangePassword
            ? "Please sign in with your password to update your account credentials."
            : "This account cannot sign in to the customer portal.",
        });
      }

      const result = await issueGoogleSession({
        account,
        profile: account.customerProfile,
        action: "GOOGLE_LOGIN",
        req,
      });
      return sendGoogleSession(res, result);
    }

    const existingProfile = await prisma.user.findUnique({
      where: { email: identity.email },
      select: { id: true },
    });
    if (existingProfile) {
      return res.status(409).json({
        success: false,
        code: "CUSTOMER_PROFILE_REQUIRES_SUPPORT",
        message: "This email is already associated with a customer profile. Please use the existing customer account setup or contact support.",
      });
    }

    if (isAuthorizationCodeFlow) {
      let googleProfile = { phone: null, gender: null };
      let profileMessage = "";
      try {
        googleProfile = await fetchGoogleProfileDetails({
          accessToken: googleAccessToken,
          identity,
        });
      } catch (error) {
        profileMessage = error.statusCode === 403
          ? "Google profile permission was not granted. Enter your details manually to continue."
          : "Google profile details are unavailable. Enter your details manually to continue.";
        if ((error.statusCode || error.status || 500) >= 500) {
          logger.warn("Google customer profile lookup failed; manual registration is available.", {
            correlationId: req.correlationId || null,
            code: error.code || "GOOGLE_PROFILE_LOOKUP_FAILED",
          });
        }
      }
      const resolvedNameParts = identity.name.split(/\s+/).filter(Boolean);
      return res.json({
        success: true,
        requiresRegistration: true,
        googleCredential,
        message: profileMessage,
        googleProfile: {
          email: identity.email,
          firstName: identity.firstName || resolvedNameParts[0] || "",
          lastName: identity.lastName || resolvedNameParts.slice(1).join(" "),
          name: identity.name,
          phone: googleProfile.phone,
          gender: googleProfile.gender,
        },
      });
    }

    const { phone, termsAccepted, termsVersion } = req.body || {};
    if (!phone) {
      return res.json({
        success: true,
        requiresRegistration: true,
        googleProfile: {
          email: identity.email,
          firstName: identity.firstName,
          lastName: identity.lastName,
          name: identity.name,
        },
      });
    }

    const normalizedPhone = normalizePhoneNumber(phone);
    if (!isValidMobileNumber(normalizedPhone)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_CUSTOMER_PHONE",
        message: "Please enter a valid mobile number starting with 98 or 97.",
      });
    }

    const firstName = sanitizeText(req.body?.firstName || identity.firstName, { stripAllHtml: true }) || "";
    const lastName = sanitizeText(req.body?.lastName || identity.lastName, { stripAllHtml: true }) || "";
    const nameParts = identity.name.split(/\s+/).filter(Boolean);
    const resolvedFirstName = firstName || nameParts[0] || "";
    const resolvedLastName = lastName || nameParts.slice(1).join(" ");
    if (!resolvedFirstName || !resolvedLastName) {
      return res.status(400).json({
        success: false,
        code: "CUSTOMER_NAME_REQUIRED",
        message: "Please provide your first and last name to create an account.",
      });
    }
    if (termsAccepted !== true || typeof termsVersion !== "string") {
      return res.status(400).json({
        success: false,
        code: "TERMS_ACCEPTANCE_REQUIRED",
        message: "You must accept the Terms & Conditions to register.",
      });
    }

    const phoneVariants = [normalizedPhone, `977${normalizedPhone}`, `+977${normalizedPhone}`];
    const [existingAccountForPhone, existingCustomerForPhone] = await Promise.all([
      prisma.authAccount.findFirst({ where: { phone: { in: phoneVariants } }, select: { id: true } }),
      prisma.user.findFirst({
        where: {
          OR: [
            { phone: { in: phoneVariants } },
            { socialCustomerPhone: { in: phoneVariants } },
          ],
        },
        select: { id: true },
      }),
    ]);
    if (existingAccountForPhone || existingCustomerForPhone) {
      if (req.body?.autoRegisterIfPhoneAvailable === true) {
        return res.json({
          success: true,
          requiresRegistration: true,
          code: "CUSTOMER_PHONE_ALREADY_IN_USE",
          message: "This phone number is already associated with an account. Sign in to that account or enter a different phone number.",
          googleProfile: {
            email: identity.email,
            firstName: resolvedFirstName,
            lastName: resolvedLastName,
            name: identity.name,
            phone: normalizedPhone,
            gender: normalizeGender(req.body?.gender),
          },
        });
      }
      return res.status(409).json({
        success: false,
        code: "CUSTOMER_PHONE_ALREADY_IN_USE",
        message: "This mobile number is already associated with another account.",
      });
    }

    const passwordHash = await bcrypt.hash(randomBytes(48).toString("hex"), 10);
    let socialCustomerCode = generateSocialCustomerCode();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (!(await prisma.user.findUnique({ where: { socialCustomerCode }, select: { id: true } }))) break;
      socialCustomerCode = generateSocialCustomerCode();
    }

    const { profile, result } = await prisma.$transaction(async (tx) => {
      const newAccount = await tx.authAccount.create({
        data: {
          email: identity.email,
          phone: normalizedPhone,
          passwordHash,
          role: "CUSTOMER",
          status: "ACTIVE",
          isEmailVerified: true,
          isPhoneVerified: false,
        },
      });
      await assignAccountRole(newAccount.id, "CUSTOMER", { client: tx });
      const newProfile = await tx.user.create({
        data: {
          accountId: newAccount.id,
          firstName: resolvedFirstName,
          lastName: resolvedLastName,
          name: `${resolvedFirstName} ${resolvedLastName}`,
          email: identity.email,
          phone: normalizedPhone,
          gender: normalizeGender(req.body?.gender),
          password: passwordHash,
          socialCustomerCode,
          socialCustomerPhone: normalizedPhone,
          cartData: {},
          addresses: [],
        },
      });
      await recordCustomerTermsAcceptance({
        client: tx,
        customerId: newProfile.id,
        accepted: termsAccepted,
        termsVersion,
        ipAddress: req.ip || null,
        userAgent: req.headers?.["user-agent"] || null,
        source: "SELF_SERVICE",
      });
      const session = await issueGoogleSession({
        account: newAccount,
        profile: newProfile,
        action: "GOOGLE_REGISTER",
        req,
        isNewAccount: true,
        client: tx,
      });
      return { profile: newProfile, result: session };
    });

    return sendGoogleSession(res, { ...result, profile });
  } catch (error) {
    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        code: "CUSTOMER_ACCOUNT_ALREADY_EXISTS",
        message: "An account with these details already exists. Please sign in or use a different mobile number.",
      });
    }
    const statusCode = error.statusCode || error.status || 500;
    if (statusCode >= 500) {
      logger.error("Google customer authentication failed.", {
        correlationId: req.correlationId || null,
        error: error.message || error,
      });
    }
    return res.status(statusCode).json({
      success: false,
      code: error.code,
      message: statusCode >= 500
        ? "Google sign-in is temporarily unavailable. Please try again."
        : error.message,
    });
  }
};
