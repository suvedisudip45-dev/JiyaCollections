import "../utils/requireMaintenanceDatabaseSafety.js";
import "dotenv/config";
import { prisma } from "../config/db.js";
import { backfillSettledCustomerReturnAccounting } from "../services/customerRefundAccountingService.js";

const applyChanges = process.argv.includes("--apply");
const confirmed = process.argv.includes("--confirm-customer-return-refund-backfill");
const returnIdArgument = process.argv.find((argument) => argument.startsWith("--return-id="));
const requestedReturnId = returnIdArgument?.slice("--return-id=".length).trim() || null;

const run = async () => {
  if (applyChanges && !confirmed) {
    throw new Error("Applying requires both --apply and --confirm-customer-return-refund-backfill.");
  }

  const payables = await prisma.accountPayable.findMany({
    where: {
      referenceType: "CUSTOMER_REFUND",
      status: { in: ["PARTIALLY_PAID", "SETTLED"] },
      paidAmount: { gt: 0 },
      ...(requestedReturnId ? { referenceId: requestedReturnId } : {}),
    },
    select: {
      referenceId: true,
      totalAmount: true,
      paidAmount: true,
      status: true,
    },
  });
  const candidates = [];
  const skipped = [];

  for (const payable of payables) {
    const journal = await prisma.journalEntry.findFirst({
      where: {
        sourceType: "SALES_RETURN",
        sourceId: payable.referenceId,
        status: "POSTED",
      },
      select: { id: true },
    });
    if (journal) continue;

    const returnRecord = await prisma.customerReturn.findUnique({
      where: { id: payable.referenceId },
      select: {
        id: true,
        lifecycleStatus: true,
        refundPayer: true,
        inspectionResult: true,
        inspectedAt: true,
        approvedRefundAmount: true,
        totalRefundAmount: true,
      },
    });
    const eligible = returnRecord?.inspectedAt &&
      ["RESTOCKABLE", "DAMAGED"].includes(String(returnRecord.inspectionResult || "").toUpperCase()) &&
      ["REFUND_PENDING", "REFUNDED"].includes(returnRecord.lifecycleStatus) &&
      ["ADMIN", null, undefined].includes(returnRecord.refundPayer);
    if (!eligible) {
      skipped.push({
        returnId: payable.referenceId,
        reason: "No accepted, inspected Admin-funded return is available.",
      });
      continue;
    }
    candidates.push({
      returnId: payable.referenceId,
      inspectedAt: returnRecord.inspectedAt,
      payableAmount: String(payable.totalAmount),
      paidAmount: String(payable.paidAmount),
      payableStatus: payable.status,
    });
  }

  console.log(JSON.stringify({
    mode: applyChanges ? "APPLY" : "DRY_RUN",
    scannedPaidRefundPayables: payables.length,
    missingJournalCandidates: candidates,
    skipped,
  }, null, 2));

  if (!applyChanges) return;

  const failures = [];
  for (const candidate of candidates) {
    try {
      const journal = await prisma.$transaction((tx) =>
        backfillSettledCustomerReturnAccounting({ client: tx, returnId: candidate.returnId })
      );
      console.log(`Backfilled return ${candidate.returnId} with journal ${journal.id}.`);
    } catch (error) {
      failures.push({ returnId: candidate.returnId, message: error.message });
      console.error(`Could not backfill return ${candidate.returnId}: ${error.message}`);
    }
  }

  if (failures.length) {
    console.error(JSON.stringify({ failures }, null, 2));
    process.exitCode = 1;
  }
};

run()
  .catch((error) => {
    console.error("Settled customer-return journal reconciliation failed:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
