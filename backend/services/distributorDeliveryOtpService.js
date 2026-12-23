import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { createNotificationInTransaction } from "../notifications/notificationService.js";
import { loadNotificationConfig } from "../notifications/config.js";
import { encryptNotificationText } from "../utils/secureNotificationPayload.js";
import { accountingDecimal, quantizeNprAmount } from "./accountingDecimal.js";
import {
  getOrderGrossPayableAmount,
  getOrderOutstandingAmount,
  getOrderPrepaidAmount,
} from "./orderPaymentBalanceService.js";
import { generateSecureOtp, loadOtpConfig } from "./otpService.js";
import { TOO_MANY_REQUESTS_MESSAGE } from "../utils/rateLimitMessage.js";
import {
  hashDistributorDeliveryAttemptRequest,
  normalizeDeliveredItems,
  quoteDistributorDeliveryAttempt,
} from "./distributorDeliveryAttemptPricing.js";

const RESEND_COOLDOWN_MS = 60_000;
const MAX_ATTEMPTS = 5;

const fail = (message, statusCode = 400, code = "DELIVERY_OTP_ERROR") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const parseAddress = (address) => {
  if (!address) return {};
  if (typeof address === "object") return address;
  try {
    return JSON.parse(address);
  } catch {
    return {};
  }
};

export const formatCollectionAmount = (order) => {
  try {
    return getOrderGrossPayableAmount(order).toFixed(2);
  } catch (error) {
    if (error?.code === "INVALID_COLLECTION_AMOUNT") throw error;
    throw fail("The order collection amount is invalid.", 409, "INVALID_COLLECTION_AMOUNT");
  }
};

const normalizeAmount = (amount) =>
  quantizeNprAmount(accountingDecimal(String(amount), "Collection amount")).toFixed(2);

export const normalizeOrderCollectionAmount = (order, amount) => {
  const expectedAmount = accountingDecimal(formatCollectionAmount(order), "Expected COD amount");
  let collectionAmount;
  try {
    collectionAmount = amount === undefined || amount === null || amount === ""
      ? expectedAmount
      : quantizeNprAmount(accountingDecimal(String(amount), "Collection amount"));
  } catch {
    throw fail("The COD collection amount is invalid.", 400, "INVALID_COLLECTION_AMOUNT");
  }
  if (collectionAmount.lte(0) || collectionAmount.gt(expectedAmount)) {
    throw fail("The COD collection amount must be greater than zero and no more than the outstanding order amount.", 400, "INVALID_COLLECTION_AMOUNT");
  }
  return collectionAmount.toFixed(2);
};

const buildCodeHash = ({ code, orderId, distributorId, collectionAmount, secret }) => crypto
  .createHmac("sha256", secret)
  .update(`${orderId}|${distributorId}|${collectionAmount}|${code}`, "utf8")
  .digest("hex");

const buildExchangeCodeHash = ({ code, exchangeRequestId, orderId, distributorId, secret }) => crypto
  .createHmac("sha256", secret)
  .update(`EXCHANGE|${exchangeRequestId}|${orderId}|${distributorId}|${code}`, "utf8")
  .digest("hex");

const isCodUnpaidOrder = (order) => (
  String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment
);

const isSelfDeliveryOtpFeatureEnabled = (env = process.env) => {
  const value = env.SELF_DELIVERY_OTP_ENABLED;
  if (value == null || String(value).trim() === "") return true;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw fail("SELF_DELIVERY_OTP_ENABLED must be set to true or false.", 500, "DELIVERY_OTP_CONFIG_INVALID");
};

export const isDistributorDeliveryOtpEnabled = (
  notificationConfig = loadNotificationConfig(),
  env = process.env,
) => (
  isSelfDeliveryOtpFeatureEnabled(env) &&
  Boolean(notificationConfig.enabled && notificationConfig.sms.enabled)
);

