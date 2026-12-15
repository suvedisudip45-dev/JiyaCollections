import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDistributorReturnInventoryAccountingLines,
  buildCustomerReturnAccountingLines,
  resolveCustomerReturnTreasuryGlAccountId,
} from "../services/accountingPostingEngine.js";

const baseReturn = {
  returnId: "return-123456",
  customerName: "Customer",
  totalRefund: 113,
  vat: 13,
  isPayable: false,
  refundMethod: "CASH",
};

test("customer return GL credit uses the selected treasury GL account", () => {
  const lines = buildCustomerReturnAccountingLines({
    ...baseReturn,
    treasuryGlAccountId: "selected-gl-account",
  });

  assert.equal(lines[2].accountId, "selected-gl-account");
  assert.equal("accountCode" in lines[2], false);
});

test("exchange-to-return GL lines balance across customer and distributor settlement parties", () => {
  const scenarios = [
    {
      customerRefundPayableAmount: 150,
      distributorCollectionReceivableAmount: 50,
    },
    {
      customerRefundPayableAmount: 60,
      distributorRefundPayableAmount: 40,
    },
    {
      customerRefundPayableAmount: 0,
      customerReceivableAmount: 50,
      distributorRefundPayableAmount: 150,
    },
  ];

  for (const settlement of scenarios) {
    const lines = buildCustomerReturnAccountingLines({
      ...baseReturn,
      totalRefund: 100,
      vat: 0,
      isPayable: true,
      customerId: "customer-1",
      distributorPartyId: "distributor-party-1",
      distributorName: "Distributor",
      ...settlement,
    });
    const totalDebit = lines.reduce((total, line) => total + Number(line.debit || 0), 0);
    const totalCredit = lines.reduce((total, line) => total + Number(line.credit || 0), 0);

    assert.equal(totalDebit, totalCredit);
    if (settlement.customerReceivableAmount) {
      assert.equal(lines.find((line) => line.accountCode === "1130")?.customerId, "customer-1");
    }
    if (settlement.distributorCollectionReceivableAmount) {
      assert.equal(lines.find((line) => line.accountCode === "1190")?.accountingPartyId, "distributor-party-1");
    }
    if (settlement.distributorRefundPayableAmount) {
      assert.equal(lines.find((line) => line.accountCode === "2190")?.accountingPartyId, "distributor-party-1");
    }
  }
});

test("exchange cancellation reversals balance with no product refund", () => {
  const scenarios = [
    { customerRefundPayableAmount: 100, distributorCollectionReceivableAmount: 100 },
    { customerReceivableAmount: 100, distributorRefundPayableAmount: 100 },
  ];

  for (const settlement of scenarios) {
    const lines = buildCustomerReturnAccountingLines({
      ...baseReturn,
      totalRefund: 0,
      vat: 0,
      isPayable: true,
      customerId: "customer-1",
      distributorPartyId: "distributor-party-1",
      distributorName: "Distributor",
      ...settlement,
    });
    const totalDebit = lines.reduce((total, line) => total + Number(line.debit || 0), 0);
    const totalCredit = lines.reduce((total, line) => total + Number(line.credit || 0), 0);

    assert.equal(totalDebit, totalCredit);
    assert.ok(lines.length >= 2);
  }
});

test("NCM return refund variances use pickup COD and post to receivable or suspense", () => {
  const scenarios = [
    {
      totalRefund: 100,
      ncmReturnPickupCodCharge: "-120",
      expectedReceivableDebit: 20,
      expectedReceivableCredit: 120,
      expectedSuspenseCredit: 0,
    },
    {
      totalRefund: 120,
      ncmReturnPickupCodCharge: "100",
      expectedReceivableDebit: 0,
      expectedReceivableCredit: 100,
      expectedSuspenseCredit: 20,
    },
    {
      totalRefund: 100,
      ncmReturnPickupCodCharge: "100",
      expectedReceivableDebit: 0,
      expectedReceivableCredit: 100,
      expectedSuspenseCredit: 0,
    },
  ];

  for (const scenario of scenarios) {
    const lines = buildCustomerReturnAccountingLines({
      ...baseReturn,
      ...scenario,
      vat: 0,
      refundMethod: "NCM",
      ncmPartyId: "ncm-party",
    });
    const receivableLines = lines.filter((line) => line.mappingKey === "NCM_COD_RECEIVABLE");
    const suspenseLine = lines.find((line) => line.mappingKey === "NCM_REMITTANCE_VARIANCE_PAYABLE");

    assert.equal(receivableLines.reduce((total, line) => total + Number(line.debit || 0), 0), scenario.expectedReceivableDebit);
    assert.equal(receivableLines.reduce((total, line) => total + Number(line.credit || 0), 0), scenario.expectedReceivableCredit);
    assert.equal(Number(suspenseLine?.credit || 0), scenario.expectedSuspenseCredit);
    assert.ok(receivableLines.every((line) => line.accountingPartyId === "ncm-party"));
    if (suspenseLine) assert.equal(suspenseLine.accountingPartyId, "ncm-party");
    assert.equal(
      lines.reduce((total, line) => total + Number(line.debit || 0), 0),
      lines.reduce((total, line) => total + Number(line.credit || 0), 0),
    );
  }
});

