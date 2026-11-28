import test from "node:test";
import assert from "node:assert/strict";
import { parseProductVariants } from "../utils/productVariants.js";

test("requires at least one configured product variety", () => {
  for (const input of [undefined, [], "[]", "not-json"]) {
    const result = parseProductVariants(input);
    assert.equal(result.valid, false);
  }
});

test("rejects varieties without both a size and color", () => {
  for (const input of [
    [{ size: "M" }],
    [{ color: "Navy" }],
    [{ size: " ", color: "Navy" }],
    [{ size: "M", color: " " }],
  ]) {
    const result = parseProductVariants(input);
    assert.equal(result.valid, false);
    assert.equal(result.code, "PRODUCT_VARIANTS_INCOMPLETE");
  }
});

test("trims and retains explicitly configured size and color variants", () => {
  const result = parseProductVariants('[{"size":" M ","color":" Navy ","quantity":2}]');

  assert.equal(result.valid, true);
  assert.deepEqual(result.variants, [{ size: "M", color: "Navy", quantity: 2 }]);
});
