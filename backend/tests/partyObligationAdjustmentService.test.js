import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  buildObligationAdjustmentJournalLines,
  getAdjustedDocumentStatus,
  getOpenPartyObligations,
} from "../services/partyObligationAdjustmentService.js";

const makeLines = ({ side, documentType, amount, controlDebitOnIncrease }) =>
  buildObligationAdjustmentJournalLines({
    document: { side, documentType, documentNumber: "DOC-1" },
    amount: new Prisma.Decimal(amount),
    controlAccountCode: "2160",
    offsetAllocations: [{
      accountId: "offset-account",
      amount: new Prisma.Decimal(amount).abs(),
    }],
    partyId: "party-1",
    reason: "Evidence-backed correction",
    controlDebitOnIncrease,
  });

const assertBalanced = (lines) => {
  const debits = lines.reduce((total, line) => total.plus(line.debit), new Prisma.Decimal(0));
  const credits = lines.reduce((total, line) => total.plus(line.credit), new Prisma.Decimal(0));
  assert.equal(debits.toFixed(2), credits.toFixed(2));
};

test("increasing a manufacturer payable bill debits the offset and credits payable control", () => {
  const [control, offset] = makeLines({
    side: "PAYABLE",
    documentType: "BILL",
    amount: "25.00",
    controlDebitOnIncrease: false,
  });

  assert.equal(control.debit.toFixed(2), "0.00");
  assert.equal(control.credit.toFixed(2), "25.00");
  assert.equal(offset.debit.toFixed(2), "25.00");
  assert.equal(offset.credit.toFixed(2), "0.00");
  assertBalanced([control, offset]);
});

test("decreasing an open payable bill reverses the control and offset directions", () => {
  const [control, offset] = makeLines({
    side: "PAYABLE",
    documentType: "BILL",
    amount: "-10.00",
    controlDebitOnIncrease: false,
  });

  assert.equal(control.debit.toFixed(2), "10.00");
  assert.equal(control.credit.toFixed(2), "0.00");
  assert.equal(offset.debit.toFixed(2), "0.00");
  assert.equal(offset.credit.toFixed(2), "10.00");
  assertBalanced([control, offset]);
});

test("increasing a manufacturer supplier credit debits payable control", () => {
  const [control, offset] = makeLines({
    side: "RECEIVABLE",
    documentType: "CREDIT_NOTE",
    amount: "8.00",
    controlDebitOnIncrease: true,
  });

  assert.equal(control.debit.toFixed(2), "8.00");
  assert.equal(control.credit.toFixed(2), "0.00");
  assert.equal(offset.debit.toFixed(2), "0.00");
  assert.equal(offset.credit.toFixed(2), "8.00");
  assertBalanced([control, offset]);
});

test("increasing a distributor receivable credit note credits receivable control", () => {
  const [control, offset] = makeLines({
    side: "RECEIVABLE",
    documentType: "CREDIT_NOTE",
    amount: "12.00",
    controlDebitOnIncrease: false,
  });

  assert.equal(control.debit.toFixed(2), "0.00");
  assert.equal(control.credit.toFixed(2), "12.00");
  assert.equal(offset.debit.toFixed(2), "12.00");
  assert.equal(offset.credit.toFixed(2), "0.00");
  assertBalanced([control, offset]);
});

test("open mapped obligations expose active compatible offset accounts", async () => {
  const documents = [
    {
      id: "bonus",
      documentNumber: "BONUS-1",
      documentType: "BILL",
      side: "PAYABLE",
      sourceType: "DISTRIBUTOR_TARGET_BONUS",
      currency: "NPR",
      originalAmount: "100.00",
      allocatedAmount: "0.00",
      remainingAmount: "100.00",
      status: "OPEN",
      party: { partyType: "DISTRIBUTOR", sourceEntityId: "dist-1", displayName: "Distributor" },
      adjustments: [],
    },
    {
      id: "service",
      documentNumber: "SERVICE-1",
      documentType: "BILL",
      side: "PAYABLE",
      sourceType: "UNMAPPED_SOURCE",
      currency: "NPR",
      originalAmount: "100.00",
      allocatedAmount: "0.00",
      remainingAmount: "100.00",
      status: "OPEN",
      party: { partyType: "DISTRIBUTOR", sourceEntityId: "dist-1", displayName: "Distributor" },
      adjustments: [],
    },
  ];
  const client = {
    accountingDocument: { findMany: async () => documents },
    account: {
      findMany: async ({ where }) => where.accountType?.in
        ? [
            { id: "delivery-expense", accountCode: "6430", accountName: "Delivery & Carrier Expense", accountType: "EXPENSE" },
            { id: "input-vat", accountCode: "1150", accountName: "Input VAT Receivable", accountType: "ASSET" },
          ]
        : [{ accountCode: "2190", accountType: "LIABILITY", isActive: true }],
    },
  };

  const obligations = await getOpenPartyObligations({ client });
  assert.equal(obligations[0].adjustable, true);
  assert.equal(obligations[0].offsetAccounts[0].accountCode, "6430");
  assert.equal(obligations[1].adjustable, false);
  assert.match(obligations[1].adjustmentUnavailableReason, /no approved control-account adjustment mapping/i);
});

test("a split adjustment journal balances across multiple offset accounts", () => {
  const lines = buildObligationAdjustmentJournalLines({
    document: { documentNumber: "DOC-SPLIT" },
    amount: new Prisma.Decimal("20.00"),
    controlAccountCode: "2160",
    controlDebitOnIncrease: false,
    offsetAllocations: [
      { accountId: "inventory", amount: new Prisma.Decimal("15.00") },
      { accountId: "input-vat", amount: new Prisma.Decimal("5.00") },
    ],
    partyId: "party-1",
    reason: "Split supported invoice correction",
  });

  assert.equal(lines.length, 3);
  assert.equal(lines[0].credit.toFixed(2), "20.00");
  assert.equal(lines[1].debit.toFixed(2), "15.00");
  assert.equal(lines[2].debit.toFixed(2), "5.00");
  assertBalanced(lines);
});

test("a fully waived unallocated obligation is cancelled rather than marked paid", () => {
  assert.equal(getAdjustedDocumentStatus({
    newAmount: new Prisma.Decimal("0"),
    allocatedAmount: new Prisma.Decimal("0"),
    remainingAmount: new Prisma.Decimal("0"),
  }), "CANCELLED");
  assert.equal(getAdjustedDocumentStatus({
    newAmount: new Prisma.Decimal("25"),
    allocatedAmount: new Prisma.Decimal("25"),
    remainingAmount: new Prisma.Decimal("0"),
  }), "PAID");
});
