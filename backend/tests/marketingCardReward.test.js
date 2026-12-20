import test from "node:test";
import assert from "node:assert/strict";
import { calculateMarketingCardDiscount } from "../services/marketingCardReward.js";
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
