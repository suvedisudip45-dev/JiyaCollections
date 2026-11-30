import assert from "node:assert/strict";
import test from "node:test";
import { calculatePrimaryShareIssuance } from "../services/shareIssuanceMath.js";

test("zero pre-money initial issuance allocates all shares to the sole investor", () => {
  const issuance = calculatePrimaryShareIssuance({
    preMoneyValuation: 0,
    investmentAmount: 2500000,
    totalPreShares: 0,
  });

  assert.deepEqual(issuance, {
    postMoneyValuation: 2500000,
    totalPreShares: 0,
    newSharesIssued: 100000,
    totalPostShares: 100000,
    sharePrice: 25,
    investorOwnershipPct: 100,
  });
});

test("zero pre-money is rejected when shareholder records already exist", () => {
  assert.throws(
    () => calculatePrimaryShareIssuance({
      preMoneyValuation: 0,
      investmentAmount: 2500000,
      totalPreShares: 100000,
      hasExistingPartners: true,
    }),
    (error) => error.statusCode === 400 && /no existing shareholders/.test(error.message),
  );
});

test("positive pre-money rounds retain the existing dilution calculation", () => {
  const issuance = calculatePrimaryShareIssuance({
    preMoneyValuation: 1000000,
    investmentAmount: 10000,
    totalPreShares: 1000,
  });

  assert.deepEqual(issuance, {
    postMoneyValuation: 1010000,
    totalPreShares: 1000,
    newSharesIssued: 10,
    totalPostShares: 1010,
    sharePrice: 1000,
    investorOwnershipPct: 0.99,
  });
});
