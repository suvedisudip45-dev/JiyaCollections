import test from "node:test";
import assert from "node:assert/strict";
import { buildPartySubledgerReconciliation } from "../services/partySubledgerReconciliationService.js";

test("party subledger checks aggregate current document sources and keep partial coverage explicit", () => {
  const rows = buildPartySubledgerReconciliation({
    documentGroups: [
      { side: "RECEIVABLE", sourceType: "DIRECT_ORDER_RECEIVABLE", documentType: "INVOICE", _sum: { remainingAmount: "100.00" }, _count: { _all: 1 } },
      { side: "RECEIVABLE", sourceType: "COLLABORATION_FEE", documentType: "INVOICE", _sum: { remainingAmount: "30.00" }, _count: { _all: 1 } },
      { side: "RECEIVABLE", sourceType: "NCM_COD_SALE", documentType: "INVOICE", _sum: { remainingAmount: "1500.00" }, _count: { _all: 2 } },
      { side: "RECEIVABLE", sourceType: "DISTRIBUTOR_COD_SALE", documentType: "INVOICE", _sum: { remainingAmount: "75.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "MANUFACTURER_PRODUCTION", documentType: "BILL", _sum: { remainingAmount: "50.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "MANUFACTURER_DELIVERY_COGS", documentType: "BILL", _sum: { remainingAmount: "40.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "MANUFACTURER_LOGISTICS", documentType: "BILL", _sum: { remainingAmount: "5.00" }, _count: { _all: 1 } },
      { side: "RECEIVABLE", sourceType: "MANUFACTURER_DELIVERY_RETURN", documentType: "CREDIT_NOTE", _sum: { remainingAmount: "10.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "NCM_CARRIER_FEE", documentType: "BILL", _sum: { remainingAmount: "135.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_SERVICE_EARNING", documentType: "BILL", _sum: { remainingAmount: "250.00" }, _count: { _all: 3 } },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_TARGET_BONUS", documentType: "BILL", _sum: { remainingAmount: "20.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_CUSTOMER_REFUND", documentType: "BILL", _sum: { remainingAmount: "10.00" }, _count: { _all: 1 } },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL", documentType: "CREDIT_NOTE", _sum: { remainingAmount: "30.00" }, _count: { _all: 1 } },
    ],
    accounts: [
      { accountCode: "1130", currentBalance: "130.00" },
      { accountCode: "1170", currentBalance: "1500.00" },
      { accountCode: "1190", currentBalance: "75.00" },
      { accountCode: "2160", currentBalance: "85.00" },
      { accountCode: "2180", currentBalance: "130.00" },
      { accountCode: "2190", currentBalance: "250.00" },
    ],
  });

  assert.equal(rows.length, 6);
  assert.equal(rows.find((row) => row.controlAccountCode === "1130").subledgerTotal, "130.00");
  assert.equal(rows.find((row) => row.controlAccountCode === "1170").isSourceScopedMatch, true);
  assert.equal(rows.find((row) => row.controlAccountCode === "1190").variance, "0.00");
  assert.equal(rows.find((row) => row.controlAccountCode === "2160").subledgerTotal, "85.00");
  assert.equal(rows.find((row) => row.controlAccountCode === "2180").variance, "-5.00");
  assert.equal(rows.find((row) => row.controlAccountCode === "2190").subledgerTotal, "250.00");
  assert.equal(rows.find((row) => row.controlAccountCode === "2190").isSourceScopedMatch, true);
  assert.ok(rows.every((row) => row.isReconciled === null));
  assert.ok(rows.every((row) => row.coverageStatus === "SOURCE_SCOPED"));
});

test("party subledger checks report missing account or document balances as variances", () => {
  const ncmReceivable = buildPartySubledgerReconciliation({
    documentGroups: [
      { side: "RECEIVABLE", sourceType: "NCM_COD_SALE", _sum: { remainingAmount: "20.25" }, _count: { _all: 1 } },
    ],
  }).find((row) => row.controlAccountCode === "1170");

  assert.equal(ncmReceivable.glControlBalance, "0.00");
  assert.equal(ncmReceivable.subledgerTotal, "20.25");
  assert.equal(ncmReceivable.variance, "-20.25");
  assert.equal(ncmReceivable.accountExists, false);
  assert.equal(ncmReceivable.isSourceScopedMatch, false);
  assert.equal(ncmReceivable.isReconciled, null);
});
