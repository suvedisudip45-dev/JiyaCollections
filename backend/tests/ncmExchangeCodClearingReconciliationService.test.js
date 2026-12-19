import test from "node:test";
import assert from "node:assert/strict";
import { buildNcmExchangeCodClearingReconciliation } from "../services/ncmExchangeCodClearingReconciliationService.js";

test("NCM exchange COD clearing reconciliation matches documents and delivered sources", () => {
  const result = buildNcmExchangeCodClearingReconciliation({
    journalLines: [
      { account: { accountCode: "2186" }, credit: "200", debit: "0", journalEntry: { status: "POSTED" } },
    ],
    exchangeCodDocuments: [
      { status: "OPEN", remainingAmount: "200", sourceId: "EXCHANGE-1" },
    ],
    exchangeRequests: [
      { deliveryRoute: "NCM", replacementStatus: "DELIVERED", priceDifferenceCodAmount: "200" },
    ],
  });

  assert.equal(result.isReconciled, true);
  assert.equal(result.status, "MATCH");
});

test("NCM exchange COD clearing reconciliation reports mismatches", () => {
  const result = buildNcmExchangeCodClearingReconciliation({
    journalLines: [
      { account: { accountCode: "2186" }, credit: "200", debit: "0", journalEntry: { status: "POSTED" } },
    ],
    exchangeCodDocuments: [
      { status: "OPEN", remainingAmount: "150", sourceId: "EXCHANGE-1" },
    ],
    exchangeRequests: [
      { deliveryRoute: "NCM", replacementStatus: "DELIVERED", priceDifferenceCodAmount: "175" },
    ],
  });

  assert.equal(result.isReconciled, false);
  assert.equal(result.status, "REVIEW");
});
