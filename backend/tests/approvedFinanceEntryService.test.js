import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import {
  recordApprovedDirectIncome,
  recordApprovedPaidOperatingExpense,
} from "../services/approvedFinanceEntryService.js";

test("approved Other Income writes one exact Treasury, cash, journal, and audit posting", async () => {
  const account = { id: "treasury-1", accountName: "Main Bank", currentBalance: new Prisma.Decimal("100.00") };
  const writes = [];
  const client = {
    directIncome: {
      findUnique: async () => null,
      create: async ({ data }) => {
        writes.push(["income", data]);
        return { id: "income-1", ...data };
      },
    },
    financialAccount: {
      findUnique: async () => account,
      updateMany: async ({ data }) => {
        account.currentBalance = account.currentBalance.plus(data.currentBalance.increment);
        writes.push(["treasury", data]);
        return { count: 1 };
      },
    },
    cashTransaction: {
      create: async ({ data }) => {
        writes.push(["cash", data]);
        return { id: "cash-1", ...data };
      },
    },
  };
  const result = await recordApprovedDirectIncome({
    approval: {
      id: "approval-1",
      requestKey: "income-request-1",
      payloadHash: "a".repeat(64),
      makerAccountId: "maker-1",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      payload: {
        title: "Other receipt",
        amount: "12.34",
        toAccountId: "treasury-1",
        payerName: "Verified source",
        invoiceNumber: "",
        date: null,
        notes: "",
      },
    },
    reviewer: { accountId: "reviewer-1", role: "ADMIN" },
    client,
    treasuryValidator: async () => ({ accountCode: "1120" }),
    incomePoster: async (input) => {
      writes.push(["journal", input]);
      return { id: "journal-1" };
    },
    auditWriter: async (_actor, event) => writes.push(["audit", event]),
  });

  assert.equal(result.status, "POSTED");
  assert.equal(result.amount, "12.34");
  assert.equal(account.currentBalance.toFixed(2), "112.34");
  assert.equal(writes.find(([type]) => type === "income")[1].createdBy, "maker-1");
  assert.equal(writes.find(([type]) => type === "cash")[1].idempotencyKey, "DIRECT_INCOME:income-request-1");
  assert.equal(writes.find(([type]) => type === "journal")[1].amount.toFixed(2), "12.34");
  assert.equal(writes.find(([type]) => type === "audit")[1].afterState.reviewerAccountId, "reviewer-1");
});

test("approved paid expenses debit only unreserved Treasury funds and post exact cents", async () => {
  const account = {
    id: "treasury-1",
    accountName: "Main Bank",
    currentBalance: new Prisma.Decimal("100.00"),
    reservedBalance: new Prisma.Decimal("30.00"),
  };
  const writes = [];
  const client = {
    operatingExpense: {
      findUnique: async () => null,
      create: async ({ data }) => {
        writes.push(["expense", data]);
        return { id: "expense-1", ...data };
      },
    },
    financialAccount: {
      findUnique: async () => account,
      updateMany: async ({ data }) => {
        account.currentBalance = account.currentBalance.minus(data.currentBalance.decrement);
        writes.push(["treasury", data]);
        return { count: 1 };
      },
    },
    cashTransaction: {
      create: async ({ data }) => {
        writes.push(["cash", data]);
        return { id: "cash-1", ...data };
      },
    },
  };
  const result = await recordApprovedPaidOperatingExpense({
    approval: {
      id: "approval-2",
      requestKey: "expense-request-1",
      payloadHash: "b".repeat(64),
      makerAccountId: "maker-1",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      payload: {
        title: "Office supplies",
        category: "MISCELLANEOUS",
        amount: "45.75",
        isVatBill: false,
        vatAmount: "0.00",
        purchaseVatRate: null,
        supplierVatNumber: "",
        invoiceEvidenceUrl: "",
        accountingPartyId: null,
        date: null,
        paymentAccountId: "treasury-1",
        paymentMethod: "BANK_TRANSFER",
        vendorName: "Office supplier",
        invoiceNumber: "",
        notes: "",
        requestPayloadHash: "c".repeat(64),
      },
    },
    reviewer: { accountId: "reviewer-1", role: "ADMIN" },
    client,
    treasuryValidator: async () => ({ accountCode: "1120" }),
    expensePoster: async (input) => {
      writes.push(["journal", input]);
      return { id: "journal-2" };
    },
    auditWriter: async (_actor, event) => writes.push(["audit", event]),
  });

  assert.equal(result.status, "PAID");
  assert.equal(result.amount, "45.75");
  assert.equal(account.currentBalance.toFixed(2), "54.25");
  assert.equal(writes.find(([type]) => type === "cash")[1].idempotencyKey, "OPERATING_EXPENSE_PAYMENT:expense-request-1");
  assert.equal(writes.find(([type]) => type === "journal")[1].amount.toFixed(2), "45.75");
  assert.equal(writes.find(([type]) => type === "expense")[1].createdBy, "maker-1");
});

test("approved paid expense refuses to consume reserved Treasury funds", async () => {
  let debited = false;
  const client = {
    operatingExpense: { findUnique: async () => null },
    financialAccount: {
      findUnique: async () => ({
        id: "treasury-1",
        accountName: "Main Bank",
        currentBalance: new Prisma.Decimal("100.00"),
        reservedBalance: new Prisma.Decimal("60.00"),
      }),
      updateMany: async () => {
        debited = true;
        return { count: 1 };
      },
    },
  };

  await assert.rejects(
    recordApprovedPaidOperatingExpense({
      approval: {
        id: "approval-3",
        requestKey: "expense-request-2",
        makerAccountId: "maker-1",
        createdAt: new Date(),
        payload: {
          title: "Office supplies",
          category: "MISCELLANEOUS",
          amount: "45.75",
          isVatBill: false,
          vatAmount: "0.00",
          purchaseVatRate: null,
          supplierVatNumber: "",
          invoiceEvidenceUrl: "",
          accountingPartyId: null,
          date: null,
          paymentAccountId: "treasury-1",
          paymentMethod: "BANK_TRANSFER",
          vendorName: "Office supplier",
          invoiceNumber: "",
          notes: "",
          requestPayloadHash: "c".repeat(64),
        },
      },
      reviewer: { accountId: "reviewer-1", role: "ADMIN" },
      client,
      treasuryValidator: async () => ({ accountCode: "1120" }),
    }),
    { code: "INSUFFICIENT_TREASURY_FUNDS" },
  );
  assert.equal(debited, false);
});
