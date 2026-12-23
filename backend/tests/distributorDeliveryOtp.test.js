import assert from "node:assert/strict";
import test from "node:test";
import { decryptNotificationText } from "../utils/secureNotificationPayload.js";
import {
  formatCollectionAmount,
  issueDistributorDeliveryOtp,
  issueDistributorExchangeDeliveryOtp,
  verifyDistributorDeliveryOtp,
  verifyDistributorExchangeDeliveryOtp,
} from "../services/distributorDeliveryOtpService.js";
import { createOrderPricingSnapshot } from "../services/checkoutPricingService.js";

const secret = "delivery-otp-test-secret-with-at-least-32-characters";
const notificationConfig = {
  enabled: true,
  sms: { enabled: true },
  email: { enabled: false },
  retry: { maxAttempts: 5 },
};

const createHarness = ({ activeChallenge = null, order = null, exchangeRequest = null } = {}) => {
  const state = {
    challenge: activeChallenge,
    notification: null,
    events: [],
    outbox: [],
    prepaidAmount: 0,
  };
  const tx = {
    orderAssignment: {
      findFirst: async () => ({
        id: "assignment-1",
        orderId: "order-1",
        distributorId: "distributor-1",
        deliveryType: "SELF_DELIVERY",
        status: "on_the_way",
      }),
    },
    orderExchangeRequest: {
      findFirst: async () => exchangeRequest,
    },
    deliveryOrder: { findUnique: async () => null },
    order: {
      findUnique: async () => order || ({
        id: "order-1",
        amount: 1500,
        deliveryFee: 100,
        payment: false,
        paymentMethod: "COD",
        address: { phone: "9800000000" },
      }),
    },
    orderAdminPaymentReceipt: {
      aggregate: async () => ({ _sum: { amount: state.prepaidAmount } }),
    },
    deliveryOtpChallenge: {
      findUnique: async () => state.challenge,
      create: async ({ data }) => {
        state.challenge = { ...data };
        return state.challenge;
      },
      update: async ({ data }) => {
        Object.assign(state.challenge, data);
        return state.challenge;
      },
      updateMany: async ({ where, data }) => {
        if (
          !state.challenge ||
          state.challenge.id !== where.id ||
          state.challenge.status !== where.status ||
          (where.activeOrderKey !== undefined && state.challenge.activeOrderKey !== where.activeOrderKey) ||
          (where.activeExchangeKey !== undefined && state.challenge.activeExchangeKey !== where.activeExchangeKey) ||
          (where.attemptCount !== undefined && state.challenge.attemptCount !== where.attemptCount)
        ) return { count: 0 };
        if (data.attemptCount?.increment) state.challenge.attemptCount += data.attemptCount.increment;
        if (data.status) state.challenge.status = data.status;
        if ("activeOrderKey" in data) state.challenge.activeOrderKey = data.activeOrderKey;
        if ("activeExchangeKey" in data) state.challenge.activeExchangeKey = data.activeExchangeKey;
        if (data.verifiedAt) state.challenge.verifiedAt = data.verifiedAt;
        return { count: 1 };
      },
    },
    notification: {
      findUnique: async () => null,
      create: async ({ data }) => {
        state.notification = { ...data, id: "notification-1", status: "PENDING" };
        return state.notification;
      },
    },
    notificationEvent: {
      create: async ({ data }) => {
        state.events.push(data);
        return data;
      },
    },
    notificationOutbox: {
      create: async ({ data }) => {
        state.outbox.push(data);
        return data;
      },
    },
  };
  const client = {
    $transaction: async (callback) => callback(tx),
  };
  return { state, tx, client };
};

