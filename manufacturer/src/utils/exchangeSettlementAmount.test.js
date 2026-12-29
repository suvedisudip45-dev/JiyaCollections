import assert from "node:assert/strict";
import test from "node:test";
import { getExchangeSettlementAmount } from "./exchangeSettlementAmount.js";

test("uses the Admin-approved exchange settlement override instead of the base difference", () => {
  assert.equal(getExchangeSettlementAmount({
    priceDifference: 3490,
    customerExchangeCharge: 250,
    customerSettlementAmountOverride: "250.00",
  }), 250);
});

test("preserves zero overrides and signed default settlements", () => {
  assert.equal(getExchangeSettlementAmount({
    priceDifference: 500,
    customerExchangeCharge: 250,
    customerSettlementAmountOverride: "0.00",
  }), 0);
  assert.equal(getExchangeSettlementAmount({
    priceDifference: -500,
    customerExchangeCharge: 50,
  }), -450);
});
