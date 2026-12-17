import assert from "node:assert/strict";
import test from "node:test";
import {
  getRewardProductTierItems,
  normalizeRewardProductTier,
  rewardProductTierMatches,
} from "../utils/rewardProductTier.js";

test("reward tiers normalize and reject unsupported values", () => {
  assert.deepEqual(normalizeRewardProductTier(undefined), { valid: true, tier: "ALL" });
  assert.deepEqual(normalizeRewardProductTier(" s "), { valid: true, tier: "S" });
  assert.equal(normalizeRewardProductTier("C").valid, false);
});

test("reward tier matching scopes discounts to the selected product lines", () => {
  const items = [
    { productTier: "S", lineTotal: 120 },
    { productTier: "A", lineTotal: 80 },
    { productTier: null, lineTotal: 40 },
  ];

  assert.deepEqual(getRewardProductTierItems(items, "S"), [items[0]]);
  assert.deepEqual(getRewardProductTierItems(items, "ALL"), items);
  assert.equal(rewardProductTierMatches(null, "B"), false);
});
