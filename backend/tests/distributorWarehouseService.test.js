import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCycleCountReview } from "../services/distributorWarehouseService.js";

test("cycle-count review requires a decision, reason, and idempotency key", () => {
  const review = normalizeCycleCountReview({
    decision: "approve",
    notes: "Count verified against shelf stock.",
    evidence: ["https://example.test/cycle-count.jpg"],
    idempotencyKey: "cycle-review-1",
  });
  assert.equal(review.decision, "APPROVE");
  assert.equal(review.evidence.length, 1);
  assert.match(review.requestHash, /^[a-f0-9]{64}$/);
  assert.throws(
    () => normalizeCycleCountReview({ decision: "APPROVE", notes: "ok", idempotencyKey: "cycle-review-2" }),
    /at least five characters/,
  );
  assert.throws(
    () => normalizeCycleCountReview({
      decision: "REJECT",
      notes: "Count is not reliable.",
      evidence: ["http://example.test/count.jpg"],
      idempotencyKey: "cycle-review-3",
    }),
    /HTTPS/,
  );
});
