import crypto from "crypto";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { prisma } from "../config/db.js";
import { TOO_MANY_REQUESTS_MESSAGE } from "../utils/rateLimitMessage.js";
import { createBrevoEmailProvider } from "../notifications/providers/brevoEmailProvider.js";

const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;

export const loadOtpConfig = (env = process.env) => {
  const expiryMinutes = Number(env.OTP_EXPIRY_MINUTES || 5);
  const length = Number(env.OTP_LENGTH || 6);
  if (!Number.isInteger(expiryMinutes) || expiryMinutes < 1 || expiryMinutes > 60) {
    throw new Error("OTP_EXPIRY_MINUTES must be an integer from 1 to 60.");
  }
  if (!Number.isInteger(length) || length < 4 || length > 10) {
    throw new Error("OTP_LENGTH must be an integer from 4 to 10.");
  }
  return { expiryMinutes, length };
};

/**
 * Provider abstraction for SMS / Email dispatch
 */
export const otpProvider = {
  sendSms: async (destination, code, purpose) => {
    // In production, integrate SMS gateway (e.g. Sparrow SMS, Aakash SMS, Twilio)
    if (process.env.NODE_ENV !== "production") {
      console.log(`[DEV OTP PROVIDER] SMS sent to ${destination} for ${purpose}. Code hash reference created.`);
    }
    return true;
  },
  sendEmail: async (destination, code, purpose) => {
    if (String(process.env.EMAIL_PROVIDER || "").trim().toUpperCase() === "BREVO") {
      const brevoApiKey = process.env.BREVO_API_KEY || "";
      const brevoSenderEmail = process.env.BREVO_SENDER_EMAIL || "";
      if (!brevoApiKey || !brevoSenderEmail) {
        throw new Error("Brevo email delivery is not configured.");
      }
      const provider = createBrevoEmailProvider({
        config: {
          enabled: true,
          brevoApiKey,
          brevoSenderEmail,
          brevoSenderName: process.env.BREVO_SENDER_NAME || "",
        },
      });
      await provider.send({
        to: destination,
        subject: `${purpose} verification code`,
        text: `Your verification code is ${code}. It expires in ${loadOtpConfig().expiryMinutes} minutes.`,
      });
      return true;
    }

    const user = process.env.GMAIL_USER || process.env.SMTP_USERNAME;
    const pass = process.env.PASSWORD || process.env.GMAIL_PASS || process.env.SMTP_PASSWORD;
    if (!user || !pass) {
      if (process.env.NODE_ENV !== "production") {
        console.log(`[DEV OTP PROVIDER] Email sent to ${destination} for ${purpose}. Code hash reference created.`);
        return true;
      }
      throw new Error("Email OTP delivery is not configured.");
    }
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user, pass },
    });
    await transporter.sendMail({
      from: process.env.GMAIL_USER || user,
      to: destination,
      subject: `${purpose} verification code`,
      text: `Your verification code is ${code}. It expires in ${loadOtpConfig().expiryMinutes} minutes.`,
    });
    return true;
  },
};

/**
 * Generates a cryptographically secure 6-digit OTP
 */
export const generateSecureOtp = (length = loadOtpConfig().length) => {
  if (!Number.isInteger(length) || length < 4 || length > 10) {
    throw new Error("OTP length must be an integer from 4 to 10.");
  }
  const minimum = 10 ** (length - 1);
  const maximumExclusive = 10 ** length;
  return crypto.randomInt(minimum, maximumExclusive).toString();
};

/**
 * Creates an OTP Challenge in the database
 */
