import "../utils/requireIntegrationDatabaseSafety.js";
import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../config/db.js";
import * as financialController from "../controllers/financialController.js";
import { reviewAccountingActionApproval } from "../services/accountingActionApprovalService.js";

test("Settlement Idempotency, 409 Conflict & Admin Reversion Flow", {
  skip: process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1",
}, async (t) => {
  // Setup test bank account
  const timestamp = Date.now();
  const bankGlAccount = await prisma.account.findUnique({ where: { accountCode: "1120" } });
  assert.ok(bankGlAccount, "Bank GL account 1120 must exist for payout integration tests");
  const testAccount = await prisma.financialAccount.create({
    data: {
      accountName: `Test Revert Treasury ${timestamp}`,
      accountType: "BANK",
      currentBalance: 500000,
      status: "ACTIVE",
      accountingAccountId: bankGlAccount.id,
    }
  });

  // Setup test payable
  const testPayable = await prisma.accountPayable.create({
    data: {
      title: `Office Supplies Test ${timestamp}`,
      payeeName: "Supplier Test Hub",
      category: "OPERATIONAL_EXPENSE",
      totalAmount: 15000,
      paidAmount: 0,
      remainingBalance: 15000,
      status: "UNPAID",
      priority: "MEDIUM"
    }
  });
  // 1. Settle the payable
  let req = {
    body: {
      payableId: testPayable.id,
      amount: "15000",
      fromAccountId: testAccount.id,
      notes: "First settlement test",
      partial: false,
      idempotencyKey: `PAY-FIRST-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", accountId: "test-admin", role: "ADMIN", email: "admin@aama.com" }
  };

  let resStatus = 200;
  let resJson = null;
  let res = {
    status: (code) => { resStatus = code; return res; },
    json: (data) => { resJson = data; return res; }
  };

  await financialController.settlePayable(req, res);
  assert.equal(resStatus, 201, `Payout initiation should return 201: ${JSON.stringify(resJson)}`);
  assert.equal(resJson.success, true);
  assert.equal(resJson.payout.status, "INITIATED");

  let settledPayable = await prisma.accountPayable.findUnique({ where: { id: testPayable.id } });
  assert.equal(settledPayable.status, "UNPAID", "Initiation must not settle the payable");
  let updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 500000, "Initiation must not debit Treasury");
  assert.equal(Number(updatedAccount.reservedBalance), 15000, "Initiation reserves the payout amount");

  req.body = {
    action: "CONFIRM",
    payoutId: resJson.payout.id,
    bankEvidenceReference: `BANK-EVIDENCE-FIRST-${timestamp}`,
  };
  req.auth = { id: "test-confirm-admin", accountId: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  req.user = { id: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  await financialController.settlePayable(req, res);
  assert.equal(resStatus, 200, "Evidence-backed payout confirmation should return 200");
  assert.equal(resJson.success, true);

  settledPayable = await prisma.accountPayable.findUnique({ where: { id: testPayable.id } });
  assert.equal(settledPayable.status, "SETTLED");

  // Verify treasury account was debited
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 485000, "Treasury should be debited by 15000");

  // 2. Attempt duplicate settlement -> Expect 409 Conflict
  req.body = {
    payableId: testPayable.id,
    amount: "15000",
    fromAccountId: testAccount.id,
    notes: "First settlement test",
    partial: false,
    idempotencyKey: `PAY-FIRST-${timestamp}`,
  };
  resStatus = 200;
  resJson = null;
  await financialController.settlePayable(req, res);
  assert.equal(resStatus, 409, "Duplicate settlement must return 409 Conflict");
  assert.equal(resJson.success, false);
  assert.equal(resJson.alreadySettled, true, "Response must include alreadySettled: true");
  assert.match(resJson.message, /already been.*settled/i);

  // 3. Revert the settled payable as ADMIN
  const revertReq = {
    headers: { "idempotency-key": `REVERT-${timestamp}` },
    body: {
      type: "PAYABLE",
      recordId: testPayable.id,
      correctionMode: "RETURNED_FUNDS",
      evidenceReference: `BANK-RETURN-${timestamp}`,
      revertReason: "Accidental payment batch duplicate"
    },
    get: () => null,
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", accountId: "test-admin", role: "ADMIN", email: "admin@aama.com" }
  };

  resStatus = 200;
  resJson = null;
  await financialController.revertSettlement(revertReq, res);
  assert.equal(resStatus, 202, "Revert should be accepted with 202");
  assert.equal(resJson.success, true);
  assert.equal(resJson.approvalRequest.status, "PENDING");
  await reviewAccountingActionApproval({
    approvalId: resJson.approvalRequest.id,
    decision: "APPROVE",
    reason: "Independent Admin approved the returned-funds correction.",
    actor: { accountId: "test-review-admin", role: "ADMIN" },
  });

  // Verify payable status is restored
  const restoredPayable = await prisma.accountPayable.findUnique({ where: { id: testPayable.id } });
  assert.equal(restoredPayable.status, "UNPAID", "Payable status must be restored to UNPAID");
  assert.equal(Number(restoredPayable.remainingBalance), 15000, "Remaining balance must be restored to 15000");
  assert.equal(Number(restoredPayable.paidAmount), 0, "Paid amount must be restored to 0");
  const reversedPayout = await prisma.financialPayout.findFirst({
    where: { targetType: "ACCOUNT_PAYABLE", targetId: testPayable.id, status: "REVERSED" },
  });
  assert.ok(reversedPayout, "Returned funds correction must reverse the linked payout record");
  const payableReversion = await prisma.settlementReversion.findFirst({
    where: { reversionType: "PAYABLE", originalRecordId: testPayable.id },
  });
  assert.equal(payableReversion.correctionMode, "RETURNED_FUNDS");
  assert.equal(payableReversion.evidenceReference, `BANK-RETURN-${timestamp}`);
  assert.ok(payableReversion.reversalJournalEntryId, "Correction must link the reversing journal");

  // Verify treasury account balance was restored
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 500000, "Treasury account balance must be credited back to 500000");

  // 4. Attempt double revert -> Expect 409 Conflict
  resStatus = 200;
  resJson = null;
  await financialController.revertSettlement(revertReq, res);
  assert.equal(resStatus, 200, "Double revert should replay the existing approval request");
  assert.equal(resJson.success, true);

  // 4a. A discount clears the payable while only the actual cash leaves treasury.
  const discountedPayable = await prisma.accountPayable.create({
    data: {
      title: `Discounted Payable ${timestamp}`,
      payeeName: "Discount Supplier",
      totalAmount: 2000,
      paidAmount: 0,
      remainingBalance: 2000,
      status: "UNPAID",
    },
  });
  req = {
    body: {
      payableId: discountedPayable.id,
      amount: "2000",
      fromAccountId: testAccount.id,
      idempotencyKey: `PAY-DISCOUNT-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
  };
  resStatus = 200;
  resJson = null;
  await financialController.settlePayable(req, res);
  assert.equal(resStatus, 201, `Discounted payout should be initiated: ${JSON.stringify(resJson)}`);
  const discountPayoutId = resJson.payout.id;
  req.body = {
    action: "CONFIRM",
    payoutId: discountPayoutId,
    bankEvidenceReference: `BANK-EVIDENCE-DISCOUNT-${timestamp}`,
    actualAmount: "1800",
    adjustmentType: "DISCOUNT",
    adjustmentAmount: "200",
    settlementNotes: "Supplier accepted a 200 rupee discount.",
  };
  req.auth = { id: "test-confirm-admin", accountId: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  req.user = { id: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  await financialController.settlePayable(req, res);
  assert.equal(resJson.success, true, "Discounted payable payout should settle after confirmation");
  let adjustedPayableState = await prisma.accountPayable.findUnique({ where: { id: discountedPayable.id } });
  assert.equal(adjustedPayableState.status, "SETTLED");
  assert.equal(Number(adjustedPayableState.paidAmount), 1800, "Paid amount tracks actual cash");
  assert.equal(Number(adjustedPayableState.remainingBalance), 0);
  assert.equal(Number(adjustedPayableState.settlementHistory[0].amount), 1800, "History records cash paid");
  assert.equal(Number(adjustedPayableState.settlementHistory[0].settlementAmount), 2000, "History records obligation cleared");
  const discountedPayableJournal = await prisma.journalEntry.findUnique({
    where: { idempotencyKey: `SUPPLIER_PAYMENT:PAY-DISCOUNT-${timestamp}` },
    include: { lines: { include: { account: true } } },
  });
  assert.equal(Number(discountedPayableJournal.totalDebit), 2000);
  assert.equal(Number(discountedPayableJournal.totalCredit), 2000);
  assert.equal(Number(discountedPayableJournal.lines.find((line) => line.account.accountCode === "8100").credit), 200);
  assert.equal(Number(discountedPayableJournal.lines.find((line) => line.account.accountCode === "1120").credit), 1800);
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 498200, "Treasury decreases by the actual Rs 1,800 payment");

  // 4b. A fine increases the cash payment but still clears the original payable.
  const finedPayable = await prisma.accountPayable.create({
    data: {
      title: `Fined Payable ${timestamp}`,
      payeeName: "Penalty Supplier",
      totalAmount: 2000,
      paidAmount: 0,
      remainingBalance: 2000,
      status: "UNPAID",
    },
  });
  req = {
    body: {
      payableId: finedPayable.id,
      amount: "2000",
      fromAccountId: testAccount.id,
      idempotencyKey: `PAY-FINE-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
  };
  resStatus = 200;
  resJson = null;
  await financialController.settlePayable(req, res);
  assert.equal(resStatus, 201, "Fined payout should be initiated");
  const finePayoutId = resJson.payout.id;
  req.body = {
    action: "CONFIRM",
    payoutId: finePayoutId,
    bankEvidenceReference: `BANK-EVIDENCE-FINE-${timestamp}`,
    actualAmount: "2100",
    adjustmentType: "FINE",
    adjustmentAmount: "100",
    settlementNotes: "Late-payment fine paid separately.",
  };
  req.auth = { id: "test-confirm-admin", accountId: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  req.user = { id: "test-confirm-admin", role: "ADMIN", email: "confirm-admin@aama.com" };
  await financialController.settlePayable(req, res);
  assert.equal(resJson.success, true, "Fined payable payout should settle after confirmation");
  adjustedPayableState = await prisma.accountPayable.findUnique({ where: { id: finedPayable.id } });
  assert.equal(adjustedPayableState.status, "SETTLED");
  assert.equal(Number(adjustedPayableState.paidAmount), 2100, "Paid amount includes the actual cash fine");
  assert.equal(Number(adjustedPayableState.settlementHistory[0].amount), 2100, "History records cash including the fine");
  const finedPayableJournal = await prisma.journalEntry.findUnique({
    where: { idempotencyKey: `SUPPLIER_PAYMENT:PAY-FINE-${timestamp}` },
    include: { lines: { include: { account: true } } },
  });
  assert.equal(Number(finedPayableJournal.totalDebit), 2100);
  assert.equal(Number(finedPayableJournal.totalCredit), 2100);
  assert.equal(Number(finedPayableJournal.lines.find((line) => line.account.accountCode === "6700").debit), 100);
  assert.equal(Number(finedPayableJournal.lines.find((line) => line.account.accountCode === "1120").credit), 2100);
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 496100, "Treasury decreases by the actual Rs 2,100 payment");

  // 5. Test Receivable Settle + Duplicate Check + Revert
  const testReceivable = await prisma.accountReceivable.create({
    data: {
      title: `Store B2B Inflow Test ${timestamp}`,
      payerName: "Direct B2B Buyer",
      category: "B2B_BULK_SALE",
      totalAmount: 25000,
      receivedAmount: 0,
      remainingBalance: 25000,
      status: "UNPAID"
    }
  });

  const collectReq = {
    body: {
      receivableId: testReceivable.id,
      amount: "25000",
      toAccountId: testAccount.id,
      notes: "Collection test",
      partial: false,
      idempotencyKey: `REC-FIRST-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" }
  };

  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(collectReq, res);
  assert.equal(resStatus, 200, "Receivable collection should succeed");
  assert.equal(resJson.success, true);
  const settledRec = await prisma.accountReceivable.findUnique({ where: { id: testReceivable.id } });
  assert.equal(settledRec.status, "SETTLED");

  // Verify duplicate collect gives 409
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(collectReq, res);
  assert.equal(resStatus, 409, "Duplicate collection must return 409 Conflict");
  assert.ok(resJson.alreadySettled || resJson.alreadyProcessed, "Must return alreadySettled or alreadyProcessed true");

  // 6. Revert Receivable Settlement
  const revertRecReq = {
    headers: { "idempotency-key": `REVERT-RECEIVABLE-${timestamp}` },
    body: {
      type: "RECEIVABLE",
      recordId: testReceivable.id,
      correctionMode: "RETURNED_FUNDS",
      evidenceReference: `BANK-BOUNCE-${timestamp}`,
      revertReason: "Bounced direct check"
    },
    get: () => null,
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", accountId: "test-admin", role: "ADMIN", email: "admin@aama.com" }
  };

  resStatus = 200;
  resJson = null;
  await financialController.revertSettlement(revertRecReq, res);
  assert.equal(resStatus, 202, "Receivable revert should be accepted");
  assert.equal(resJson.approvalRequest.status, "PENDING");
  await reviewAccountingActionApproval({
    approvalId: resJson.approvalRequest.id,
    decision: "APPROVE",
    reason: "Independent Admin approved the receivable correction.",
    actor: { accountId: "test-review-admin", role: "ADMIN" },
  });

  // 5a. A discount given closes the receivable based on cash plus discount.
  const discountedReceivable = await prisma.accountReceivable.create({
    data: {
      title: `Discounted Receivable ${timestamp}`,
      payerName: "Discount Customer",
      totalAmount: 2000,
      receivedAmount: 0,
      remainingBalance: 2000,
      status: "UNPAID",
    },
  });
  req = {
    body: {
      receivableId: discountedReceivable.id,
      amount: "1800",
      adjustmentType: "DISCOUNT",
      adjustmentAmount: "200",
      toAccountId: testAccount.id,
      idempotencyKey: `REC-DISCOUNT-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
  };
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resJson.success, true, "Discounted receivable collection should succeed");
  let adjustedReceivableState = await prisma.accountReceivable.findUnique({ where: { id: discountedReceivable.id } });
  assert.equal(adjustedReceivableState.status, "SETTLED");
  assert.equal(Number(adjustedReceivableState.receivedAmount), 1800, "Received amount tracks actual cash");
  assert.equal(Number(adjustedReceivableState.remainingBalance), 0);
  assert.equal(Number(adjustedReceivableState.collectionHistory[0].amount), 1800, "History records cash received");
  assert.equal(Number(adjustedReceivableState.collectionHistory[0].settlementAmount), 2000);
  const discountedReceivableJournal = await prisma.journalEntry.findUnique({
    where: { idempotencyKey: `CUSTOMER_PAYMENT:REC-DISCOUNT-${timestamp}` },
    include: { lines: { include: { account: true } } },
  });
  assert.equal(Number(discountedReceivableJournal.totalDebit), 2000);
  assert.equal(Number(discountedReceivableJournal.totalCredit), 2000);
  assert.equal(Number(discountedReceivableJournal.lines.find((line) => line.account.accountCode === "6700").debit), 200);
  assert.equal(Number(discountedReceivableJournal.lines.find((line) => line.account.accountCode === "1120").debit), 1800);
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 497900, "Treasury increases by the actual Rs 1,800 receipt");

  // 5b. A fine received adds to cash while clearing the original receivable.
  const finedReceivable = await prisma.accountReceivable.create({
    data: {
      title: `Fined Receivable ${timestamp}`,
      payerName: "Late Customer",
      totalAmount: 2000,
      receivedAmount: 0,
      remainingBalance: 2000,
      status: "UNPAID",
    },
  });
  req = {
    body: {
      receivableId: finedReceivable.id,
      amount: "2100",
      adjustmentType: "FINE",
      adjustmentAmount: "100",
      toAccountId: testAccount.id,
      idempotencyKey: `REC-FINE-${timestamp}`,
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
  };
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resJson.success, true, "Fined receivable collection should succeed");
  adjustedReceivableState = await prisma.accountReceivable.findUnique({ where: { id: finedReceivable.id } });
  assert.equal(adjustedReceivableState.status, "SETTLED");
  assert.equal(Number(adjustedReceivableState.receivedAmount), 2100, "Received amount includes the actual cash fine");
  assert.equal(Number(adjustedReceivableState.collectionHistory[0].amount), 2100, "History records cash including the fine");
  const finedReceivableJournal = await prisma.journalEntry.findUnique({
    where: { idempotencyKey: `CUSTOMER_PAYMENT:REC-FINE-${timestamp}` },
    include: { lines: { include: { account: true } } },
  });
  assert.equal(Number(finedReceivableJournal.totalDebit), 2100);
  assert.equal(Number(finedReceivableJournal.totalCredit), 2100);
  assert.equal(Number(finedReceivableJournal.lines.find((line) => line.account.accountCode === "8100").credit), 100);
  assert.equal(Number(finedReceivableJournal.lines.find((line) => line.account.accountCode === "1120").debit), 2100);
  updatedAccount = await prisma.financialAccount.findUnique({ where: { id: testAccount.id } });
  assert.equal(Number(updatedAccount.currentBalance), 500000, "Treasury increases by the actual Rs 2,100 receipt");

  // 7. Test Multiple Partial Collections for Single Receivable + Duplicate Transaction Prevention
  const multiReceivable = await prisma.accountReceivable.create({
    data: {
      title: `Multi-Installment Customer Due ${timestamp}`,
      payerName: "Retail Store Chain",
      category: "CUSTOMER_RECEIVABLE",
      totalAmount: 30000,
      receivedAmount: 0,
      remainingBalance: 30000,
      status: "UNPAID"
    }
  });

  const txKey1 = `COLL-TEST-1-${timestamp}`;
  // 7a. First installment: Rs 10,000
  req = {
    body: {
      receivableId: multiReceivable.id,
      amount: "10000",
      toAccountId: testAccount.id,
      notes: "First installment: Cheque",
      idempotencyKey: txKey1,
      partial: true
    },
    user: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" },
    auth: { id: "test-admin", role: "ADMIN", email: "admin@aama.com" }
  };
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 200, "First installment collection of Rs 10,000 should succeed");
  let recState = await prisma.accountReceivable.findUnique({ where: { id: multiReceivable.id } });
  assert.equal(Number(recState.receivedAmount), 10000);
  assert.equal(Number(recState.remainingBalance), 20000);
  assert.equal(recState.status, "PARTIALLY_RECEIVED");

  // 7b. Attempt duplicate execution of the exact same transaction (same idempotencyKey) -> Expect 409 Conflict
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 409, "Duplicate transaction with same idempotencyKey must be rejected with 409");
  assert.equal(resJson.alreadyProcessed, true);

  // 7c. Reusing the key with a changed amount must conflict.
  req.body.amount = "9999";
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 409, "Changed-payload reuse of an idempotency key must conflict");
  assert.equal(resJson.code, "IDEMPOTENCY_KEY_CONFLICT");

  // 7d. Rapid duplicate click with a new key remains rejected by the debounce guard.
  req.body.amount = "10000";
  req.body.idempotencyKey = `COLL-TEST-DEBOUNCE-${timestamp}`;
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 409, "Rapid duplicate transaction must be rejected with 409");
  assert.equal(resJson.alreadyProcessed, true);

  // 7e. Legitimate second installment: Rs 15,000 (different payment event with unique key)
  const txKey2 = `COLL-TEST-2-${timestamp}`;
  req.body.amount = "15000";
  req.body.idempotencyKey = txKey2;
  req.body.notes = "Second installment: Bank Transfer";
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 200, "Legitimate second partial collection of Rs 15,000 should succeed");
  recState = await prisma.accountReceivable.findUnique({ where: { id: multiReceivable.id } });
  assert.equal(Number(recState.receivedAmount), 25000);
  assert.equal(Number(recState.remainingBalance), 5000);
  assert.equal(recState.status, "PARTIALLY_RECEIVED");

  // 7f. Final installment: Rs 5,000 -> completes to SETTLED
  const txKey3 = `COLL-TEST-3-${timestamp}`;
  req.body.amount = "5000";
  req.body.idempotencyKey = txKey3;
  req.body.notes = "Final installment: Cash";
  resStatus = 200;
  resJson = null;
  await financialController.collectReceivable(req, res);
  assert.equal(resStatus, 200, "Final installment should succeed");
  recState = await prisma.accountReceivable.findUnique({ where: { id: multiReceivable.id } });
  assert.equal(Number(recState.receivedAmount), 30000);
  assert.equal(Number(recState.remainingBalance), 0);
  assert.equal(recState.status, "SETTLED");

  await prisma.financialAccount.update({
    where: { id: testAccount.id },
    data: { status: "INACTIVE" },
  });

  console.log("ALL IDEMPOTENCY, MULTI-PARTIAL & REVERSION TESTS PASSED PERFECTLY!");
});
