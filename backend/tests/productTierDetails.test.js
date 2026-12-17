import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeProductPoints,
  normalizeProductTier,
} from "../utils/productTierDetails.js";
import {
  getStorefrontProductSelect,
  toStorefrontProduct,
} from "../utils/storefrontProductResponse.js";

test("normalizeProductTier accepts S, A, and B case-insensitively", () => {
  assert.deepEqual(normalizeProductTier("s"), { valid: true, tier: "S" });
  assert.deepEqual(normalizeProductTier(" A "), { valid: true, tier: "A" });
  assert.deepEqual(normalizeProductTier("B"), { valid: true, tier: "B" });
});

test("normalizeProductTier rejects unsupported values and permits unassigned legacy products", () => {
  assert.equal(normalizeProductTier("C").valid, false);
  assert.deepEqual(normalizeProductTier(""), { valid: true, tier: null });
});

test("normalizeProductPoints parses newline text and JSON arrays", () => {
  assert.deepEqual(normalizeProductPoints("Soft fabric\n\nEasy care", "Pros"), {
    valid: true,
    points: ["Soft fabric", "Easy care"],
  });
  assert.deepEqual(normalizeProductPoints('["Roomy fit","Warm lining"]', "Pros"), {
    valid: true,
    points: ["Roomy fit", "Warm lining"],
  });
});

test("normalizeProductPoints enforces entry count and length", () => {
  assert.equal(normalizeProductPoints(Array(13).fill("Point"), "Pros").valid, false);
  assert.equal(normalizeProductPoints(["x".repeat(181)], "Cons").valid, false);
});

test("storefront product responses include tier and garment notes with legacy-safe defaults", () => {
  const selection = getStorefrontProductSelect();
  assert.equal(selection.tier, true);
  assert.equal(selection.pros, true);
  assert.equal(selection.cons, true);
  assert.equal(selection.returnExchangeWindowDays, true);

  const product = toStorefrontProduct({
    id: "product-1",
    category: "[]",
    price: 100,
    image: [],
    tier: "S",
    pros: ["Soft fabric"],
    cons: ["Limited colors"],
    returnExchangeWindowDays: 30,
  });
  assert.equal(product.tier, "S");
  assert.deepEqual(product.pros, ["Soft fabric"]);
  assert.deepEqual(product.cons, ["Limited colors"]);
  assert.equal(product.returnExchangeWindowDays, 30);

  const legacyProduct = toStorefrontProduct({ id: "legacy", category: "[]" });
  assert.equal(legacyProduct.tier, null);
  assert.deepEqual(legacyProduct.pros, []);
  assert.deepEqual(legacyProduct.cons, []);
  assert.equal(legacyProduct.returnExchangeWindowDays, 7);
});
