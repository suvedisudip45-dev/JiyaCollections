import assert from "node:assert/strict";
import test from "node:test";
import {
  allocateBenefitsForBatch,
  assertCampaignAcceptingCardDistribution,
  normalizeMarketingBenefitValue,
  normalizeBenefitAllocation,
  validateBenefitAllocationTotal,
} from "../services/marketingCardService.js";

test("campaign benefit allocation values are bounded and unambiguous", () => {
  assert.deepEqual(normalizeBenefitAllocation({ percentage: 10 }), { percentage: 10, quantity: 0 });
  assert.deepEqual(normalizeBenefitAllocation({ quantity: 20 }), { percentage: 0, quantity: 20 });
  assert.deepEqual(normalizeBenefitAllocation({ quantity: "", maxQuantity: 4 }), { percentage: 0, quantity: 4 });

  for (const invalid of [
    { percentage: -1 },
    { percentage: 101 },
    { percentage: 1.5 },
    { quantity: -1 },
    { quantity: 1.5 },
    { percentage: 10, quantity: 1 },
  ]) {
    assert.throws(() => normalizeBenefitAllocation(invalid));
  }
  assert.throws(
    () => validateBenefitAllocationTotal([{ percentage: 60 }, { percentage: 41 }]),
    /cannot exceed 100%/,
  );
});

test("marketing reward values reject unusable vouchers and discounts over 100 percent", () => {
  assert.equal(normalizeMarketingBenefitValue("DISCOUNT", 25), 25);
  assert.equal(normalizeMarketingBenefitValue("VOUCHER", 100), 100);
  assert.equal(normalizeMarketingBenefitValue("CUSTOM", 0), 0);
  assert.throws(() => normalizeMarketingBenefitValue("DISCOUNT", 0), /greater than zero/);
  assert.throws(() => normalizeMarketingBenefitValue("DISCOUNT", 101), /at most 100 percent/);
  assert.throws(() => normalizeMarketingBenefitValue("VOUCHER", 0), /greater than zero/);
  assert.throws(() => normalizeMarketingBenefitValue("GIFT", -1), /non-negative number/);
});

test("percentage allocations are cumulative across batches rather than rounded per batch", () => {
  const benefits = ["a", "b", "c", "d"].map((id) => ({
    id,
    status: "ACTIVE",
    percentage: 25,
    quantity: 0,
    assignedQuantity: 0,
  }));
  const totalAssignments = new Map(benefits.map(({ id }) => [id, 0]));
  let generatedQuantity = 0;

  for (let index = 0; index < 4; index += 1) {
    const result = allocateBenefitsForBatch({
      benefits,
      quantity: 1,
      generatedQuantity,
    });
    for (const [id, count] of result.assignedNow) {
      totalAssignments.set(id, totalAssignments.get(id) + count);
      benefits.find((benefit) => benefit.id === id).assignedQuantity += count;
    }
    generatedQuantity += 1;
  }

  assert.deepEqual([...totalAssignments.values()], [1, 1, 1, 1]);
});

test("campaign distribution is rejected after its end date", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.doesNotThrow(() => assertCampaignAcceptingCardDistribution({
    status: "ACTIVE",
    endsAt: new Date("2026-12-21T12:00:00.000Z"),
  }, now));
  assert.throws(
    () => assertCampaignAcceptingCardDistribution({
      status: "ACTIVE",
      endsAt: new Date("2026-12-19T12:00:00.000Z"),
    }, now),
    /past their end date/,
  );
  assert.throws(
    () => assertCampaignAcceptingCardDistribution({
      status: "ACTIVE",
      cardExpiresAt: new Date("2026-12-19T12:00:00.000Z"),
    }, now),
    /past their end date or card expiry/,
  );
});
