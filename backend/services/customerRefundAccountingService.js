import { Prisma } from "@prisma/client";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { createAccountingDocument } from "./accountingSubledgerService.js";
import { postCustomerReturnAccounting } from "./accountingPostingEngine.js";

const fail = (message, code) => Object.assign(new Error(message), { code, statusCode: 409 });

export const cancelUnpaidCustomerRefundPayable = async ({
  client,
  returnId,
  reason,
} = {}) => {
  if (!client?.accountPayable || !returnId) {
    throw fail("A transaction and return ID are required to cancel a customer refund payable.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  const payable = await client.accountPayable.findFirst({
    where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
  });
  if (!payable) return false;

  const paidAmount = new Prisma.Decimal(String(payable.paidAmount || 0));
  const creditAppliedAmount = new Prisma.Decimal(String(payable.creditAppliedAmount || 0));
  if (payable.status === "CANCELLED" && paidAmount.isZero() && creditAppliedAmount.isZero()) return false;
  if (
    payable.status !== "UNPAID" ||
    !paidAmount.isZero() ||
    !creditAppliedAmount.isZero()
  ) {
    throw fail(
      "The Admin customer-refund payable has already been settled or applied. Reconcile it before assigning this refund to the distributor.",
      "RETURN_REFUND_PAYABLE_ALREADY_SETTLED",
    );
  }

  const updated = await client.accountPayable.updateMany({
    where: {
      id: payable.id,
      status: "UNPAID",
      paidAmount: new Prisma.Decimal(0),
      creditAppliedAmount: new Prisma.Decimal(0),
    },
    data: {
      status: "CANCELLED",
      remainingBalance: new Prisma.Decimal(0),
      notes: [payable.notes, reason].filter(Boolean).join("\n"),
    },
  });
  if (updated.count !== 1) {
    throw fail("The Admin customer-refund payable changed concurrently. Refresh and reconcile it.", "RETURN_REFUND_PAYABLE_CONFLICT");
  }
  return true;
};

