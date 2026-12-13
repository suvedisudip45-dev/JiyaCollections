import assert from "node:assert/strict";
import test from "node:test";
import {
  holdDistributorDeposit,
  refundDistributorDeposit,
  requestDistributorDeposit,
} from "../services/distributorDepositService.js";

const createHarness = () => {
  const state = {
    deposits: [],
    distributors: new Map([["dist-1", { id: "dist-1", name: "Store One", depositStatus: "NOT_REQUIRED", depositAmount: "0" }]]),
    journals: [],
    cashTransactions: [],
  };
  const client = {
    $transaction: async (callback) => callback(client),
    distributorDeposit: {
      findUnique: async ({ where }) => state.deposits.find((item) =>
        (where.id && item.id === where.id) ||
        (where.idempotencyKey && item.idempotencyKey === where.idempotencyKey)
      ) || null,
      findFirst: async ({ where }) => state.deposits.find((item) =>
        (!where.id || item.id === where.id) &&
        (!where.distributorId || item.distributorId === where.distributorId) &&
        (!where.status || item.status === where.status) &&
        (!where.status?.in || where.status.in.includes(item.status))
      ) || null,
      create: async ({ data }) => {
        const deposit = { id: `deposit-${state.deposits.length + 1}`, ...data };
        state.deposits.push(deposit);
        return deposit;
      },
      update: async ({ where, data }) => {
        const deposit = state.deposits.find((item) => item.id === where.id);
        Object.assign(deposit, data);
        return deposit;
      },
    },
    distributor: {
      findUnique: async ({ where }) => state.distributors.get(where.id) || null,
      update: async ({ where, data }) => {
        const distributor = state.distributors.get(where.id);
        Object.assign(distributor, data);
        return distributor;
      },
    },
    financialAccount: {
      findUnique: async () => ({
        id: "treasury-1",
        accountType: "BANK",
        currency: "NPR",
        status: "ACTIVE",
        currentBalance: "500000",
        accountingAccountId: "gl-bank",
        accountingAccount: { accountType: "ASSET", normalBalance: "DEBIT" },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    accountingParty: {
      upsert: async ({ create }) => ({ id: "party-1", ...create }),
    },
    cashTransaction: {
      create: async ({ data }) => {
        const transaction = { id: `cash-${state.cashTransactions.length + 1}`, ...data };
        state.cashTransactions.push(transaction);
        return transaction;
      },
    },
    systemAuditOutbox: {
      create: async ({ data }) => ({ id: data.id }),
    },
  };
  return { client, state };
};

test("deposit remains optional and creates a pending lifecycle", async () => {
  const { client, state } = createHarness();
  const result = await requestDistributorDeposit({
    distributorId: "dist-1",
    amount: "50000",
    idempotencyKey: "deposit-request-1",
    adminAccountId: "admin-1",
    client,
  });
  assert.equal(result.deposit.status, "PENDING");
  assert.equal(result.deposit.requiredAmount.toString(), "50000");
  assert.equal(state.distributors.get("dist-1").depositStatus, "PENDING");
});

test("deposit hold posts a liability and inflow once", async () => {
  const { client, state } = createHarness();
  await requestDistributorDeposit({
    distributorId: "dist-1",
    amount: "50000",
    idempotencyKey: "deposit-request-2",
    adminAccountId: "admin-1",
    client,
  });
  const deposit = state.deposits[0];
  const result = await holdDistributorDeposit({
    distributorId: "dist-1",
    depositId: deposit.id,
    financialAccountId: "treasury-1",
    receivedAmount: "50000",
    receiptReference: "BANK-RCPT-1",
    evidenceUrl: "https://example.test/deposit-proof",
    adminAccountId: "admin-1",
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "deposit-journal-1" };
    },
  });
  assert.equal(result.deposit.status, "HELD");
  assert.equal(result.deposit.heldAmount.toString(), "50000");
  assert.equal(state.journals[0].lines[1].mappingKey, "DISTRIBUTOR_DEPOSIT_LIABILITY");
  assert.equal(state.cashTransactions[0].type, "INFLOW");
});

test("deposit refund clears liability and sends one matching outflow", async () => {
  const { client, state } = createHarness();
  await requestDistributorDeposit({
    distributorId: "dist-1",
    amount: "50000",
    idempotencyKey: "deposit-request-3",
    adminAccountId: "admin-1",
    client,
  });
  const deposit = state.deposits[0];
  await holdDistributorDeposit({
    distributorId: "dist-1",
    depositId: deposit.id,
    financialAccountId: "treasury-1",
    receivedAmount: "50000",
    receiptReference: "BANK-RCPT-2",
    evidenceUrl: "https://example.test/deposit-proof",
    adminAccountId: "admin-1",
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "deposit-journal-3" };
    },
  });
  const result = await refundDistributorDeposit({
    distributorId: "dist-1",
    depositId: deposit.id,
    financialAccountId: "treasury-1",
    refundAmount: "50000",
    refundReference: "BANK-REFUND-1",
    evidenceUrl: "https://example.test/refund-proof",
    adminAccountId: "admin-1",
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "deposit-refund-journal-1" };
    },
  });
  assert.equal(result.deposit.status, "REFUNDED");
  assert.equal(result.deposit.refundedAmount.toString(), "50000");
  assert.equal(state.cashTransactions.at(-1).type, "OUTFLOW");
  assert.equal(state.distributors.get("dist-1").depositStatus, "REFUNDED");
});