const getAssignedOrder = async ({
  tx,
  orderId,
  distributorId,
  collectionAmount: requestedCollectionAmount,
  deliveredItems = null,
  requireCustomerPhone = true,
}) => {
  const assignment = await tx.orderAssignment.findFirst({
    where: { orderId, distributorId },
    select: { id: true, orderId: true, distributorId: true, deliveryType: true, status: true },
  });
  if (!assignment) throw fail("Assigned order not found for this distributor hub.", 404, "ASSIGNMENT_NOT_FOUND");
  if (String(assignment.deliveryType || "SELF_DELIVERY").toUpperCase() !== "SELF_DELIVERY") {
    throw fail("Customer OTP is available only for distributor self-delivery.", 409, "NOT_SELF_DELIVERY");
  }
  if (!["on_the_way", "out_for_delivery", "On the Way", "delivered", "Delivered"].includes(assignment.status)) {
    throw fail("Move the order to 'On the Way' before requesting the customer delivery code.", 409, "INVALID_OTP_ORDER_STATUS");
  }

  const ncmDelivery = await tx.deliveryOrder.findUnique({
    where: { orderId },
    select: { id: true },
  });
  if (ncmDelivery) throw fail("This order is managed by NCM delivery.", 409, "NCM_DELIVERY_EXISTS");

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      amount: true,
      deliveryFee: true,
      locationPricingSnapshot: true,
      payment: true,
      paymentMethod: true,
      address: true,
      items: true,
    },
  });
  if (!order) throw fail("Order not found.", 404, "ORDER_NOT_FOUND");
  if (!isCodUnpaidOrder(order)) {
    throw fail("A customer delivery code is only required for unpaid cash-on-delivery orders.", 409, "DELIVERY_OTP_NOT_REQUIRED");
  }

  const phone = String(parseAddress(order.address).phone || "").trim();
  if (requireCustomerPhone && (!phone || phone.length > 40)) {
    throw fail("The customer phone number is missing or invalid; place the order on hold and contact support.", 409, "CUSTOMER_PHONE_UNAVAILABLE");
  }
  const attempts = deliveredItems && tx.distributorDeliveryFulfillmentAttempt?.findMany
    ? await tx.distributorDeliveryFulfillmentAttempt.findMany({
        where: { assignmentId: assignment.id },
        select: { deliveredItems: true, totalAmount: true },
      })
    : [];
  const quote = deliveredItems
    ? quoteDistributorDeliveryAttempt({ order, deliveredItems, attempts })
    : null;
  const outstandingAmount = await getOrderOutstandingAmount(tx, order, {
    includeVerifiedCustomerCollections: true,
  });
  let expectedAmount = outstandingAmount;
  if (quote) {
    const prepaidAmount = await getOrderPrepaidAmount(tx, order.id);
    const previousAttemptGross = attempts.reduce(
      (total, attempt) => total.plus(accountingDecimal(String(attempt.totalAmount || 0))),
      accountingDecimal("0"),
    );
    const unappliedPrepayment = prepaidAmount.minus(previousAttemptGross);
    const prepaymentForAttempt = accountingDecimal(
      unappliedPrepayment.greaterThan(0)
        ? (unappliedPrepayment.greaterThan(quote.totalAmount) ? quote.totalAmount : unappliedPrepayment).toString()
        : "0",
    );
    const attemptBalance = quote.totalAmount.minus(prepaymentForAttempt);
    expectedAmount = attemptBalance.greaterThan(outstandingAmount) ? outstandingAmount : attemptBalance;
  }
  expectedAmount = quantizeNprAmount(expectedAmount).toFixed(2);
  if (accountingDecimal(expectedAmount).isZero()) {
    throw fail("No COD balance remains for this order.", 409, "COD_BALANCE_ALREADY_SETTLED");
  }
  const collectionAmount = requestedCollectionAmount == null || requestedCollectionAmount === ""
    ? expectedAmount
    : normalizeOrderCollectionAmount(order, requestedCollectionAmount);
  if (accountingDecimal(collectionAmount).gt(expectedAmount)) {
    throw fail("COD collection amount cannot exceed the remaining customer balance.", 400, "INVALID_COLLECTION_AMOUNT");
  }
  if (quote && collectionAmount !== expectedAmount) {
    throw fail("COD collection amount must match the selected attempt items and prorated delivery fee.", 400, "DELIVERY_ATTEMPT_AMOUNT_MISMATCH");
  }
  const deliveryAttemptRequestHash = quote
    ? hashDistributorDeliveryAttemptRequest({
        deliveredItems: normalizeDeliveredItems(deliveredItems),
        collectionAmount,
        paymentMethod: "CASH",
      })
    : null;
  return {
    assignment,
    order,
    phone,
    expectedAmount,
    collectionAmount,
    deliveryAttemptRequestHash,
  };
};

