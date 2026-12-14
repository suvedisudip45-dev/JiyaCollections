import test from "node:test";
import assert from "node:assert/strict";
import { calculateMarketingCardDiscount } from "../src/utils/marketingCardDiscount.js";

test("percentage card discounts never exceed their configured maximum", () => {
  assert.equal(calculateMarketingCardDiscount({
    benefitType: "DISCOUNT",
    value: 20,
    maxDiscountAmount: 500,
  }, 2744), 500);
});

test("percentage card discounts retain their calculated value below the maximum", () => {
  assert.equal(calculateMarketingCardDiscount({
    benefitType: "DISCOUNT",
    value: 20,
    maxDiscountAmount: 500,
  }, 1000), 200);
});

test("fixed-value vouchers remain capped at the item subtotal", () => {
  assert.equal(calculateMarketingCardDiscount({
    benefitType: "VOUCHER",
    value: 500,
  }, 300), 300);
});
