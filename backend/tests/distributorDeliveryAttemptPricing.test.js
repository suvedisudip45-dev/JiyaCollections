import assert from "node:assert/strict";
import test from "node:test";
import { quoteDistributorDeliveryAttempt } from "../services/distributorDeliveryAttemptPricing.js";

const order = {
  id: "order-partial",
  amount: 270,
  deliveryFee: 30,
  items: [
    { productId: "shirt", size: "M", color: "Blue", quantity: 2, purchasedUnitPrice: 100 },
    { productId: "pants", size: "M", color: "Black", quantity: 2, purchasedUnitPrice: 50 },
  ],
};

test("delivery attempt pricing allocates accepted merchandise discounts and freight exactly across retries", () => {
  const first = quoteDistributorDeliveryAttempt({
    order,
    deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 1 }],
  });
  const second = quoteDistributorDeliveryAttempt({
    order,
    attempts: [{ deliveredItems: first.deliveredItems }],
    deliveredItems: [{ productId: "pants", size: "M", color: "Black", quantity: 2 }],
  });
  const last = quoteDistributorDeliveryAttempt({
    order,
    attempts: [
      { deliveredItems: first.deliveredItems },
      { deliveredItems: second.deliveredItems },
    ],
    deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 1 }],
  });

  assert.equal(first.merchandiseAmount.toFixed(2), "90.00");
  assert.equal(first.deliveryFeeAmount.toFixed(2), "7.50");
  assert.equal(second.merchandiseAmount.toFixed(2), "90.00");
  assert.equal(second.deliveryFeeAmount.toFixed(2), "15.00");
  assert.equal(last.merchandiseAmount.toFixed(2), "90.00");
  assert.equal(last.deliveryFeeAmount.toFixed(2), "7.50");
  assert.equal(last.complete, true);
  assert.equal(
    first.totalAmount.plus(second.totalAmount).plus(last.totalAmount).toFixed(2),
    "300.00",
  );
});

test("attempt pricing refuses over-delivery by SKU across attempts", () => {
  assert.throws(() => quoteDistributorDeliveryAttempt({
    order,
    attempts: [{
      deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 2 }],
    }],
    deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 1 }],
  }), { code: "INVALID_DELIVERY_ITEMS" });
});

test("multi-SKU partial billing fails closed when line-level accepted prices are unavailable", () => {
  assert.throws(() => quoteDistributorDeliveryAttempt({
    order: {
      id: "legacy-unpriced",
      amount: 100,
      deliveryFee: 0,
      items: [
        { productId: "shirt", size: "M", color: "Blue", quantity: 1 },
        { productId: "pants", size: "M", color: "Black", quantity: 1 },
      ],
    },
    deliveredItems: [{ productId: "shirt", size: "M", color: "Blue", quantity: 1 }],
  }), { code: "ORDER_PRICING_UNAVAILABLE" });
});