export const issueDistributorDeliveryOtp = async ({
  distributorId,
  orderId,
  collectionAmount,
  deliveredItems = null,
  actorId = null,
  requestIp = null,
  client = prisma,
  env = process.env,
  notificationConfig = loadNotificationConfig(env),
  otpConfig = loadOtpConfig(env),
  otpGenerator = generateSecureOtp,
  now = new Date(),
} = {}) => {
  if (!distributorId || !orderId) throw fail("Distributor and order IDs are required.");
  const otpRequired = isDistributorDeliveryOtpEnabled(notificationConfig, env);
  if (!otpRequired) {
    const expectedAmount = await client.$transaction(async (tx) => {
      const { expectedAmount } = await getAssignedOrder({
        tx,
        orderId,
        distributorId,
        collectionAmount,
        deliveredItems,
        requireCustomerPhone: false,
      });
      return expectedAmount;
    });
    return {
      success: true,
      otpRequired: false,
      message: "Customer delivery OTP is disabled. Confirm customer collection of the attempt COD amount.",
      expectedCollectionAmount: expectedAmount,
    };
  }
  const secret = String(process.env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) {
    throw fail("Secure customer delivery verification is not configured.", 503, "DELIVERY_OTP_UNAVAILABLE");
  }

  const code = otpGenerator(otpConfig.length);
  const activeOrderKey = `${orderId}:ACTIVE`;
  try {
    const result = await client.$transaction(async (tx) => {
      const {
        order,
        phone,
        collectionAmount: requestedAmount,
        deliveryAttemptRequestHash,
      } = await getAssignedOrder({
        tx,
        orderId,
        distributorId,
        collectionAmount,
        deliveredItems,
      });
      const active = await tx.deliveryOtpChallenge.findUnique({
        where: { activeOrderKey },
        select: { id: true, status: true, lastSentAt: true, expiresAt: true },
      });
      if (active && now.getTime() - new Date(active.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
        throw fail(TOO_MANY_REQUESTS_MESSAGE, 429, "DELIVERY_OTP_COOLDOWN");
      }

      if (active) {
        await tx.deliveryOtpChallenge.update({
          where: { id: active.id },
          data: { status: "SUPERSEDED", activeOrderKey: null },
        });
      }

      const challengeId = crypto.randomUUID();
      const notification = await createNotificationInTransaction({
        notificationType: "DISTRIBUTOR_DELIVERY_OTP",
        channel: "SMS",
        recipientAddress: phone,
        idempotencyKey: `delivery-otp:${challengeId}`,
        template: "DISTRIBUTOR_DELIVERY_OTP",
        payload: {
          secureContent: encryptNotificationText(
            `Your delivery verification code is ${code}. Share it only with the delivery partner at handoff. This code expires shortly.`,
          ),
        },
      }, { tx, config: notificationConfig });

      await tx.deliveryOtpChallenge.create({
        data: {
          id: challengeId,
          orderId,
          distributorId,
          activeOrderKey,
          notificationId: notification.id,
          idempotencyKey: `delivery-otp:${orderId}:${challengeId}`,
          codeHash: buildCodeHash({ code, orderId, distributorId, collectionAmount: requestedAmount, secret }),
          collectionAmount: requestedAmount,
          deliveryAttemptRequestHash,
          status: "PENDING",
          attemptCount: 0,
          maxAttempts: MAX_ATTEMPTS,
          expiresAt: new Date(now.getTime() + otpConfig.expiryMinutes * 60_000),
          lastSentAt: now,
          createdByAccountId: actorId,
          requestIp: requestIp ? String(requestIp).slice(0, 64) : null,
        },
      });
      return {
        success: true,
        otpRequired: true,
        message: "Customer delivery code queued securely.",
        expiresInSeconds: otpConfig.expiryMinutes * 60,
        notificationStatus: notification.status,
        expectedCollectionAmount: requestedAmount,
      };
    }, { isolationLevel: "Serializable" });
    return result;
  } catch (error) {
    if (error?.code === "P2002") {
      throw fail("A delivery code request is already being processed. Retry shortly.", 409, "DELIVERY_OTP_REQUEST_CONFLICT");
    }
    throw error;
  }
};

const getDistributorExchangeDeliveryRequest = async ({
  tx,
  exchangeRequestId,
  distributorId,
  requireCustomerPhone = true,
}) => {
  const request = await tx.orderExchangeRequest.findFirst({
    where: {
      id: exchangeRequestId,
      distributorId,
      deliveryRoute: "DISTRIBUTOR",
    },
    select: {
      id: true,
      orderId: true,
      distributorId: true,
      customerPhone: true,
      status: true,
      replacementStatus: true,
      replacementStockConsumedAt: true,
      replacementDeliveredAt: true,
      completedAt: true,
    },
  });
  if (!request) throw fail("Approved exchange request not found for this distributor.", 404, "EXCHANGE_NOT_FOUND");
  if (
    request.status !== "IN_PROGRESS" ||
    request.replacementStatus !== "DISPATCHED" ||
    !request.replacementStockConsumedAt ||
    request.replacementDeliveredAt ||
    request.completedAt
  ) {
    throw fail("Dispatch the replacement before requesting customer handoff verification.", 409, "EXCHANGE_REPLACEMENT_NOT_DISPATCHED");
  }
  const assignment = await tx.orderAssignment.findFirst({
    where: { orderId: request.orderId, distributorId },
    select: { id: true, deliveryType: true },
  });
  if (!assignment) throw fail("The original distributor assignment is missing for this exchange.", 409, "EXCHANGE_ASSIGNMENT_MISSING");
  if (String(assignment.deliveryType || "SELF_DELIVERY").toUpperCase() !== "SELF_DELIVERY") {
    throw fail("Customer handoff codes are available only for distributor self-delivery.", 409, "NOT_SELF_DELIVERY");
  }
  const phone = String(request.customerPhone || "").trim();
  if (requireCustomerPhone && (!phone || phone.length > 40)) {
    throw fail("The customer phone number is missing or invalid; place the exchange on hold and contact support.", 409, "CUSTOMER_PHONE_UNAVAILABLE");
  }
  return { request, phone };
};

export const issueDistributorExchangeDeliveryOtp = async ({
  exchangeRequestId,
  distributorId,
  actorId = null,
  requestIp = null,
  client = prisma,
  env = process.env,
  notificationConfig = loadNotificationConfig(env),
  otpConfig = loadOtpConfig(env),
  otpGenerator = generateSecureOtp,
  now = new Date(),
} = {}) => {
  if (!exchangeRequestId || !distributorId) {
    throw fail("Exchange request and distributor IDs are required.", 400, "EXCHANGE_OTP_CONTEXT_REQUIRED");
  }
  if (!notificationConfig?.enabled || !notificationConfig?.sms?.enabled) {
    throw fail("Secure exchange handoff verification is unavailable. Configure the notification worker and secure SMS before completing distributor exchanges.", 503, "EXCHANGE_OTP_UNAVAILABLE");
  }
  const secret = String(env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) {
    throw fail("Secure exchange handoff verification is not configured.", 503, "EXCHANGE_OTP_UNAVAILABLE");
  }

  const code = otpGenerator(otpConfig.length);
  const activeExchangeKey = `${exchangeRequestId}:ACTIVE`;
  try {
    return await client.$transaction(async (tx) => {
      const { request, phone } = await getDistributorExchangeDeliveryRequest({
        tx,
        exchangeRequestId,
        distributorId,
      });
      const active = await tx.deliveryOtpChallenge.findUnique({
        where: { activeExchangeKey },
        select: { id: true, status: true, lastSentAt: true },
      });
      if (active && now.getTime() - new Date(active.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
        throw fail(TOO_MANY_REQUESTS_MESSAGE, 429, "EXCHANGE_OTP_COOLDOWN");
      }
      if (active) {
        await tx.deliveryOtpChallenge.update({
          where: { id: active.id },
          data: { status: "SUPERSEDED", activeExchangeKey: null },
        });
      }

      const challengeId = crypto.randomUUID();
      const notification = await createNotificationInTransaction({
        notificationType: "DISTRIBUTOR_DELIVERY_OTP",
        channel: "SMS",
        recipientAddress: phone,
        idempotencyKey: `exchange-delivery-otp:${challengeId}`,
        template: "DISTRIBUTOR_DELIVERY_OTP",
        payload: {
          secureContent: encryptNotificationText(
            `Your exchange replacement handoff verification code is ${code}. Share it only with the distributor when you receive the replacement. This code expires shortly.`,
          ),
        },
      }, { tx, config: notificationConfig });
      await tx.deliveryOtpChallenge.create({
        data: {
          id: challengeId,
          orderId: request.orderId,
          distributorId,
          exchangeRequestId,
          activeExchangeKey,
          notificationId: notification.id,
          idempotencyKey: `exchange-delivery-otp:${exchangeRequestId}:${challengeId}`,
          codeHash: buildExchangeCodeHash({
            code,
            exchangeRequestId,
            orderId: request.orderId,
            distributorId,
            secret,
          }),
          collectionAmount: new Prisma.Decimal(0),
          status: "PENDING",
          attemptCount: 0,
          maxAttempts: MAX_ATTEMPTS,
          expiresAt: new Date(now.getTime() + otpConfig.expiryMinutes * 60_000),
          lastSentAt: now,
          createdByAccountId: actorId,
          requestIp: requestIp ? String(requestIp).slice(0, 64) : null,
        },
      });
      return {
        success: true,
        message: "Customer exchange handoff code queued securely.",
        expiresInSeconds: otpConfig.expiryMinutes * 60,
        codeLength: otpConfig.length,
        notificationStatus: notification.status,
      };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2002") {
      throw fail("An exchange handoff code request is already being processed. Retry shortly.", 409, "EXCHANGE_OTP_REQUEST_CONFLICT");
    }
    throw error;
  }
};

export const verifyDistributorExchangeDeliveryOtp = async ({
  tx,
  exchangeRequest,
  distributorId,
  code,
  env = process.env,
  now = new Date(),
} = {}) => {
  if (!tx || !exchangeRequest?.id || !exchangeRequest?.orderId || !distributorId) {
    throw fail("Exchange delivery verification context is incomplete.", 500, "EXCHANGE_OTP_CONTEXT_REQUIRED");
  }
  const activeExchangeKey = `${exchangeRequest.id}:ACTIVE`;
  const challenge = await tx.deliveryOtpChallenge.findUnique({
    where: { activeExchangeKey },
  });
  if (
    !challenge ||
    challenge.exchangeRequestId !== exchangeRequest.id ||
    challenge.orderId !== exchangeRequest.orderId ||
    challenge.distributorId !== distributorId ||
    challenge.status !== "PENDING"
  ) {
    return { error: fail("Request a new customer handoff code before completing this exchange.", 409, "EXCHANGE_OTP_REQUIRED") };
  }
  if (challenge.expiresAt <= now) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeExchangeKey },
      data: { status: "EXPIRED", activeExchangeKey: null },
    });
    return { error: fail("The customer handoff code has expired. Request a new code.", 409, "EXCHANGE_OTP_EXPIRED") };
  }
  if (challenge.attemptCount >= challenge.maxAttempts) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeExchangeKey },
      data: { status: "LOCKED", activeExchangeKey: null },
    });
    return { error: fail(TOO_MANY_REQUESTS_MESSAGE, 429, "EXCHANGE_OTP_LOCKED") };
  }

  const secret = String(env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) {
    throw fail("Secure exchange handoff verification is not configured.", 503, "EXCHANGE_OTP_UNAVAILABLE");
  }
  const expectedHash = buildExchangeCodeHash({
    code: String(code || "").trim(),
    exchangeRequestId: exchangeRequest.id,
    orderId: exchangeRequest.orderId,
    distributorId,
    secret,
  });
  const expected = Buffer.from(challenge.codeHash, "hex");
  const actual = Buffer.from(expectedHash, "hex");
  const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!matches) {
    const nextAttemptCount = challenge.attemptCount + 1;
    const locked = nextAttemptCount >= challenge.maxAttempts;
    const updated = await tx.deliveryOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        status: "PENDING",
        activeExchangeKey,
        attemptCount: challenge.attemptCount,
        expiresAt: { gt: now },
      },
      data: {
        attemptCount: { increment: 1 },
        ...(locked ? { status: "LOCKED", activeExchangeKey: null } : {}),
      },
    });
    return {
      error: updated.count === 1
        ? fail(locked ? TOO_MANY_REQUESTS_MESSAGE : "The customer handoff code is invalid.", locked ? 429 : 400, locked ? "EXCHANGE_OTP_LOCKED" : "INVALID_EXCHANGE_OTP")
        : fail("Exchange handoff verification changed concurrently. Request a new code and retry.", 409, "EXCHANGE_OTP_CONFLICT"),
    };
  }
  const verified = await tx.deliveryOtpChallenge.updateMany({
    where: {
      id: challenge.id,
      status: "PENDING",
      activeExchangeKey,
      attemptCount: challenge.attemptCount,
      expiresAt: { gt: now },
    },
    data: { status: "VERIFIED", verifiedAt: now, activeExchangeKey: null },
  });
  if (verified.count !== 1) {
    return { error: fail("Exchange handoff verification changed concurrently. Request a new code and retry.", 409, "EXCHANGE_OTP_CONFLICT") };
  }
  return { verified: true };
};

