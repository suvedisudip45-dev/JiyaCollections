import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { createAccountingDocument } from "./accountingSubledgerService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { recordSystemAudit } from "./auditService.js";

const fail = (message, statusCode = 400, code = "DISTRIBUTOR_SALARY_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

export const saveDistributorSalaryPlan = async ({
  distributorId,
  monthlyAmount,
  effectiveFrom = new Date(),
  notes = null,
  createdBy = null,
  actorContext = {},
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const amount = new Prisma.Decimal(String(monthlyAmount ?? ""));
  if (!amount.isFinite() || amount.isNegative() || amount.isZero()) {
    throw fail("Monthly salary must be a positive amount.");
  }
  const normalizedAmount = amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const startsAt = new Date(effectiveFrom);
  if (!Number.isFinite(startsAt.getTime())) throw fail("Salary effective date must be valid.");

  return client.$transaction(async (tx) => {
    const distributor = await tx.distributor.findUnique({ where: { id: distributorId }, select: { id: true } });
    if (!distributor) throw fail("Distributor profile not found.", 404, "DISTRIBUTOR_NOT_FOUND");
    const current = await tx.distributorSalaryPlan.findFirst({
      where: { distributorId, status: "ACTIVE", effectiveUntil: null },
      orderBy: { effectiveFrom: "desc" },
    });
    if (current && startsAt <= current.effectiveFrom) {
      throw fail("A revised salary plan must start after the current plan.", 409, "SALARY_PLAN_CONFLICT");
    }
    if (current) {
      await tx.distributorSalaryPlan.update({
        where: { id: current.id },
        data: { effectiveUntil: new Date(startsAt.getTime() - 1) },
      });
    }
    const plan = await tx.distributorSalaryPlan.create({
      data: {
        distributorId,
        periodType: "MONTHLY",
        monthlyAmount: normalizedAmount,
        effectiveFrom: startsAt,
        notes: typeof notes === "string" ? notes.trim().slice(0, 1000) || null : null,
        createdBy,
      },
    });
    await recordSystemAudit({
      ...actorContext,
      actorId: createdBy,
      actorRole: "ADMIN",
      portalSource: "ADMIN",
    }, {
      action: "DISTRIBUTOR_SALARY_PLAN_CREATED",
      entityType: "DistributorSalaryPlan",
      entityId: plan.id,
      afterState: { distributorId, monthlyAmount: normalizedAmount.toFixed(2), effectiveFrom: startsAt },
    }, { client: tx });
    return plan;
  });
};

export const getDistributorSalaryPlans = async ({ distributorId = null, client = prisma } = {}) =>
  client.distributorSalaryPlan.findMany({
    where: distributorId ? { distributorId } : {},
    orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
  });

export const accrueClosedDistributorSalary = async ({
  distributorId,
  distributorName,
  now = new Date(),
  client = prisma,
  journalPoster = postJournalEntry,
} = {}) => {
  if (!distributorId || !distributorName) throw fail("Distributor details are required.");
  const plans = await client.distributorSalaryPlan.findMany({
    where: { distributorId, status: "ACTIVE", effectiveFrom: { lt: now } },
    orderBy: { effectiveFrom: "asc" },
  });
  const results = [];
  const currentMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  for (const plan of plans) {
    let periodStart = new Date(Date.UTC(
      plan.effectiveFrom.getUTCFullYear(),
      plan.effectiveFrom.getUTCMonth(),
      1,
    ));
    while (periodStart < currentMonthStart) {
      const nextPeriodStart = new Date(Date.UTC(
        periodStart.getUTCFullYear(),
        periodStart.getUTCMonth() + 1,
        1,
      ));
      const periodEnd = new Date(nextPeriodStart.getTime() - 1);
      const inclusivePlanEnd = plan.effectiveUntil
        ? new Date(new Date(plan.effectiveUntil).getTime() + 1)
        : null;
      const activeStart = new Date(Math.max(periodStart.getTime(), new Date(plan.effectiveFrom).getTime()));
      const activeEnd = new Date(Math.min(
        nextPeriodStart.getTime(),
        inclusivePlanEnd ? inclusivePlanEnd.getTime() : nextPeriodStart.getTime(),
      ));
      if (activeEnd <= activeStart) {
        periodStart = nextPeriodStart;
        continue;
      }

      const fullPeriodAmount = new Prisma.Decimal(String(plan.monthlyAmount));
      const periodMilliseconds = nextPeriodStart.getTime() - periodStart.getTime();
      const activeMilliseconds = activeEnd.getTime() - activeStart.getTime();
      const amount = fullPeriodAmount.mul(activeMilliseconds).div(periodMilliseconds)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (amount.isZero()) {
        periodStart = nextPeriodStart;
        continue;
      }
      const idempotencyKey = `DISTRIBUTOR_SALARY_EARNING:${plan.id}:${periodStart.toISOString().slice(0, 7)}`;
      const accruePeriod = async (tx) => {
        const prior = await tx.distributorSalaryEarning.findUnique({ where: { idempotencyKey } });
        if (prior) return prior;

        const snapshot = {
          planId: plan.id,
          period: periodStart.toISOString().slice(0, 7),
          monthlyAmount: fullPeriodAmount.toFixed(2),
          amount: amount.toFixed(2),
          effectiveFrom: plan.effectiveFrom.toISOString(),
          effectiveUntil: plan.effectiveUntil?.toISOString() || null,
          activeFrom: activeStart.toISOString(),
          activeUntil: new Date(activeEnd.getTime() - 1).toISOString(),
        };
        const earning = await tx.distributorSalaryEarning.create({
          data: {
            distributorId,
            planId: plan.id,
            periodStart,
            periodEnd,
            amount,
            idempotencyKey,
            snapshot,
          },
        });
        const party = await ensureAccountingParty({
          partyType: "DISTRIBUTOR",
          sourceEntityId: distributorId,
          displayName: distributorName,
        }, { client: tx });
        const journal = await journalPoster({
          transactionDate: periodEnd,
          sourceType: "DISTRIBUTOR_SALARY_EARNING",
          sourceId: earning.id,
          idempotencyKey,
          referenceNumber: `DIST-SALARY-${earning.id.slice(-8)}`,
          description: `Distributor monthly salary for ${periodStart.toISOString().slice(0, 7)}`,
          lines: [
            { mappingKey: "DISTRIBUTOR_SALARY_EXPENSE", debit: amount, credit: 0, description: "Distributor monthly salary expense", accountingPartyId: party.id },
            { mappingKey: "DISTRIBUTOR_PAYABLE", debit: 0, credit: amount, description: "Distributor monthly salary payable", accountingPartyId: party.id },
          ],
          client: tx,
        });
        const document = await createAccountingDocument({
          documentType: "BILL",
          documentNumber: `DIST-SALARY-${earning.id}`,
          partyId: party.id,
          side: "PAYABLE",
          sourceType: "DISTRIBUTOR_SALARY_EARNING",
          sourceId: earning.id,
          issueDate: periodEnd,
          amount,
          idempotencyKey,
          notes: JSON.stringify(snapshot),
        }, { client: tx });
        return tx.distributorSalaryEarning.update({
          where: { id: earning.id },
          data: { accountingDocumentId: document.id, journalEntryId: journal.id },
        });
      };
      results.push(typeof client.$transaction === "function"
        ? await client.$transaction(accruePeriod)
        : await accruePeriod(client));
      periodStart = nextPeriodStart;
    }
  }
  return results;
};