export const ensureNcmReturnRefundSubledgerDocuments = async ({
  client,
  returnRecord,
  receivableCreditAmount = 0,
  receivableDebitAmount = 0,
  variancePayableAmount = 0,
  partyResolver = ensureAccountingParty,
  documentCreator = createAccountingDocument,
} = {}) => {
  if (!client || !returnRecord?.id) {
    throw fail("A transaction and saved customer return are required to create NCM refund documents.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  const credit = new Prisma.Decimal(String(receivableCreditAmount)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const debit = new Prisma.Decimal(String(receivableDebitAmount)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const payable = new Prisma.Decimal(String(variancePayableAmount)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if ([credit, debit, payable].some((amount) => !amount.isFinite() || amount.isNegative())) {
    throw fail("NCM return refund documents require non-negative amounts.", "RETURN_REFUND_AMOUNT_INVALID");
  }
  if (credit.isZero() && debit.isZero() && payable.isZero()) return [];

  const ncmParty = await partyResolver({
    partyType: "CARRIER",
    sourceEntityId: "NCM",
    displayName: "Nepal Can Move (NCM)",
  }, { client });
  const documentSuffix = returnRecord.id.replace(/[^a-zA-Z0-9]/g, "").slice(-20).toUpperCase();
  const issueDate = returnRecord.inspectedAt || returnRecord.completedAt || new Date();
  const documents = [];
  if (credit.greaterThan(0)) {
    documents.push(await documentCreator({
      documentType: "CREDIT_NOTE",
      documentNumber: `NCM-RET-CN-${documentSuffix}`,
      partyId: ncmParty.id,
      side: "RECEIVABLE",
      sourceType: "NCM_RETURN_REFUND",
      sourceId: returnRecord.id,
      issueDate,
      amount: credit.toFixed(2),
      idempotencyKey: `NCM_RETURN_REFUND:${returnRecord.id}`,
      notes: `NCM-funded customer return refund credit for RMA ${returnRecord.id}.`,
    }, { client }));
  }
  if (debit.greaterThan(0)) {
    documents.push(await documentCreator({
      documentType: "DEBIT_NOTE",
      documentNumber: `NCM-RET-DR-${documentSuffix}`,
      partyId: ncmParty.id,
      side: "RECEIVABLE",
      sourceType: "NCM_RETURN_REFUND_SHORTFALL",
      sourceId: returnRecord.id,
      issueDate,
      amount: debit.toFixed(2),
      idempotencyKey: `NCM_RETURN_REFUND_SHORTFALL:${returnRecord.id}`,
      notes: `NCM return refund receivable adjustment for RMA ${returnRecord.id}.`,
    }, { client }));
  }
  if (payable.greaterThan(0)) {
    documents.push(await documentCreator({
      documentType: "BILL",
      documentNumber: `NCM-RET-VAR-${documentSuffix}`,
      partyId: ncmParty.id,
      side: "PAYABLE",
      sourceType: "NCM_RETURN_REFUND_VARIANCE",
      sourceId: returnRecord.id,
      issueDate,
      amount: payable.toFixed(2),
      idempotencyKey: `NCM_RETURN_REFUND_VARIANCE:${returnRecord.id}`,
      notes: `NCM-funded return refund exceeds pickup COD for RMA ${returnRecord.id}.`,
    }, { client }));
  }
  return documents;
};

export const reconcileNcmReturnRefundSubledgerFromJournal = async ({
  client,
  returnRecord,
  partyResolver = ensureAccountingParty,
  documentCreator = createAccountingDocument,
} = {}) => {
  if (!client || !returnRecord?.id) {
    throw fail("A transaction and saved customer return are required to reconcile NCM refund documents.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  const refundAmount = new Prisma.Decimal(String(returnRecord.approvedRefundAmount ?? returnRecord.totalRefundAmount ?? 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (
    returnRecord.refundPayer !== "NCM" ||
    returnRecord.refundStatus !== "COMPLETED" ||
    !returnRecord.accountingJournalEntryId ||
    !refundAmount.isFinite() ||
    !refundAmount.greaterThan(0)
  ) return false;

  const journal = await client.journalEntry.findUnique({
    where: { id: returnRecord.accountingJournalEntryId },
    select: { id: true, sourceType: true, sourceId: true, status: true },
  });
  if (
    !journal ||
    journal.sourceType !== "SALES_RETURN" ||
    journal.sourceId !== returnRecord.id ||
    journal.status !== "POSTED"
  ) {
    throw fail("The posted NCM return refund journal is missing or does not match the return.", "RETURN_REFUND_JOURNAL_MISMATCH");
  }
  const lines = await client.journalLine.findMany({
    where: {
      journalEntryId: journal.id,
      account: { accountCode: { in: ["1170", "2185"] } },
    },
    select: {
      account: { select: { accountCode: true } },
      debit: true,
      credit: true,
    },
  });
  const balances = new Map(["1170", "2185"].map((code) => [code, {
    debit: new Prisma.Decimal(0),
    credit: new Prisma.Decimal(0),
  }]));
  for (const line of lines) {
    const balance = balances.get(String(line.account.accountCode));
    if (!balance) continue;
    balance.debit = balance.debit.plus(line.debit || 0);
    balance.credit = balance.credit.plus(line.credit || 0);
  }
  const receivable = balances.get("1170");
  const payable = balances.get("2185");
  const receivableNet = receivable.credit.minus(receivable.debit);
  const payableNet = payable.credit.minus(payable.debit);
  if (receivableNet.isZero() || payableNet.isNegative()) {
    throw fail("The posted NCM return journal has no valid receivable movement to reconcile.", "RETURN_REFUND_JOURNAL_MOVEMENT_MISMATCH");
  }
  await ensureNcmReturnRefundSubledgerDocuments({
    client,
    returnRecord,
    receivableCreditAmount: receivableNet.greaterThan(0) ? receivableNet : 0,
    receivableDebitAmount: receivableNet.lessThan(0) ? receivableNet.abs() : 0,
    variancePayableAmount: payableNet.greaterThan(0) ? payableNet : 0,
    partyResolver,
    documentCreator,
  });
  return true;
};

export const postAdminCustomerRefundAccounting = async ({
  client,
  returnRecord,
  restockedInventoryCost = 0,
  damagedInventoryCost = 0,
  postAccounting = postCustomerReturnAccounting,
  partyResolver = ensureAccountingParty,
  documentCreator = createAccountingDocument,
}) => {
  if (!client || !returnRecord?.id) {
    throw fail("A transaction and saved customer return are required to post its refund.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  if (returnRecord.refundPayer === "DISTRIBUTOR") {
    throw fail("A distributor-funded return must not create a customer refund payable; verify the distributor payment first.", "DISTRIBUTOR_REFUND_ACCOUNTING_REQUIRED");
  }
  const ncmFunded = returnRecord.refundPayer === "NCM";
  const refundAmount = new Prisma.Decimal(String(
    returnRecord.approvedRefundAmount ?? returnRecord.totalRefundAmount ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!refundAmount.isFinite() || refundAmount.isNegative()) {
    throw fail("Approved customer refund must be a non-negative amount.", "RETURN_REFUND_AMOUNT_INVALID");
  }
  const exchangeSettlement = returnRecord.refundPolicySnapshot?.exchangeSettlement || null;
  const customerPayableAmount = new Prisma.Decimal(String(
    exchangeSettlement?.customerPayableAmount ?? refundAmount,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!customerPayableAmount.isFinite() || customerPayableAmount.isNegative()) {
    throw fail("Customer refund payable must be a non-negative amount.", "RETURN_REFUND_AMOUNT_INVALID");
  }

  let payable = null;
  const customerName = returnRecord.customerName || "Customer";
  if (customerPayableAmount.greaterThan(0) && !ncmFunded) {
    payable = await client.accountPayable.findFirst({
      where: { referenceType: "CUSTOMER_REFUND", referenceId: returnRecord.id },
    });
    if (payable) {
      if (!new Prisma.Decimal(String(payable.totalAmount)).equals(customerPayableAmount)) {
        throw fail("The existing customer refund payable does not match the approved refund amount.", "RETURN_REFUND_PAYABLE_MISMATCH");
      }
    } else {
      payable = await client.accountPayable.create({
        data: {
          title: `Customer Refund: RMA #${returnRecord.id.slice(0, 8)} (${customerName})`,
          payeeName: customerName,
          category: "OPERATING_EXPENSE",
          referenceType: "CUSTOMER_REFUND",
          referenceId: returnRecord.id,
          totalAmount: customerPayableAmount,
          paidAmount: 0,
          remainingBalance: customerPayableAmount,
          status: "UNPAID",
          priority: "HIGH",
          notes: exchangeSettlement
            ? "Admin-approved exchange-to-return refund, net of verified exchange settlement. Settle this payable to pay the customer."
            : "Admin-approved customer refund. Settle this payable to pay the customer.",
        },
      });
    }
  }

  const journalEntry = await postAccounting({
    ...returnRecord,
    totalRefundAmount: refundAmount,
    refundMethod: ncmFunded ? "NCM" : returnRecord.refundMethod,
    restockedInventoryCost,
    damagedInventoryCost,
    exchangeSettlement,
  }, { recordAsPayable: !ncmFunded, client, exchangeSettlement });

  if (ncmFunded && refundAmount.greaterThan(0)) {
    const pickupCod = returnRecord.ncmReturnPickupCodCharge == null
      ? refundAmount
      : new Prisma.Decimal(String(returnRecord.ncmReturnPickupCodCharge))
        .abs()
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const receivableCredit = Prisma.Decimal.min(refundAmount, pickupCod);
    const refundVariance = refundAmount.minus(pickupCod).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    await ensureNcmReturnRefundSubledgerDocuments({
      client,
      returnRecord,
      receivableCreditAmount: receivableCredit,
      variancePayableAmount: refundVariance.greaterThan(0) ? refundVariance : 0,
      partyResolver,
      documentCreator,
    });
  }

  return { payable, journalEntry };
};

export const ensureCustomerReturnAccountingForSettlement = async ({
  client,
  returnId,
  postAccounting = postCustomerReturnAccounting,
} = {}) => {
  if (!client?.journalEntry || !client?.customerReturn || !returnId) {
    throw fail("A transaction and customer return ID are required to verify refund accounting.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }

  const existingJournal = await client.journalEntry.findFirst({
    where: { sourceType: "SALES_RETURN", sourceId: returnId, status: "POSTED" },
    select: { id: true },
  });
  if (existingJournal) return existingJournal;

  const returnRecord = await client.customerReturn.findUnique({ where: { id: returnId } });
  if (
    !returnRecord ||
    !returnRecord.inspectedAt ||
    !["RESTOCKABLE", "DAMAGED"].includes(String(returnRecord.inspectionResult || "").toUpperCase()) ||
    !["REFUND_PENDING", "REFUNDED"].includes(returnRecord.lifecycleStatus) ||
    !["ADMIN", null, undefined].includes(returnRecord.refundPayer)
  ) {
    throw fail(
      "The customer return has no posted sales-return journal. Complete and accept its inspection before settling the refund.",
      "RETURN_REFUND_ACCOUNTING_MISSING",
    );
  }

  const { journalEntry } = await postAdminCustomerRefundAccounting({
    client,
    returnRecord,
    postAccounting,
  });
  if (!journalEntry?.id) {
    throw fail("The customer return sales journal could not be posted before settlement.", "RETURN_REFUND_ACCOUNTING_MISSING");
  }

  await client.customerReturn.update({
    where: { id: returnId },
    data: {
      accountingJournalEntryId: journalEntry.id,
      ...(journalEntry.journalNumber
        ? { taxCreditNoteNumber: `CN-${journalEntry.journalNumber}` }
        : {}),
    },
  });
  return journalEntry;
};

export const backfillSettledCustomerReturnAccounting = async ({
  client,
  returnId,
  postAccounting = postCustomerReturnAccounting,
} = {}) => {
  if (!client?.accountPayable || !returnId) {
    throw fail("A transaction and customer return ID are required to reconcile a settled refund.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  const payable = await client.accountPayable.findFirst({
    where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId },
    orderBy: { createdAt: "desc" },
  });
  const paidAmount = new Prisma.Decimal(String(payable?.paidAmount || 0));
  if (
    !payable ||
    !["PARTIALLY_PAID", "SETTLED"].includes(payable.status) ||
    !paidAmount.isFinite() ||
    !paidAmount.greaterThan(0)
  ) {
    throw fail("Only a paid Admin customer-refund payable can be backfilled.", "RETURN_REFUND_NOT_PAID");
  }

  return ensureCustomerReturnAccountingForSettlement({
    client,
    returnId,
    postAccounting,
  });
};
