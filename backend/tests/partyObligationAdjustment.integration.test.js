import "../utils/requireIntegrationDatabaseSafety.js";
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { prisma } from "../config/db.js";
import { ensureStandardChartOfAccounts } from "../services/accountingPostingEngine.js";
import { applyOpenPartyObligationAdjustment } from "../services/partyObligationAdjustmentService.js";
import { verifyIntegrationDatabaseIdentity } from "../utils/integrationDatabaseSafety.js";

test("open party obligation adjustment updates document, posts GL, and records audit atomically", {
  skip: process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1",
}, async () => {
  await verifyIntegrationDatabaseIdentity(prisma);

  const suffix = randomUUID();
  const partyId = randomUUID();
  const documentId = randomUUID();
  const approvalId = randomUUID();
  const requestKey = `TEST-PARTY-OBLIGATION:${suffix}`;
  const journalKey = `PARTY_OPEN_OBLIGATION_ADJUSTMENT:${approvalId}`;
  const rollbackSignal = new Error("Rollback open party obligation adjustment fixture.");
  let observedJournalId;

  await assert.rejects(
    prisma.$transaction(async (tx) => {
      await ensureStandardChartOfAccounts(tx);
      const offsetAccounts = await Promise.all([
        tx.account.findUniqueOrThrow({ where: { accountCode: "6430" } }),
        tx.account.findUniqueOrThrow({ where: { accountCode: "6440" } }),
      ]);
      await tx.accountingParty.create({
        data: {
          id: partyId,
          partyType: "DISTRIBUTOR",
          sourceEntityId: suffix,
          displayName: `Obligation integration ${suffix}`,
        },
      });
      await tx.accountingDocument.create({
        data: {
          id: documentId,
          documentType: "BILL",
          documentNumber: `TEST-OBL-${suffix}`,
          partyId,
          side: "PAYABLE",
          sourceType: "DISTRIBUTOR_TARGET_BONUS",
          sourceId: suffix,
          currency: "NPR",
          originalAmount: "100.00",
          allocatedAmount: "25.00",
          remainingAmount: "75.00",
          status: "PARTIALLY_PAID",
        },
      });
      await tx.accountingActionApproval.create({
        data: {
          id: approvalId,
          actionType: "PARTY_OPEN_OBLIGATION_ADJUSTMENT",
          requestKey,
          payloadHash: "a".repeat(64),
          payload: {},
          makerAccountId: "integration-maker",
          makerRole: "ADMIN",
        },
      });

      await assert.rejects(
        applyOpenPartyObligationAdjustment({
          approvalId,
          documentId,
          adjustmentAmount: "-80.00",
          expectedOriginalAmount: "100.00",
          expectedAllocatedAmount: "25.00",
          expectedRemainingAmount: "75.00",
          offsetAllocations: [
            { accountId: offsetAccounts[0].id, amount: "50.00" },
            { accountId: offsetAccounts[1].id, amount: "30.00" },
          ],
          reason: "Test amount below already allocated funds",
          evidenceReference: "TEST-EVIDENCE",
          adjustedByAccountId: "integration-maker",
          approvedByAccountId: "integration-reviewer",
          client: tx,
        }),
        (error) => error.code === "ADJUSTMENT_BELOW_ALLOCATED_AMOUNT",
      );

      const result = await applyOpenPartyObligationAdjustment({
        approvalId,
        documentId,
        adjustmentAmount: "20.00",
        expectedOriginalAmount: "100.00",
        expectedAllocatedAmount: "25.00",
        expectedRemainingAmount: "75.00",
        offsetAllocations: [
          { accountId: offsetAccounts[0].id, amount: "12.00" },
          { accountId: offsetAccounts[1].id, amount: "8.00" },
        ],
        reason: "Corrected from approved source invoice",
        evidenceReference: "INVOICE-TEST-120",
        adjustedByAccountId: "integration-maker",
        approvedByAccountId: "integration-reviewer",
        client: tx,
      });
      observedJournalId = result.journalEntryId;

      assert.equal(result.amountBefore, "100.00");
      assert.equal(result.amountAfter, "120.00");
      assert.equal(result.remainingBefore, "75.00");
      assert.equal(result.remainingAfter, "95.00");
      assert.equal(result.status, "PARTIALLY_PAID");

      const updatedDocument = await tx.accountingDocument.findUnique({ where: { id: documentId } });
      assert.equal(updatedDocument.originalAmount.toFixed(2), "120.00");
      assert.equal(updatedDocument.allocatedAmount.toFixed(2), "25.00");
      assert.equal(updatedDocument.remainingAmount.toFixed(2), "95.00");

      const journal = await tx.journalEntry.findUnique({
        where: { idempotencyKey: journalKey },
        include: { lines: { include: { account: true } } },
      });
      assert.ok(journal);
      assert.equal(journal.status, "POSTED");
      assert.equal(journal.totalDebit.toFixed(2), "20.00");
      assert.equal(journal.totalCredit.toFixed(2), "20.00");
      assert.deepEqual(
        journal.lines.map(({ account, debit, credit }) => ({
          accountCode: account.accountCode,
          debit: debit.toFixed(2),
          credit: credit.toFixed(2),
        })).sort((left, right) => left.accountCode.localeCompare(right.accountCode)),
        [
          { accountCode: "2190", debit: "0.00", credit: "20.00" },
          { accountCode: "6430", debit: "12.00", credit: "0.00" },
          { accountCode: "6440", debit: "8.00", credit: "0.00" },
        ].sort((left, right) => left.accountCode.localeCompare(right.accountCode)),
      );

      const adjustment = await tx.accountingDocumentAdjustment.findUnique({
        where: { approvalId },
        include: { offsetLines: { include: { account: true } } },
      });
      assert.ok(adjustment);
      assert.equal(adjustment.amountBefore.toFixed(2), "100.00");
      assert.equal(adjustment.amountAfter.toFixed(2), "120.00");
      assert.equal(adjustment.offsetLines.length, 2);
      assert.equal(adjustment.adjustedByAccountId, "integration-maker");
      assert.equal(adjustment.approvedByAccountId, "integration-reviewer");

      throw rollbackSignal;
    }),
    (error) => error === rollbackSignal,
  );

  assert.ok(observedJournalId);
  assert.equal(await prisma.accountingDocument.findUnique({ where: { id: documentId } }), null);
  assert.equal(await prisma.journalEntry.findUnique({ where: { idempotencyKey: journalKey } }), null);
  assert.equal(await prisma.accountingDocumentAdjustment.findUnique({ where: { approvalId } }), null);
  assert.equal(await prisma.accountingActionApproval.findUnique({ where: { id: approvalId } }), null);
});