export const verifyDistributorDeliveryOtp = async ({
  tx,
  distributorId,
  order,
  collectionAmount: requestedCollectionAmount,
  deliveredItems = null,
  code,
  paymentMethod = "CASH",
  actorId = null,
  env = process.env,
  now = new Date(),
} = {}) => {
  if (!tx || !order?.id || !distributorId) throw fail("Delivery verification context is incomplete.", 500);
  if (!isSelfDeliveryOtpFeatureEnabled(env)) {
    return { error: fail("Customer delivery verification is disabled.", 409, "DELIVERY_OTP_DISABLED") };
  }
  const normalizedPaymentMethod = String(paymentMethod).trim().toUpperCase();
  if (normalizedPaymentMethod !== "CASH") {
    return { error: fail("COD collection at delivery must be recorded as cash.", 400, "INVALID_PAYMENT_METHOD") };
  }
  const activeOrderKey = `${order.id}:ACTIVE`;
  const challenge = await tx.deliveryOtpChallenge.findUnique({
    where: { activeOrderKey },
  });
  if (!challenge || challenge.distributorId !== distributorId || challenge.status !== "PENDING") {
    return { error: fail("Request a new customer delivery code before completing this COD delivery.", 409, "DELIVERY_OTP_REQUIRED") };
  }
  if (challenge.expiresAt <= now) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeOrderKey },
      data: { status: "EXPIRED", activeOrderKey: null },
    });
    return { error: fail("The customer delivery code has expired. Request a new code.", 409, "DELIVERY_OTP_EXPIRED") };
  }
  if (challenge.attemptCount >= challenge.maxAttempts) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeOrderKey },
      data: { status: "LOCKED", activeOrderKey: null },
    });
    return { error: fail(TOO_MANY_REQUESTS_MESSAGE, 429, "DELIVERY_OTP_LOCKED") };
  }

  let collectionAmount;
  try {
    collectionAmount = normalizeOrderCollectionAmount(order, requestedCollectionAmount);
  } catch (error) {
    return { error };
  }
  if (normalizeAmount(challenge.collectionAmount) !== collectionAmount) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeOrderKey },
      data: { status: "SUPERSEDED", activeOrderKey: null },
    });
    return { error: fail("The order collection amount changed. Request a new customer code.", 409, "DELIVERY_OTP_AMOUNT_CHANGED") };
  }
  const deliveryAttemptRequestHash = deliveredItems
    ? hashDistributorDeliveryAttemptRequest({
        deliveredItems: normalizeDeliveredItems(deliveredItems),
        collectionAmount,
        paymentMethod: normalizedPaymentMethod,
      })
    : null;
  if ((challenge.deliveryAttemptRequestHash || null) !== deliveryAttemptRequestHash) {
    await tx.deliveryOtpChallenge.updateMany({
      where: { id: challenge.id, status: "PENDING", activeOrderKey },
      data: { status: "SUPERSEDED", activeOrderKey: null },
    });
    return { error: fail("The delivered quantities changed after the customer code was requested. Request a new code.", 409, "DELIVERY_ATTEMPT_CHANGED") };
  }

  const normalizedCode = String(code || "").trim();
  const secret = String(process.env.OTP_SERVER_SECRET || "");
  if (secret.length < 32) throw fail("Secure customer delivery verification is not configured.", 503, "DELIVERY_OTP_UNAVAILABLE");
  const expectedHash = buildCodeHash({
    code: normalizedCode,
    orderId: order.id,
    distributorId,
    collectionAmount,
    secret,
  });
  const expected = Buffer.from(challenge.codeHash, "hex");
  const actual = Buffer.from(expectedHash, "hex");
  const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  if (!matches) {
    const nextAttemptCount = challenge.attemptCount + 1;
    const locked = nextAttemptCount >= challenge.maxAttempts;
    const updated = await tx.deliveryOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        status: "PENDING",
        activeOrderKey,
        attemptCount: challenge.attemptCount,
        expiresAt: { gt: now },
      },
      data: {
        attemptCount: { increment: 1 },
        ...(locked ? { status: "LOCKED", activeOrderKey: null } : {}),
      },
    });
    return {
      error: updated.count === 1
        ? fail(locked ? TOO_MANY_REQUESTS_MESSAGE : "The customer delivery code is invalid.", locked ? 429 : 400, locked ? "DELIVERY_OTP_LOCKED" : "INVALID_DELIVERY_OTP")
        : fail("Delivery verification changed concurrently. Request a new code and retry.", 409, "DELIVERY_OTP_CONFLICT"),
    };
  }

  const verified = await tx.deliveryOtpChallenge.updateMany({
    where: {
      id: challenge.id,
      status: "PENDING",
      activeOrderKey,
      attemptCount: challenge.attemptCount,
      expiresAt: { gt: now },
      collectionAmount,
    },
    data: { status: "VERIFIED", verifiedAt: now, activeOrderKey: null },
  });
  if (verified.count !== 1) {
    return { error: fail("Delivery verification changed concurrently. Request a new code and retry.", 409, "DELIVERY_OTP_CONFLICT") };
  }
  return { verified: true, collectionAmount, paymentMethod: normalizedPaymentMethod, actorId };
};