test("COD collection amount uses NPR HALF_EVEN Decimal rounding and rejects invalid values", () => {
  assert.equal(formatCollectionAmount({ amount: "10.105", deliveryFee: "0" }), "10.10");
  assert.equal(formatCollectionAmount({ amount: "10.115", deliveryFee: "0" }), "10.12");
  assert.equal(formatCollectionAmount({ amount: "10.10", deliveryFee: "0.05" }), "10.15");
  assert.throws(
    () => formatCollectionAmount({ amount: "not-an-amount", deliveryFee: "0" }),
    { code: "INVALID_COLLECTION_AMOUNT" },
  );
  assert.throws(
    () => formatCollectionAmount({ amount: "-1", deliveryFee: "0" }),
    { code: "INVALID_COLLECTION_AMOUNT" },
  );
});

test("COD collection uses the accepted total without adding its delivery fee twice", () => {
  const locationPricingSnapshot = createOrderPricingSnapshot({
    lines: [{
      productId: "product-1",
      size: "M",
      color: "Black",
      unitPrice: "1000",
      quantity: "1",
      lineTotal: "1000",
    }],
    subtotal: "1000",
    discountTotal: "20",
    deliveryFee: "100",
    preCommercialRoundingTotal: "1080",
    finalPayableTotal: "1080",
  });

  assert.equal(formatCollectionAmount({
    amount: "1080",
    deliveryFee: "100",
    locationPricingSnapshot,
  }), "1080.00");
});

