import test from "node:test";
import assert from "node:assert/strict";
import { getOrderFinancialSummary } from "../src/utils/orderAmount.js";

test("receipt ignores a stale reward amount when the accepted total matches the loyalty discount", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 3363, quantity: 1 }],
    deliveryFee: 50,
    amount: 3310,
    loyaltyDiscount: 100,
    rewardApplied: { discountAmount: 3310 },
  });

  assert.equal(summary.itemsSubtotal, 3363);
  assert.deepEqual(summary.discountLines.map(({ amount }) => amount), [100]);
  assert.equal(summary.roundingAdjustment, -3);
  assert.equal(
    summary.itemsSubtotal + summary.deliveryFee -
      summary.discountLines.reduce((total, line) => total + line.amount, 0) +
      summary.roundingAdjustment,
    summary.finalPayable,
  );
});

test("receipt derives the discount from the pre-rounding snapshot when discount metadata is stale", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 3363, quantity: 1 }],
    deliveryFeeDecimal: "50.00",
    amountDecimal: "3310.00",
    rewardApplied: { source: "LOYALTY", discountAmount: 3310 },
    pricingSnapshot: {
      totals: {
        subtotal: "3363.00",
        deliveryFee: "50.00",
        orderDiscountTotal: "3310.00",
        preCommercialRoundingTotal: "3313.00",
        commercialRoundingAdjustment: "-3.00",
        finalPayableTotal: "3310.00",
      },
    },
  });

  assert.deepEqual(summary.discountLines.map(({ amount }) => amount), [100]);
  assert.equal(summary.roundingAdjustment, -3);
});

test("receipt adds distinct loyalty and marketing-card discounts instead of taking only the larger value", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 1000, quantity: 1 }],
    deliveryFee: 50,
    amount: 900,
    loyaltyDiscount: 100,
    rewardApplied: { source: "MARKETING_CARD", discountAmount: 50 },
  });

  assert.deepEqual(summary.discountLines.map(({ amount }) => amount), [100, 50]);
  assert.equal(summary.roundingAdjustment, 0);
});

test("receipt shows an unclassified net adjustment rather than an unreconciled reward amount", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 3363, quantity: 1 }],
    deliveryFee: 50,
    amount: 3310,
    rewardApplied: { discountAmount: 3310 },
  });

  assert.deepEqual(summary.discountLines.map(({ amount }) => amount), [103]);
  assert.equal(summary.discountLines[0].label, "Discount / rounding adjustment");
  assert.equal(summary.roundingAdjustment, 0);
});

test("receipt avoids guessing when legacy discount values are ambiguous after rounding", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 3363, quantity: 1 }],
    deliveryFee: 50,
    amount: 3310,
    loyaltyDiscount: 100,
    rewardApplied: { discountAmount: 105 },
  });

  assert.deepEqual(summary.discountLines.map(({ amount }) => amount), [103]);
  assert.equal(summary.discountLines[0].label, "Discount / rounding adjustment");
});

test("receipt keeps ordinary nearest-five rounding separate when there is no discount", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 3363, quantity: 1 }],
    deliveryFee: 50,
    amount: 3410,
  });

  assert.deepEqual(summary.discountLines, []);
  assert.equal(summary.roundingAdjustment, -3);
});

test("receipt keeps a large unclassified surcharge visible instead of calling it rounding", () => {
  const summary = getOrderFinancialSummary({
    items: [{ lineTotal: 1000, quantity: 1 }],
    amount: 1100,
  });

  assert.equal(summary.unclassifiedCharge, 100);
  assert.equal(summary.roundingAdjustment, 0);
});
