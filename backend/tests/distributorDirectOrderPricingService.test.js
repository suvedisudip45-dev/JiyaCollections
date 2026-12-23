import assert from "node:assert/strict";
import test from "node:test";
import { createOrderPricingSnapshotV3 } from "../services/checkoutPricingService.js";
import { resolveDistributorDirectSalePrice } from "../services/distributorDirectOrderPricingService.js";
import { resolveOrderLineFinancialValues } from "../services/orderLinePricingService.js";

test("distributor hub sale applies the admin product discount only when selected", () => {
  const selected = resolveDistributorDirectSalePrice({
    price: 2500,
    productDiscount: 12,
    applyProductDiscount: true,
  });
  assert.equal(selected.catalogUnitPrice, "2500");
  assert.equal(selected.productDiscountPercentage, "12");
  assert.equal(selected.appliedDiscountPercentage, "12");
  assert.equal(selected.productDiscountedUnitPrice, "2200");
  assert.equal(selected.effectiveUnitPrice, "2200");
  assert.equal(selected.discountSource, "PRODUCT");
  const snapshot = createOrderPricingSnapshotV3({
    lines: [{
      productId: "product-1",
      size: "M",
      color: "White",
      unitPrice: selected.effectiveUnitPrice,
      catalogUnitPrice: selected.catalogUnitPrice,
      quantity: "1",
      lineTotal: selected.effectiveUnitPrice,
      discountPercentage: selected.appliedDiscountPercentage,
      discountSource: selected.discountSource,
      discountSourceId: "product-1",
    }],
    subtotal: "2200",
    discountTotal: "0",
    preCommercialRoundingTotal: "2200",
    finalPayableTotal: "2200",
    source: "DISTRIBUTOR_DIRECT",
  });
  assert.equal(snapshot.lines[0].lineGross, "2500");
  assert.equal(snapshot.lines[0].lineDiscountTotal, "300");
  assert.equal(snapshot.lines[0].discountComponents[0].source, "PRODUCT");
  assert.equal(snapshot.totals.finalPayableTotal, "2200");
  const [returnableLine] = resolveOrderLineFinancialValues({
    items: [{
      productId: "product-1",
      size: "M",
      color: "White",
      quantity: 1,
      price: 2200,
      _pricingDecimal: { lineTotal: "2200" },
    }],
    locationPricingSnapshot: { pricingSnapshot: snapshot },
    loyaltyDiscount: 0,
  });
  assert.equal(returnableLine.returnableNetLineTotal, "2200");

  const skipped = resolveDistributorDirectSalePrice({
    price: 2500,
    productDiscount: 12,
    applyProductDiscount: false,
  });
  assert.equal(skipped.appliedDiscountPercentage, "0");
  assert.equal(skipped.effectiveUnitPrice, "2500");
  assert.equal(skipped.discountSource, "BASE");
});

test("distributor hub sale pricing rejects invalid product discount configuration and selection", () => {
  assert.throws(() => resolveDistributorDirectSalePrice({
    price: 2500,
    productDiscount: 101,
  }), { code: "INVALID_PRODUCT_DISCOUNT" });
  assert.throws(() => resolveDistributorDirectSalePrice({
    price: 2500,
    productDiscount: 12,
    applyProductDiscount: "true",
  }), { code: "INVALID_PRODUCT_DISCOUNT_SELECTION" });
});

test("selecting a zero-percent product discount leaves the catalog price unchanged", () => {
  const pricing = resolveDistributorDirectSalePrice({
    price: "100.50",
    productDiscount: 0,
    applyProductDiscount: true,
  });
  assert.equal(pricing.effectiveUnitPrice, "100.5");
  assert.equal(pricing.appliedDiscountPercentage, "0");
  assert.equal(pricing.discountSource, "BASE");
});
