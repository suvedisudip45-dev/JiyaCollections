import test from "node:test";
import assert from "node:assert/strict";
import { calculateMarketingCardDiscount } from "../services/marketingCardReward.js";
import {
  claimCustomerReward,
  redeemClaimedMarketingReward,
} from "../services/marketingCardCustomerService.js";
import { isMarketingBenefitClaimable } from "../utils/marketingRewardExpiry.js";

test("percentage card discounts apply to the eligible item subtotal", () => {
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 20, 1000), 200);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 20, 100), 20);
});

test("percentage card discounts respect an optional maximum discount amount", () => {
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, 3000, 500), 300);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, 6000, 500), 500);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, 300, 500), 30);
});

test("fixed-value voucher discounts reduce only the item subtotal", () => {
  const itemSubtotal = 1200;
  const deliveryFee = 150;

  assert.equal(calculateMarketingCardDiscount("VOUCHER", 500, itemSubtotal), 500);
  assert.equal(itemSubtotal + deliveryFee - calculateMarketingCardDiscount("VOUCHER", 500, itemSubtotal), 850);
});

test("fixed-value vouchers are capped at the item subtotal", () => {
  assert.equal(calculateMarketingCardDiscount("VOUCHER", 500, 300), 300);
});

test("invalid reward values, percentages, and subtotals are rejected", () => {
  assert.equal(calculateMarketingCardDiscount("VOUCHER", 0, 1000), null);
  assert.equal(calculateMarketingCardDiscount("VOUCHER", Number.NaN, 1000), null);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 101, 1000), null);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, 1000, 0), null);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, 1000, Number.NaN), null);
  assert.equal(calculateMarketingCardDiscount("DISCOUNT", 10, -1), null);
  assert.equal(calculateMarketingCardDiscount("GIFT", 500, 1000), null);
});

test("legacy benefit expiry blocks new claims while null expiry remains allowed", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.equal(isMarketingBenefitClaimable({
    status: "ACTIVE",
    legacyExpiresAt: new Date("2026-12-20T12:00:00.001Z"),
  }, now), true);
  assert.equal(isMarketingBenefitClaimable({
    status: "ACTIVE",
    legacyExpiresAt: new Date("2026-12-20T11:59:59.999Z"),
  }, now), false);
  assert.equal(isMarketingBenefitClaimable({
    status: "ACTIVE",
    legacyExpiresAt: null,
  }, now), true);
});

test("claim retry does not report an expired reward as successfully claimed", async () => {
  const expiredAt = new Date(Date.now() - 1_000);
  const client = {
    $transaction: async (callback) => callback({
      marketingCard: {
        findUnique: async () => ({
          id: "card-1",
          physicalStatus: "AVAILABLE",
          exchangeLockRequestId: null,
          hasBenefit: true,
          benefit: { id: "benefit-1", benefitType: "DISCOUNT" },
          campaign: { isOwnStore: true },
          customerLinks: [{ customerId: "customer-1", status: "ACTIVE", activatedAt: new Date() }],
          events: [],
        }),
      },
      marketingBenefitRedemption: {
        findUnique: async () => ({
          status: "CLAIMED",
          claimedAt: new Date(Date.now() - 60_000),
          rewardExpiresAt: expiredAt,
        }),
      },
    }),
  };

  await assert.rejects(
    claimCustomerReward({ customerId: "customer-1", cardId: "card-1", client }),
    (error) => error.code === "MARKETING_CARD_REWARD_EXPIRED" && error.statusCode === 409,
  );
});

test("checkout redemption atomically enforces reward expiry", async () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  let updateArgs;
  const client = {
    marketingBenefitRedemption: {
      updateMany: async (args) => {
        updateArgs = args;
        return { count: 0 };
      },
      findUnique: async () => ({
        customerId: "customer-1",
        status: "CLAIMED",
        rewardExpiresAt: new Date(now.getTime() - 1),
      }),
    },
  };

  await assert.rejects(
    redeemClaimedMarketingReward({
      client,
      redemptionId: "redemption-1",
      customerId: "customer-1",
      now,
    }),
    (error) => error.code === "MARKETING_CARD_REWARD_EXPIRED" && error.status === 409,
  );
  assert.deepEqual(updateArgs.where.OR, [
    { rewardExpiresAt: null },
    { rewardExpiresAt: { gte: now } },
  ]);
  assert.equal(updateArgs.data.redeemedAt, now);
});