test("customer return resolves the selected treasury record to its linked GL account", async () => {
  let queriedId;
  const treasuryGlAccountId = await resolveCustomerReturnTreasuryGlAccountId({
    financialAccount: {
      findUnique: async ({ where }) => {
        queriedId = where.id;
        return { accountId: "selected-gl-account" };
      },
    },
  }, "selected-treasury-account");

  assert.equal(queriedId, "selected-treasury-account");
  assert.equal(treasuryGlAccountId, "selected-gl-account");

  await assert.rejects(
    resolveCustomerReturnTreasuryGlAccountId({
      financialAccount: { findUnique: async () => ({}) },
    }, "unlinked-treasury-account"),
    /not linked to a General Ledger account/,
  );
});

test("customer return only reverses inventory and COGS for a positive costed restock", () => {
  const costedLines = buildCustomerReturnAccountingLines({
    ...baseReturn,
    restockedInventoryCost: 25,
  });
  assert.deepEqual(costedLines.slice(-2).map(({ accountCode, debit, credit }) => ({ accountCode, debit, credit })), [
    { accountCode: "1140", debit: 25, credit: 0 },
    { accountCode: "5100", debit: 0, credit: 25 },
  ]);

  for (const restockedInventoryCost of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const lines = buildCustomerReturnAccountingLines({ ...baseReturn, restockedInventoryCost });
    assert.equal(lines.some(({ accountCode }) => ["1140", "5100"].includes(accountCode)), false);
  }
});

test("zero-refund return still records a costed inventory adjustment", () => {
  const lines = buildCustomerReturnAccountingLines({
    ...baseReturn,
    totalRefund: 0,
    vat: 0,
    restockedInventoryCost: 25,
  });

  assert.deepEqual(lines.slice(-2).map(({ accountCode, debit, credit }) => ({ accountCode, debit, credit })), [
    { accountCode: "1140", debit: 25, credit: 0 },
    { accountCode: "5100", debit: 0, credit: 25 },
  ]);
});

test("distributor return cost is split between restockable inventory and defective loss", () => {
  const lines = buildDistributorReturnInventoryAccountingLines({
    returnId: "return-123456",
    items: [
      { condition: "RESTOCKABLE", unitCostPrice: "50.00", quantity: 2 },
      { condition: "DAMAGED", unitCostPrice: "80.00", quantity: 1 },
    ],
  });

  assert.deepEqual(
    lines.map(({ accountCode, mappingKey, debit, credit }) => ({
      account: accountCode || mappingKey,
      debit: Number(debit),
      credit: Number(credit),
    })),
    [
      { account: "INVENTORY", debit: 100, credit: 0 },
      { account: "5500", debit: 80, credit: 0 },
      { account: "COGS", debit: 0, credit: 180 },
    ],
  );
});

test("distributor return inventory accounting rejects unknown conditions and invalid costs", () => {
  assert.throws(
    () => buildDistributorReturnInventoryAccountingLines({
      returnId: "return-123456",
      items: [{ condition: "MISSING", unitCostPrice: 20, quantity: 1 }],
    }),
    /Unsupported distributor return condition/,
  );
  assert.throws(
    () => buildDistributorReturnInventoryAccountingLines({
      returnId: "return-123456",
      items: [{ condition: "RESTOCKABLE", unitCostPrice: -1, quantity: 1 }],
    }),
    /valid non-negative unit cost/,
  );
  assert.throws(
    () => buildDistributorReturnInventoryAccountingLines({
      returnId: "return-123456",
      items: [{ condition: "RESTOCKABLE", quantity: 1 }],
    }),
    /original unit cost/,
  );
});
