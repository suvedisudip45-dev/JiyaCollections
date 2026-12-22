import test from "node:test";
import assert from "node:assert/strict";
import { formatMarketingCardTimeLeft } from "../src/utils/marketingCardExpiry.js";

test("marketing card countdown accepts API date strings", () => {
  const now = Date.parse("2026-12-22T00:00:00.000Z");
  assert.equal(
    formatMarketingCardTimeLeft("2026-12-23T01:30:00.000Z", now),
    "1d 1h left",
  );
});

test("marketing card countdown accepts Date objects and handles invalid dates", () => {
  const now = Date.parse("2026-12-22T00:00:00.000Z");
  assert.equal(
    formatMarketingCardTimeLeft(new Date("2026-12-22T01:30:00.000Z"), now),
    "1h 30m left",
  );
  assert.equal(formatMarketingCardTimeLeft("not-a-date", now), "Expiry unavailable");
});
