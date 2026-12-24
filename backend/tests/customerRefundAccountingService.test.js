import assert from "node:assert/strict";
import test from "node:test";
import {
  backfillSettledCustomerReturnAccounting,
  cancelUnpaidCustomerRefundPayable,
  ensureCustomerReturnAccountingForSettlement,
  postAdminCustomerRefundAccounting,
} from "../services/customerRefundAccountingService.js";

test("Admin customer refund creates a customer payable and posts matching accounting", async () => {
  const calls = [];
  const client = {
    accountPayable: {
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { referenceType: "CUSTOMER_REFUND", referenceId: "return-123" });
        return null;
      },
      create: async ({ data }) => {
        calls.push({ type: "payable", data });
        return { id: "payable-123", ...data };
      },
    },
  };
  const journalEntry = { id: "journal-123" };
  const result = await postAdminCustomerRefundAccounting({
    client,
    returnRecord: {
      id: "return-123",
      customerName: "Customer One",
      approvedRefundAmount: "125.50",
      totalRefundAmount: "150.00",
    },
    postAccounting: async (returnRecord, options) => {
      calls.push({ type: "journal", returnRecord, options });
      return journalEntry;
    },
  });

  assert.equal(result.payable.id, "payable-123");
  assert.equal(result.journalEntry, journalEntry);
  assert.equal(calls[0].data.totalAmount.toString(), "125.5");
  assert.equal(calls[0].data.remainingBalance.toString(), "125.5");
  assert.equal(calls[0].data.payeeName, "Customer One");
  assert.equal(calls[1].returnRecord.totalRefundAmount.toString(), "125.5");
  assert.equal(calls[1].options.recordAsPayable, true);
  assert.equal(calls[1].options.client, client);
});

test("Admin customer refund refuses a payable that differs from the approved amount", async () => {
  const client = {
    accountPayable: {
      findFirst: async () => ({ totalAmount: "120.00" }),
      create: async () => assert.fail("A mismatched payable must not be duplicated."),
    },
  };

  await assert.rejects(
    postAdminCustomerRefundAccounting({
      client,
      returnRecord: { id: "return-123", approvedRefundAmount: "125.50" },
      postAccounting: async () => assert.fail("Accounting must not post against a mismatched payable."),
    }),
    { code: "RETURN_REFUND_PAYABLE_MISMATCH" },
  );
});

test("refund settlement backfills a missing journal for an inspected Admin-funded return", async () => {
  const calls = [];
  const journalEntry = { id: "sales-return-journal", journalNumber: "JE-42" };
  const client = {
    journalEntry: {
      findFirst: async () => null,
    },
    customerReturn: {
      findUnique: async () => ({
        id: "return-accepted",
        lifecycleStatus: "REFUND_PENDING",
        refundStatus: "PENDING",
        refundPayer: "ADMIN",
        inspectionResult: "RESTOCKABLE",
        inspectedAt: new Date("2026-11-02T10:00:00.000Z"),
        approvedRefundAmount: "2599.00",
      }),
      update: async ({ data }) => calls.push({ type: "return", data }),
    },
    accountPayable: {
      findFirst: async () => ({ totalAmount: "2599.00" }),
    },
  };

  const result = await ensureCustomerReturnAccountingForSettlement({
    client,
    returnId: "return-accepted",
    postAccounting: async (returnRecord, options) => {
      calls.push({ type: "journal", returnRecord, options });
      return journalEntry;
    },
  });

  assert.equal(result, journalEntry);
  assert.equal(calls[0].type, "journal");
  assert.equal(calls[0].returnRecord.totalRefundAmount.toString(), "2599");
  assert.equal(calls[0].options.client, client);
  assert.deepEqual(calls[1], {
    type: "return",
    data: {
      accountingJournalEntryId: "sales-return-journal",
      taxCreditNoteNumber: "CN-JE-42",
    },
  });
});

test("refund settlement does not post a sales return before accepted inspection", async () => {
  const client = {
    journalEntry: { findFirst: async () => null },
    customerReturn: {
      findUnique: async () => ({
        id: "return-not-inspected",
        lifecycleStatus: "REFUND_PENDING",
        refundPayer: "ADMIN",
        inspectionResult: "MISSING",
        inspectedAt: new Date("2026-11-02T10:00:00.000Z"),
      }),
    },
  };

  await assert.rejects(
    ensureCustomerReturnAccountingForSettlement({
      client,
      returnId: "return-not-inspected",
      postAccounting: async () => assert.fail("Accounting must not post before accepted inspection."),
    }),
    { code: "RETURN_REFUND_ACCOUNTING_MISSING" },
  );
});

