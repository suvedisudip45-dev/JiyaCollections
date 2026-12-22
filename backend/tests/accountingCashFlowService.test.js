import assert from "node:assert/strict";
import test from "node:test";
import { buildDirectCashFlowStatement } from "../services/accountingCashFlowService.js";

const journal = (id, transactionDate, entries, sourceId = id) => entries.map((entry) => ({
  journalEntryId: id,
  journalEntry: { id, sourceId, sourceType: "TEST", transactionDate: new Date(transactionDate) },
  account: { accountCode: entry.code, accountType: entry.type || "ASSET" },
  debit: String(entry.debit ?? "0"),
  credit: String(entry.credit ?? "0"),
}));

test("direct cash flow classifies actual manufacturer payout and reconciles cash", () => {
  const journalLines = [
    ...journal("opening", "2025-12-31T00:00:00.000Z", [
      { code: "1110", debit: 1000 },
      { code: "3100", type: "EQUITY", credit: 1000 },
    ]),
    ...journal("customer-payment", "2026-01-10T00:00:00.000Z", [
      { code: "1120", debit: 500 },
      { code: "1130", credit: 500 },
    ]),
    ...journal("manufacturer-payout", "2026-01-15T00:00:00.000Z", [
      { code: "2160", type: "LIABILITY", debit: 250 },
      { code: "1120", credit: 250 },
    ]),
    ...journal("asset-purchase", "2026-01-18T00:00:00.000Z", [
      { code: "1510", debit: 100 },
      { code: "1120", credit: 100 },
    ]),
    ...journal("loan-disbursement", "2026-01-20T00:00:00.000Z", [
      { code: "1120", debit: 200 },
      { code: "2510", type: "LIABILITY", credit: 200 },
    ]),
    ...journal("cash-transfer", "2026-01-22T00:00:00.000Z", [
      { code: "1110", debit: 50 },
      { code: "1120", credit: 50 },
    ]),
  ];

  const statement = buildDirectCashFlowStatement({
    journalLines,
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.cashReceivedFromCustomers, "500.00");
  assert.equal(statement.details.supplierPayments, "250.00");
  assert.equal(statement.operatingActivities, "250.00");
  assert.equal(statement.details.investingOutflows, "100.00");
  assert.equal(statement.investingActivities, "-100.00");
  assert.equal(statement.details.financingInflows, "200.00");
  assert.equal(statement.financingActivities, "200.00");
  assert.equal(statement.netCashFlow, "350.00");
  assert.equal(statement.beginningCash, "1000.00");
  assert.equal(statement.endingCash, "1350.00");
  assert.equal(statement.reconciliationDifference, "0.00");
  assert.equal(statement.isReconciled, true);
});

test("cash transfers between cash and bank are excluded from cash flows", () => {
  const statement = buildDirectCashFlowStatement({
    journalLines: journal("transfer", "2026-01-10T00:00:00.000Z", [
      { code: "1110", debit: 125 },
      { code: "1120", credit: 125 },
    ]),
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.netCashFlow, "0.00");
  assert.equal(statement.endingCash, "0.00");
  assert.equal(statement.isReconciled, true);
});

test("wallet payouts and gateway settlements reconcile across account 1180", () => {
  const journalLines = [
    ...journal("wallet-opening", "2025-12-31T00:00:00.000Z", [
      { code: "1180", debit: 400 },
      { code: "3100", type: "EQUITY", credit: 400 },
    ]),
    ...journal("wallet-payout", "2026-01-10T00:00:00.000Z", [
      { code: "2160", type: "LIABILITY", debit: 125 },
      { code: "1180", credit: 125 },
    ]),
    ...journal("gateway-settlement", "2026-01-12T00:00:00.000Z", [
      { code: "1120", debit: 75 },
      { code: "1180", credit: 75 },
    ]),
  ];

  const statement = buildDirectCashFlowStatement({
    journalLines,
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.supplierPayments, "125.00");
  assert.equal(statement.operatingActivities, "-125.00");
  assert.equal(statement.netCashFlow, "-125.00");
  assert.equal(statement.beginningCash, "400.00");
  assert.equal(statement.endingCash, "275.00");
  assert.equal(statement.reconciliationDifference, "0.00");
  assert.equal(statement.isReconciled, true);
  assert.deepEqual(statement.cashEquivalentAccountCodes, ["1110", "1120", "1180"]);
});

test("distributor COD collections and payable payouts use customer and supplier cash-flow details", () => {
  const journalLines = [
    ...journal("distributor-cod-collection", "2026-01-10T00:00:00.000Z", [
      { code: "1120", debit: "100.00" },
      { code: "1190", type: "ASSET", credit: "100.00" },
    ]),
    ...journal("distributor-payable-payout", "2026-01-11T00:00:00.000Z", [
      { code: "2190", type: "LIABILITY", debit: "40.00" },
      { code: "1120", credit: "40.00" },
    ]),
  ];

  const statement = buildDirectCashFlowStatement({
    journalLines,
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.cashReceivedFromCustomers, "100.00");
  assert.equal(statement.details.supplierPayments, "40.00");
  assert.equal(statement.details.otherOperatingInflows, "0.00");
  assert.equal(statement.details.otherOperatingOutflows, "0.00");
  assert.equal(statement.operatingActivities, "60.00");
  assert.equal(statement.netCashFlow, "60.00");
  assert.equal(statement.endingCash, "60.00");
  assert.equal(statement.reconciliationDifference, "0.00");
  assert.equal(statement.isReconciled, true);
});

test("customer refund payable payouts are not classified as supplier payments", () => {
  const statement = buildDirectCashFlowStatement({
    journalLines: journal("refund-payout", "2026-01-11T00:00:00.000Z", [
      { code: "2110", type: "LIABILITY", debit: "3100.00" },
      { code: "1120", credit: "3100.00" },
    ], "customer-refund-payable"),
    customerRefundPayableIds: ["customer-refund-payable"],
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.supplierPayments, "0.00");
  assert.equal(statement.details.customerRefundPayments, "3100.00");
  assert.equal(statement.details.otherOperatingOutflows, "0.00");
  assert.equal(statement.operatingActivities, "-3100.00");
  assert.equal(statement.reconciliationDifference, "0.00");
});

test("NCM COD remittances are reported as customer collections", () => {
  const statement = buildDirectCashFlowStatement({
    journalLines: journal("ncm-remittance", "2026-01-10T00:00:00.000Z", [
      { code: "1120", debit: "6140.00" },
      { code: "1170", debit: "39.00" },
      { code: "1170", credit: "6179.00" },
    ]),
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.cashReceivedFromCustomers, "6140.00");
  assert.equal(statement.details.otherOperatingInflows, "0.00");
  assert.equal(statement.operatingActivities, "6140.00");
  assert.equal(statement.endingCash, "6140.00");
  assert.equal(statement.reconciliationDifference, "0.00");
});

test("cash-flow Decimal allocation preserves a paisa residual at a HALF_EVEN boundary", () => {
  const statement = buildDirectCashFlowStatement({
    journalLines: journal("residual-cash-inflow", "2026-01-10T00:00:00.000Z", [
      { code: "1110", debit: "0.01" },
      { code: "6100", debit: "0.01" },
      { code: "4100", credit: "0.01" },
      { code: "2510", type: "EQUITY", credit: "0.01" },
    ]),
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  });

  assert.equal(statement.details.cashReceivedFromCustomers, "0.01");
  assert.equal(statement.details.financingInflows, "0.00");
  assert.equal(statement.netCashFlow, "0.01");
  assert.equal(statement.endingCash, "0.01");
  assert.equal(statement.reconciliationDifference, "0.00");
  assert.equal(statement.isReconciled, true);
});

test("cash-flow monetary inputs reject JavaScript Number values", () => {
  const journalLines = journal("unsafe-number", "2026-01-10T00:00:00.000Z", [
    { code: "1110", debit: 0.1 },
    { code: "1130", credit: 0.1 },
  ]);
  journalLines[0].debit = 0.1;

  assert.throws(() => buildDirectCashFlowStatement({
    journalLines,
    startDate: "2026-01-01T00:00:00.000Z",
    endDate: "2026-01-31T23:59:59.999Z",
  }), (error) => error.code === "INVALID_DECIMAL_INPUT");
});