test("delivery OTP issues an encrypted SMS challenge bound to the distributor and COD amount", async () => {
  const previousSecret = process.env.OTP_SERVER_SECRET;
  process.env.OTP_SERVER_SECRET = secret;
  try {
    const harness = createHarness();
    const result = await issueDistributorDeliveryOtp({
      distributorId: "distributor-1",
      orderId: "order-1",
      client: harness.client,
      env: { SELF_DELIVERY_OTP_ENABLED: "true" },
      notificationConfig,
      otpConfig: { length: 6, expiryMinutes: 5 },
      otpGenerator: (length) => {
        assert.equal(length, 6);
        return "654321";
      },
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    test("self-delivery OTP uses remaining COD after verified Admin installments", async () => {
      const previousSecret = process.env.OTP_SERVER_SECRET;
      process.env.OTP_SERVER_SECRET = secret;
      try {
        const harness = createHarness();
        harness.state.prepaidAmount = 200;
        const result = await issueDistributorDeliveryOtp({
          distributorId: "distributor-1",
          orderId: "order-1",
          client: harness.client,
          env: { SELF_DELIVERY_OTP_ENABLED: "true" },
          notificationConfig,
          otpConfig: { length: 6, expiryMinutes: 5 },
          otpGenerator: () => "654321",
          now: new Date("2026-01-01T00:00:00.000Z"),
        });

        assert.equal(result.expectedCollectionAmount, "1400.00");
        assert.equal(harness.state.challenge.collectionAmount, "1400.00");
      } finally {
        if (previousSecret === undefined) delete process.env.OTP_SERVER_SECRET;
        else process.env.OTP_SERVER_SECRET = previousSecret;
      }
    });

    assert.equal(result.success, true);
    assert.equal(result.expiresInSeconds, 300);
    assert.equal(harness.state.challenge.collectionAmount, "1600.00");
    assert.equal(harness.state.challenge.status, "PENDING");
    assert.equal(harness.state.challenge.activeOrderKey, "order-1:ACTIVE");
    assert.equal(harness.state.notification.notificationType, "DISTRIBUTOR_DELIVERY_OTP");
    assert.equal(harness.state.events[0].eventType, "CREATED");
    assert.equal(harness.state.outbox[0].routingKey, "notification.sms");

    const message = decryptNotificationText(harness.state.notification.payload.secureContent, secret);
    const code = message.match(/\b\d{6}\b/)?.[0];
    assert.equal(code, "654321");
    assert.doesNotMatch(JSON.stringify(harness.state.notification.payload), new RegExp(code));

    const verified = await verifyDistributorDeliveryOtp({
      tx: harness.tx,
      distributorId: "distributor-1",
      order: { id: "order-1", amount: 1500, deliveryFee: 100 },
      code,
      paymentMethod: "cash",
      env: { SELF_DELIVERY_OTP_ENABLED: "true" },
      now: new Date("2026-01-01T00:01:00.000Z"),
    });
    assert.equal(verified.verified, true);
    assert.equal(verified.paymentMethod, "CASH");
    assert.equal(harness.state.challenge.status, "VERIFIED");
    assert.equal(harness.state.challenge.activeOrderKey, null);
  } finally {
    if (previousSecret === undefined) delete process.env.OTP_SERVER_SECRET;
    else process.env.OTP_SERVER_SECRET = previousSecret;
  }
});

test("delivery OTP is invalidated when attempt quantities change after code issuance", async () => {
  const previousSecret = process.env.OTP_SERVER_SECRET;
  process.env.OTP_SERVER_SECRET = secret;
  try {
    const order = {
      id: "order-1",
      amount: 200,
      deliveryFee: 0,
      payment: false,
      paymentMethod: "COD",
      address: { phone: "9800000000" },
      items: [
        { productId: "product-1", size: "M", color: "Black", quantity: 1, price: 100 },
        { productId: "product-2", size: "L", color: "White", quantity: 1, price: 100 },
      ],
    };
    const harness = createHarness({ order });
    const selectedItems = [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }];
    await issueDistributorDeliveryOtp({
      distributorId: "distributor-1",
      orderId: "order-1",
      deliveredItems: selectedItems,
      client: harness.client,
      env: { SELF_DELIVERY_OTP_ENABLED: "true" },
      notificationConfig,
      otpConfig: { length: 6, expiryMinutes: 5 },
      otpGenerator: () => "654321",
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    const result = await verifyDistributorDeliveryOtp({
      tx: harness.tx,
      distributorId: "distributor-1",
      order,
      deliveredItems: [{ productId: "product-2", size: "L", color: "White", quantity: 1 }],
      collectionAmount: "100.00",
      code: "654321",
      paymentMethod: "CASH",
      env: { SELF_DELIVERY_OTP_ENABLED: "true" },
      now: new Date("2026-01-01T00:01:00.000Z"),
    });

    assert.equal(result.error.code, "DELIVERY_ATTEMPT_CHANGED");
    assert.equal(harness.state.challenge.status, "SUPERSEDED");
  } finally {
    if (previousSecret === undefined) delete process.env.OTP_SERVER_SECRET;
    else process.env.OTP_SERVER_SECRET = previousSecret;
  }
});

test("delivery OTP falls back to distributor collection confirmation when SMS is disabled", async () => {
  const harness = createHarness();
  const result = await issueDistributorDeliveryOtp({
    distributorId: "distributor-1",
    orderId: "order-1",
    client: harness.client,
    notificationConfig: {
      enabled: true,
      sms: { enabled: false },
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.otpRequired, false);
  assert.match(result.message, /Confirm customer collection/);
  assert.equal(harness.state.challenge, null);
  assert.equal(harness.state.notification, null);
});

test("SELF_DELIVERY_OTP_ENABLED=false bypasses issuance and rejects pending OTPs", async () => {
  const env = { SELF_DELIVERY_OTP_ENABLED: "false" };
  const harness = createHarness({
    activeChallenge: {
      id: "challenge-1",
      distributorId: "distributor-1",
      status: "PENDING",
      activeOrderKey: "order-1:ACTIVE",
      collectionAmount: "1600.00",
      codeHash: "0".repeat(64),
      attemptCount: 0,
      maxAttempts: 5,
      expiresAt: new Date("2026-01-01T00:05:00.000Z"),
    },
  });
  const issueResult = await issueDistributorDeliveryOtp({
    distributorId: "distributor-1",
    orderId: "order-1",
    client: harness.client,
    env,
    notificationConfig,
  });
  const verification = await verifyDistributorDeliveryOtp({
    tx: harness.tx,
    distributorId: "distributor-1",
    order: { id: "order-1", amount: 1500, deliveryFee: 100 },
    code: "123456",
    env,
  });

  assert.equal(issueResult.otpRequired, false);
  assert.equal(verification.error.code, "DELIVERY_OTP_DISABLED");
  assert.equal(harness.state.challenge.status, "PENDING");
});

test("failed delivery OTP attempts are committed and become locked at the limit", async () => {
  const previousSecret = process.env.OTP_SERVER_SECRET;
  process.env.OTP_SERVER_SECRET = secret;
  try {
    const harness = createHarness({
      activeChallenge: {
        id: "challenge-1",
        distributorId: "distributor-1",
        status: "PENDING",
        activeOrderKey: "order-1:ACTIVE",
        collectionAmount: "1600.00",
        codeHash: "0".repeat(64),
        attemptCount: 4,
        maxAttempts: 5,
        expiresAt: new Date("2026-01-01T00:05:00.000Z"),
      },
    });
    const result = await verifyDistributorDeliveryOtp({
      tx: harness.tx,
      distributorId: "distributor-1",
      order: { id: "order-1", amount: 1500, deliveryFee: 100 },
      code: "111111",
      env: { SELF_DELIVERY_OTP_ENABLED: "true" },
      now: new Date("2026-01-01T00:01:00.000Z"),
    });
    assert.equal(result.error.code, "DELIVERY_OTP_LOCKED");
    assert.equal(result.error.message, "Too many requests. Please try again in a while.");
    assert.equal(harness.state.challenge.attemptCount, 5);
    assert.equal(harness.state.challenge.status, "LOCKED");
    assert.equal(harness.state.challenge.activeOrderKey, null);
  } finally {
    if (previousSecret === undefined) delete process.env.OTP_SERVER_SECRET;
    else process.env.OTP_SERVER_SECRET = previousSecret;
  }
});

test("exchange handoff OTP is encrypted, exchange-scoped, and consumed for delivery verification", async () => {
  const exchangeRequest = {
    id: "exchange-1",
    orderId: "order-1",
    distributorId: "distributor-1",
    customerPhone: "9800000000",
    status: "IN_PROGRESS",
    replacementStatus: "DISPATCHED",
    replacementStockConsumedAt: new Date("2026-01-01T00:00:00.000Z"),
    replacementDeliveredAt: null,
    completedAt: null,
  };
  const harness = createHarness({ exchangeRequest });
  const env = { SELF_DELIVERY_OTP_ENABLED: "false", OTP_SERVER_SECRET: secret };
  const now = new Date("2026-01-01T00:00:00.000Z");
  const result = await issueDistributorExchangeDeliveryOtp({
    exchangeRequestId: exchangeRequest.id,
    distributorId: "distributor-1",
    client: harness.client,
    env,
    notificationConfig,
    otpConfig: { length: 6, expiryMinutes: 5 },
    otpGenerator: () => "654321",
    now,
  });

  assert.equal(result.codeLength, 6);
  assert.equal(harness.state.challenge.exchangeRequestId, exchangeRequest.id);
  assert.equal(harness.state.challenge.activeExchangeKey, "exchange-1:ACTIVE");
  assert.equal(harness.state.notification.notificationType, "DISTRIBUTOR_DELIVERY_OTP");
  const message = decryptNotificationText(harness.state.notification.payload.secureContent, secret);
  assert.match(message, /654321/);
  assert.doesNotMatch(JSON.stringify(harness.state.notification.payload), /654321/);

  const verified = await verifyDistributorExchangeDeliveryOtp({
    tx: harness.tx,
    exchangeRequest,
    distributorId: "distributor-1",
    code: "654321",
    env,
    now: new Date("2026-01-01T00:01:00.000Z"),
  });
  assert.equal(verified.verified, true);
  assert.equal(harness.state.challenge.status, "VERIFIED");
  assert.equal(harness.state.challenge.activeExchangeKey, null);
});

test("exchange handoff OTP fails closed when secure SMS is unavailable and rejects another exchange's code", async () => {
  const exchangeRequest = {
    id: "exchange-1",
    orderId: "order-1",
    distributorId: "distributor-1",
    customerPhone: "9800000000",
    status: "IN_PROGRESS",
    replacementStatus: "DISPATCHED",
    replacementStockConsumedAt: new Date("2026-01-01T00:00:00.000Z"),
    replacementDeliveredAt: null,
    completedAt: null,
  };
  const harness = createHarness({
    exchangeRequest,
    activeChallenge: {
      id: "exchange-challenge",
      exchangeRequestId: exchangeRequest.id,
      orderId: exchangeRequest.orderId,
      distributorId: exchangeRequest.distributorId,
      status: "PENDING",
      activeExchangeKey: "exchange-1:ACTIVE",
      codeHash: "0".repeat(64),
      attemptCount: 0,
      maxAttempts: 5,
      expiresAt: new Date("2026-01-01T00:05:00.000Z"),
    },
  });
  await assert.rejects(issueDistributorExchangeDeliveryOtp({
    exchangeRequestId: exchangeRequest.id,
    distributorId: "distributor-1",
    client: harness.client,
    env: { OTP_SERVER_SECRET: secret },
    notificationConfig: { enabled: false, sms: { enabled: false } },
    otpConfig: { length: 6, expiryMinutes: 5 },
  }), { code: "EXCHANGE_OTP_UNAVAILABLE" });

  const verification = await verifyDistributorExchangeDeliveryOtp({
    tx: harness.tx,
    exchangeRequest: { ...exchangeRequest, id: "exchange-other" },
    distributorId: "distributor-1",
    code: "654321",
    env: { OTP_SERVER_SECRET: secret, SELF_DELIVERY_OTP_ENABLED: "false" },
    now: new Date("2026-01-01T00:01:00.000Z"),
  });
  assert.equal(verification.error.code, "EXCHANGE_OTP_REQUIRED");
});

test("exchange handoff OTP expires and locks after the configured number of attempts", async () => {
  const exchangeRequest = {
    id: "exchange-1",
    orderId: "order-1",
    distributorId: "distributor-1",
  };
  const env = { OTP_SERVER_SECRET: secret, SELF_DELIVERY_OTP_ENABLED: "false" };
  const now = new Date("2026-01-01T00:01:00.000Z");
  const expiredHarness = createHarness({
    activeChallenge: {
      id: "expired-exchange-challenge",
      exchangeRequestId: exchangeRequest.id,
      orderId: exchangeRequest.orderId,
      distributorId: exchangeRequest.distributorId,
      status: "PENDING",
      activeExchangeKey: "exchange-1:ACTIVE",
      codeHash: "0".repeat(64),
      attemptCount: 0,
      maxAttempts: 5,
      expiresAt: new Date("2026-01-01T00:00:00.000Z"),
    },
  });
  const expired = await verifyDistributorExchangeDeliveryOtp({
    tx: expiredHarness.tx,
    exchangeRequest,
    distributorId: "distributor-1",
    code: "123456",
    env,
    now,
  });
  assert.equal(expired.error.code, "EXCHANGE_OTP_EXPIRED");
  assert.equal(expiredHarness.state.challenge.status, "EXPIRED");

  const lockedHarness = createHarness({
    activeChallenge: {
      id: "maxed-exchange-challenge",
      exchangeRequestId: exchangeRequest.id,
      orderId: exchangeRequest.orderId,
      distributorId: exchangeRequest.distributorId,
      status: "PENDING",
      activeExchangeKey: "exchange-1:ACTIVE",
      codeHash: "0".repeat(64),
      attemptCount: 4,
      maxAttempts: 5,
      expiresAt: new Date("2026-01-01T00:05:00.000Z"),
    },
  });
  const locked = await verifyDistributorExchangeDeliveryOtp({
    tx: lockedHarness.tx,
    exchangeRequest,
    distributorId: "distributor-1",
    code: "123456",
    env,
    now,
  });
  assert.equal(locked.error.code, "EXCHANGE_OTP_LOCKED");
  assert.equal(lockedHarness.state.challenge.attemptCount, 5);
  assert.equal(lockedHarness.state.challenge.activeExchangeKey, null);
});
