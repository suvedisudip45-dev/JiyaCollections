import test from "node:test";
import assert from "node:assert/strict";
import { buildFulfillmentBenefits } from "../controllers/orderAssignmentController.js";
import { createOrderPricingSnapshotV3 } from "../services/checkoutPricingService.js";

test("fulfillment benefits use accepted snapshot discounts and preserve discount sources", () => {
  const pricingSnapshot = createOrderPricingSnapshotV3({
    lines: [{
      productId: "product-1",
      catalogUnitPrice: "100.00",
      unitPrice: "90.00",
      quantity: "1",
      lineTotal: "90.00",
      discountComponents: [{ source: "PRODUCT", amount: "10.00" }],
    }],
    subtotal: "90.00",
    discountTotal: "17.00",
    deliveryFee: "0.00",
    preCommercialRoundingTotal: "73.00",
    finalPayableTotal: "73.00",
    orderDiscountComponents: [
      { source: "LOYALTY", amount: "7.00" },
      { source: "MARKETING_CARD", amount: "10.00" },
    ],
  });

  const benefits = buildFulfillmentBenefits({
    locationPricingSnapshot: pricingSnapshot,
    rewardApplied: {},
  }, [{ productId: "product-1", originalUnitPrice: 999, purchasedUnitPrice: 1, quantity: 1 }]);

  assert.equal(benefits.productDiscountDecimal, "10");
  assert.equal(benefits.loyaltyDiscountDecimal, "7");
  assert.equal(benefits.marketingCardDiscountDecimal, "10");
  assert.equal(benefits.totalDiscountDecimal, "27");
});

test("legacy fulfillment benefits identify marketing-card rewards", () => {
  const benefits = buildFulfillmentBenefits({
    rewardApplied: { source: "MARKETING_CARD", discountAmount: "12.50" },
  }, [{ originalUnitPrice: "100", purchasedUnitPrice: "80", quantity: 1 }]);

  assert.equal(benefits.productDiscount, 20);
  assert.equal(benefits.loyaltyDiscount, 0);
  assert.equal(benefits.marketingCardDiscount, 12.5);
  assert.equal(benefits.totalDiscount, 32.5);
});