test("historical refund backfill requires an actually paid customer-refund payable", async () => {
  const client = {
    accountPayable: {
      findFirst: async () => ({
        status: "UNPAID",
        paidAmount: "0.00",
      }),
    },
  };

  await assert.rejects(
    backfillSettledCustomerReturnAccounting({ client, returnId: "return-unpaid" }),
    { code: "RETURN_REFUND_NOT_PAID" },
  );
});

test("Admin refund accounting refuses a distributor-funded return", async () => {
  await assert.rejects(
    () => postAdminCustomerRefundAccounting({
      client: {},
      returnRecord: {
        id: "return-distributor-funded",
        refundPayer: "DISTRIBUTOR",
        approvedRefundAmount: "125.50",
      },
    }),
    (error) => error.code === "DISTRIBUTOR_REFUND_ACCOUNTING_REQUIRED",
  );
});

test("NCM-funded customer refund posts against NCM COD without creating an Admin payable", async () => {
  let posted;
  const ncmDocuments = [];
  const result = await postAdminCustomerRefundAccounting({
    client: {},
    returnRecord: {
      id: "return-ncm-funded",
      refundPayer: "NCM",
      approvedRefundAmount: "1700.00",
      totalRefundAmount: "1850.00",
    },
    partyResolver: async () => ({ id: "ncm-party" }),
    documentCreator: async (document) => {
      ncmDocuments.push(document);
      return { id: `ncm-document-${ncmDocuments.length}` };
    },
    postAccounting: async (returnRecord, options) => {
      posted = { returnRecord, options };
      return { id: "journal-ncm" };
    },
  });

  assert.equal(result.payable, null);
  assert.equal(result.journalEntry.id, "journal-ncm");
  assert.equal(posted.returnRecord.totalRefundAmount.toString(), "1700");
  assert.equal(posted.returnRecord.refundMethod, "NCM");
  assert.equal(posted.options.recordAsPayable, false);
  assert.deepEqual(ncmDocuments.map(({ sourceType, side, amount }) => ({ sourceType, side, amount })), [
    { sourceType: "NCM_RETURN_REFUND", side: "RECEIVABLE", amount: "1700.00" },
  ]);
});

test("zero-value return does not create a customer refund payable", async () => {
  let payableLookupCount = 0;
  const result = await postAdminCustomerRefundAccounting({
    client: {
      accountPayable: {
        findFirst: async () => {
          payableLookupCount += 1;
          return null;
        },
        create: async () => assert.fail("A zero refund must not create a payable."),
      },
    },
    returnRecord: { id: "return-zero", approvedRefundAmount: 0 },
    postAccounting: async () => null,
  });

  assert.equal(payableLookupCount, 0);
  assert.equal(result.payable, null);
  assert.equal(result.journalEntry, null);
});

test("distributor-funded return atomically cancels only an unpaid Admin refund payable", async () => {
  let updateArgs;
  const client = {
    accountPayable: {
      findFirst: async () => ({
        id: "payable-legacy",
        status: "UNPAID",
        paidAmount: "0.00",
        creditAppliedAmount: "0.00",
        notes: "Original refund",
      }),
      updateMany: async (args) => {
        updateArgs = args;
        return { count: 1 };
      },
    },
  };

  assert.equal(await cancelUnpaidCustomerRefundPayable({
    client,
    returnId: "return-legacy",
    reason: "Refund payer approved as distributor.",
  }), true);
  assert.equal(updateArgs.where.id, "payable-legacy");
  assert.equal(updateArgs.where.status, "UNPAID");
  assert.equal(updateArgs.data.status, "CANCELLED");
  assert.equal(updateArgs.data.remainingBalance.toString(), "0");
  assert.match(updateArgs.data.notes, /Refund payer approved as distributor/);
});

test("distributor-funded return cannot silently cancel a settled Admin refund payable", async () => {
  const client = {
    accountPayable: {
      findFirst: async () => ({
        id: "payable-settled",
        status: "PARTIALLY_PAID",
        paidAmount: "25.00",
        creditAppliedAmount: "0.00",
      }),
      updateMany: async () => assert.fail("A settled payable must not be cancelled."),
    },
  };
  await assert.rejects(
    cancelUnpaidCustomerRefundPayable({ client, returnId: "return-settled" }),
    { code: "RETURN_REFUND_PAYABLE_ALREADY_SETTLED" },
  );
});

test("a cancelled Admin payable with prior payment still requires reconciliation", async () => {
  const client = {
    accountPayable: {
      findFirst: async () => ({
        id: "payable-cancelled-after-payment",
        status: "CANCELLED",
        paidAmount: "20.00",
        creditAppliedAmount: "0.00",
      }),
      updateMany: async () => assert.fail("A previously paid payable must not be changed."),
    },
  };
  await assert.rejects(
    cancelUnpaidCustomerRefundPayable({ client, returnId: "return-paid-cancelled" }),
    { code: "RETURN_REFUND_PAYABLE_ALREADY_SETTLED" },
  );
});