export const createOtpChallenge = async ({
  accountId = null,
  destination,
  channel = "SMS",
  purpose = "LOGIN",
}) => {
  const normalizedChannel = String(channel || "SMS").trim().toUpperCase();
  if (!["SMS", "EMAIL"].includes(normalizedChannel)) {
    const error = new Error("OTP channel must be SMS or EMAIL.");
    error.statusCode = 400;
    error.code = "OTP_CHANNEL_INVALID";
    throw error;
  }
  const cleanDestination = String(destination || "").trim().toLowerCase();
  const now = new Date();

  // Check resend cooldown
  const recentChallenge = await prisma.otpChallenge.findFirst({
    where: {
      destination: cleanDestination,
      purpose,
      isInvalidated: false,
      createdAt: { gte: new Date(now.getTime() - RESEND_COOLDOWN_SECONDS * 1000) },
    },
    orderBy: { createdAt: "desc" },
  });

  if (recentChallenge) {
    const error = new Error(TOO_MANY_REQUESTS_MESSAGE);
    error.statusCode = 429;
    error.code = "OTP_RESEND_COOLDOWN";
    throw error;
  }

  // Invalidate any previous active challenge for this destination & purpose
  await prisma.otpChallenge.updateMany({
    where: {
      destination: cleanDestination,
      purpose,
      isInvalidated: false,
    },
    data: { isInvalidated: true },
  });

  const { expiryMinutes, length } = loadOtpConfig();
  const otpCode = generateSecureOtp(length);
  const salt = await bcrypt.genSalt(10);
  const codeHash = await bcrypt.hash(otpCode, salt);
  const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);

  const challenge = await prisma.otpChallenge.create({
    data: {
      accountId,
      destination: cleanDestination,
      channel: normalizedChannel,
      purpose,
      codeHash,
      expiresAt,
      attemptCount: 0,
      maxAttempts: MAX_ATTEMPTS,
      lastSentAt: now,
    },
  });

  // Dispatch through provider
  if (normalizedChannel === "SMS") {
    await otpProvider.sendSms(cleanDestination, otpCode, purpose);
  } else {
    await otpProvider.sendEmail(cleanDestination, otpCode, purpose);
  }

  return {
    challengeId: challenge.id,
    destination: cleanDestination,
    expiresInSeconds: expiryMinutes * 60,
  };
};

/**
 * Verifies an OTP Challenge
 */
export const verifyOtpChallenge = async ({ destination, purpose, code }) => {
  const cleanDestination = String(destination || "").trim().toLowerCase();
  const now = new Date();

  const challenge = await prisma.otpChallenge.findFirst({
    where: {
      destination: cleanDestination,
      purpose,
      isInvalidated: false,
    },
    orderBy: { createdAt: "desc" },
  });

  if (!challenge) {
    throw new Error("No active OTP challenge found. Please request a new OTP.");
  }

  if (challenge.expiresAt < now) {
    await prisma.otpChallenge.update({
      where: { id: challenge.id },
      data: { isInvalidated: true },
    });
    throw new Error("OTP has expired. Please request a new OTP.");
  }

  if (challenge.attemptCount >= challenge.maxAttempts) {
    await prisma.otpChallenge.update({
      where: { id: challenge.id },
      data: { isInvalidated: true },
    });
    const error = new Error(TOO_MANY_REQUESTS_MESSAGE);
    error.statusCode = 429;
    error.code = "OTP_ATTEMPTS_EXCEEDED";
    throw error;
  }

  const isMatch = await bcrypt.compare(String(code).trim(), challenge.codeHash);
  if (!isMatch) {
    const updatedAttempts = challenge.attemptCount + 1;
    const shouldInvalidate = updatedAttempts >= challenge.maxAttempts;

    await prisma.otpChallenge.update({
      where: { id: challenge.id },
      data: {
        attemptCount: updatedAttempts,
        isInvalidated: shouldInvalidate,
      },
    });

    if (shouldInvalidate) {
      throw new Error("Invalid OTP code. Maximum verification attempts reached.");
    }
    throw new Error(`Invalid OTP code. ${challenge.maxAttempts - updatedAttempts} attempt(s) remaining.`);
  }

  // Mark as verified and invalidate
  await prisma.otpChallenge.update({
    where: { id: challenge.id },
    data: {
      verifiedAt: now,
      isInvalidated: true,
    },
  });

  return {
    success: true,
    accountId: challenge.accountId,
    destination: challenge.destination,
    purpose: challenge.purpose,
  };
};
