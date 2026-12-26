import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { createAccountingDocument } from "./accountingSubledgerService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { recordSystemAudit } from "./auditService.js";

const CLAIM_DECISIONS = new Set([
  "COMPANY_COMPENSATION",
  "DISTRIBUTOR_LIABILITY",
  "NO_FINANCIAL_SETTLEMENT",
  "REJECTED",
]);
const ELIGIBLE_DISCREPANCY_TYPES = [
  "TRANSIT_LOSS",
  "MISSING",
  "STITCH_DAMAGE",
  "DELIVERY_DAMAGE",
  "OTHER_DAMAGE",
  "SHORT_RECEIPT",
];
const fail = (message, code, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const cleanText = (value) => String(value ?? "").trim();

const normalizeEvidence = (value) => {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 10) {
    throw fail("Evidence must contain up to ten references.", "INVALID_DAMAGE_LOSS_EVIDENCE");
  }
  const entries = value.map(cleanText).filter(Boolean);
  if (entries.some((entry) => entry.length > 2048)) {
    throw fail("Evidence references cannot exceed 2048 characters.", "INVALID_DAMAGE_LOSS_EVIDENCE");
  }
  return entries;
};

const prepareDecision = (input) => {
  const distributorId = cleanText(input.distributorId);
  const discrepancyId = cleanText(input.discrepancyId);
  const requestKey = cleanText(input.requestKey);
  const decision = cleanText(input.decision).toUpperCase();
  const reason = cleanText(input.reason);
  if (!distributorId || !discrepancyId) throw fail("Distributor and discrepancy are required.", "INVALID_DAMAGE_LOSS_REVIEW");
  if (!requestKey || requestKey.length > 140) throw fail("A request key of at most 140 characters is required.", "INVALID_DAMAGE_LOSS_REQUEST_KEY");
  if (!CLAIM_DECISIONS.has(decision)) throw fail("Unsupported damage/loss decision.", "INVALID_DAMAGE_LOSS_DECISION");
  if (!reason || reason.length > 2000) throw fail("A reason of at most 2000 characters is required.", "INVALID_DAMAGE_LOSS_REASON");

  let amount;
  try {
    amount = new Prisma.Decimal(String(input.amount ?? 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  } catch {
    throw fail("Amount must be a valid non-negative monetary value.", "INVALID_DAMAGE_LOSS_AMOUNT");
  }
  if (!amount.isFinite() || amount.isNegative()) throw fail("Amount must be a valid non-negative monetary value.", "INVALID_DAMAGE_LOSS_AMOUNT");
  if (amount.greaterThan("999999999999999999.99")) {
    throw fail("Amount exceeds the supported accounting precision.", "INVALID_DAMAGE_LOSS_AMOUNT");
  }
  const financiallySettled = ["COMPANY_COMPENSATION", "DISTRIBUTOR_LIABILITY"].includes(decision);
  if (financiallySettled && amount.lessThanOrEqualTo(0)) {
    throw fail("A positive amount is required for a financial decision.", "INVALID_DAMAGE_LOSS_AMOUNT");
  }
  if (!financiallySettled && !amount.isZero()) {
    throw fail("Non-financial decisions must have an amount of zero.", "INVALID_DAMAGE_LOSS_AMOUNT");
  }

  const evidence = normalizeEvidence(input.evidence);
  const hashPayload = {
    distributorId,
    discrepancyId,
    decision,
    amount: amount.toFixed(2),
    reason,
    evidence,
  };
  return {
    ...hashPayload,
    amount,
    requestKey,
    requestHash: createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex"),
  };
};

const auditActor = (actor) => ({
  actorId: actor.accountId,
  actorRole: "ADMIN",
  portalSource: "ADMIN",
  ipAddress: actor.ipAddress || null,
  userAgent: actor.userAgent || null,
  correlationId: actor.correlationId || null,
});

export const listAdminDistributorDamageLossCases = async (distributorId, { client = prisma } = {}) => {
  const normalizedDistributorId = cleanText(distributorId);
  if (!normalizedDistributorId) throw fail("Distributor ID is required.", "DISTRIBUTOR_ID_REQUIRED");
  const distributor = await client.distributor.findUnique({
    where: { id: normalizedDistributorId },
    select: { id: true },
  });
  if (!distributor) throw fail("Distributor not found.", "DISTRIBUTOR_NOT_FOUND", 404);

  const [discrepancies, claims] = await Promise.all([
    client.inventoryDiscrepancy.findMany({
      where: {
        distributorId: normalizedDistributorId,
        discrepancyType: { in: ELIGIBLE_DISCREPANCY_TYPES },
        status: { in: ["OPEN", "UNDER_REVIEW", "RESOLVED"] },
        distributorDamageLossClaim: { is: null },
        damageClaimLine: { is: null },
      },
      include: {
        inventorySku: {
          select: {
            id: true,
            sizeKey: true,
            colorKey: true,
            product: { select: { name: true } },
          },
        },
        stockTransfer: { select: { id: true } },
        investigationReviews: { orderBy: { createdAt: "desc" }, take: 5 },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    client.distributorDamageLossClaim.findMany({
      where: { distributorId: normalizedDistributorId },
      include: {
        discrepancy: {
          select: {
            id: true,
            discrepancyType: true,
            quantity: true,
            details: true,
            inventorySku: {
              select: { sizeKey: true, colorKey: true, product: { select: { name: true } } },
            },
          },
        },
        journalEntry: { select: { id: true, journalNumber: true, status: true } },
        accountingDocument: {
          select: { id: true, documentNumber: true, documentType: true, side: true, originalAmount: true, status: true },
        },
      },
      orderBy: { reviewedAt: "desc" },
      take: 200,
    }),
  ]);
  return { discrepancies, claims };
};

export const reviewDistributorDamageLossCase = async (input, actor, {
  client = prisma,
  partyResolver = ensureAccountingParty,
  journalPoster = postJournalEntry,
  documentService = createAccountingDocument,
  auditWriter = recordSystemAudit,
} = {}) => {
  const payload = prepareDecision(input);
  const actorAccountId = cleanText(actor?.accountId);
  if (!actorAccountId) throw fail("An authenticated administrator is required.", "ADMIN_ACTOR_REQUIRED", 403);
  const idempotencyKey = `DAMAGE_CLAIM_REVIEW:${payload.requestKey}`;

  const execute = () => client.$transaction(async (tx) => {
    const prior = await tx.distributorDamageLossClaim.findUnique({ where: { requestKey: payload.requestKey } });
    if (prior) {
      if (prior.requestHash !== payload.requestHash) {
        throw fail("This request key was already used with different review details.", "IDEMPOTENCY_CONFLICT", 409);
      }
      return { claim: prior, replayed: true };
    }

    const discrepancy = await tx.inventoryDiscrepancy.findFirst({
      where: {
        id: payload.discrepancyId,
        distributorId: payload.distributorId,
        discrepancyType: { in: ELIGIBLE_DISCREPANCY_TYPES },
        status: { in: ["OPEN", "UNDER_REVIEW", "RESOLVED"] },
        distributorDamageLossClaim: { is: null },
      },
      include: { damageClaimLine: { select: { id: true } } },
    });
    if (!discrepancy) throw fail("The discrepancy is unavailable for financial review.", "DAMAGE_LOSS_DISCREPANCY_NOT_FOUND", 404);
    if (discrepancy.damageClaimLine) {
      throw fail("This discrepancy is already part of a manufacturer claim.", "DAMAGE_LOSS_CLAIM_CONFLICT", 409);
    }
    const storedEvidence = Array.isArray(discrepancy.evidence)
      ? discrepancy.evidence.map(cleanText).filter(Boolean)
      : typeof discrepancy.evidence === "string" && cleanText(discrepancy.evidence)
        ? [cleanText(discrepancy.evidence)]
        : [];
    const claimEvidence = [...new Set([...storedEvidence, ...(payload.evidence || [])])];
    if (["COMPANY_COMPENSATION", "DISTRIBUTOR_LIABILITY"].includes(payload.decision) && claimEvidence.length === 0) {
      throw fail("Financial damage/loss decisions require supporting evidence.", "DAMAGE_LOSS_EVIDENCE_REQUIRED");
    }
    if (payload.decision !== "REJECTED" && !actorAccountId) {
      throw fail("An authenticated administrator is required.", "ADMIN_ACTOR_REQUIRED", 403);
    }

    const status = payload.decision === "REJECTED"
      ? "REJECTED"
      : payload.decision === "NO_FINANCIAL_SETTLEMENT"
        ? "NO_FINANCIAL_SETTLEMENT"
        : "POSTING";
    const claim = await tx.distributorDamageLossClaim.create({
      data: {
        id: randomUUID(),
        distributorId: payload.distributorId,
        discrepancyId: payload.discrepancyId,
        requestKey: payload.requestKey,
        requestHash: payload.requestHash,
        decision: payload.decision,
        status,
        amount: payload.amount,
        reason: payload.reason,
        evidence: claimEvidence.length ? claimEvidence : Prisma.DbNull,
        reviewedByAccountId: actorAccountId,
      },
    });

    let updatedClaim = claim;
    if (status === "POSTING") {
      const distributor = await tx.distributor.findUniqueOrThrow({
        where: { id: payload.distributorId },
        select: { id: true, name: true },
      });
      const party = await partyResolver({
        partyType: "DISTRIBUTOR",
        sourceEntityId: distributor.id,
        displayName: distributor.name,
      }, { client: tx });
      const compensation = payload.decision === "COMPANY_COMPENSATION";
      const journalEntry = await journalPoster({
        transactionDate: new Date(),
        sourceType: "DISTRIBUTOR_DAMAGE_LOSS_CLAIM",
        sourceId: claim.id,
        idempotencyKey: `DISTRIBUTOR_DAMAGE_LOSS_CLAIM:${claim.id}`,
        referenceNumber: claim.id,
        description: compensation
          ? `Company-approved distributor damage/loss compensation: ${distributor.name}`
          : `Distributor damage/loss liability: ${distributor.name}`,
        createdBy: actorAccountId,
        lines: compensation
          ? [
              { mappingKey: "INVENTORY_DAMAGE_LOSS", debit: payload.amount, credit: 0 },
              { mappingKey: "DISTRIBUTOR_PAYABLE", debit: 0, credit: payload.amount, accountingPartyId: party.id },
            ]
          : [
              { mappingKey: "DISTRIBUTOR_DAMAGE_RECEIVABLE", debit: payload.amount, credit: 0, accountingPartyId: party.id },
              { mappingKey: "INVENTORY_DAMAGE_LOSS", debit: 0, credit: payload.amount },
            ],
        client: tx,
        afterPost: async (accountingTx, postedEntry) => {
          const document = await documentService({
            documentType: compensation ? "BILL" : "INVOICE",
            documentNumber: `${compensation ? "DLC-BILL" : "DLC-INV"}-${claim.id}`,
            partyId: party.id,
            side: compensation ? "PAYABLE" : "RECEIVABLE",
            sourceType: "DISTRIBUTOR_DAMAGE_LOSS_CLAIM",
            sourceId: claim.id,
            amount: payload.amount,
            notes: payload.reason,
            idempotencyKey: `DISTRIBUTOR_DAMAGE_LOSS_CLAIM_DOC:${claim.id}`,
          }, { client: accountingTx });
          updatedClaim = await accountingTx.distributorDamageLossClaim.update({
            where: { id: claim.id },
            data: {
              status: "POSTED",
              journalEntryId: postedEntry.id,
              accountingDocumentId: document.id,
            },
          });
        },
      });
      if (updatedClaim.status !== "POSTED") {
        updatedClaim = await tx.distributorDamageLossClaim.update({
          where: { id: claim.id },
          data: { status: "POSTED", journalEntryId: journalEntry.id },
        });
      }
    }

    const rejected = payload.decision === "REJECTED";
    const financialResponsibleParty = payload.decision === "COMPANY_COMPENSATION"
      ? "PLATFORM"
      : payload.decision === "DISTRIBUTOR_LIABILITY"
        ? "DISTRIBUTOR"
        : payload.decision === "NO_FINANCIAL_SETTLEMENT"
          ? "UNDETERMINED"
          : discrepancy.financialResponsibleParty;
    const discrepancyUpdate = {
      status: rejected ? "REJECTED" : "RESOLVED",
      reviewedBy: actorAccountId,
      resolution: `${payload.decision}: ${payload.reason}`,
      resolvedAt: new Date(),
    };
    if (!rejected) {
      discrepancyUpdate.financialResponsibleParty = financialResponsibleParty;
      discrepancyUpdate.responsiblePartyRole = payload.decision === "DISTRIBUTOR_LIABILITY"
        ? "DISTRIBUTOR"
        : payload.decision === "COMPANY_COMPENSATION"
          ? "PLATFORM"
          : null;
      discrepancyUpdate.responsiblePartyId = payload.decision === "DISTRIBUTOR_LIABILITY" ? payload.distributorId : null;
      discrepancyUpdate.platformLossAmount = payload.decision === "COMPANY_COMPENSATION" ? payload.amount : new Prisma.Decimal(0);
    }
    await tx.inventoryDiscrepancy.update({
      where: { id: discrepancy.id },
      data: discrepancyUpdate,
    });
    await tx.inventoryDiscrepancyReview.create({
      data: {
        discrepancyId: discrepancy.id,
        idempotencyKey,
        requestHash: payload.requestHash,
        reviewedBy: actorAccountId,
        notes: `${payload.decision}: ${payload.reason}`,
        evidence: claimEvidence.length ? claimEvidence : Prisma.DbNull,
      },
    });
    await auditWriter(auditActor(actor), {
      action: "DISTRIBUTOR_DAMAGE_LOSS_CASE_REVIEWED",
      entityType: "DistributorDamageLossClaim",
      entityId: claim.id,
      beforeState: {
        discrepancyId: discrepancy.id,
        discrepancyStatus: discrepancy.status,
        financialResponsibleParty: discrepancy.financialResponsibleParty,
      },
      afterState: {
        decision: payload.decision,
        status: updatedClaim.status,
        amount: payload.amount.toFixed(2),
        journalEntryId: updatedClaim.journalEntryId,
        accountingDocumentId: updatedClaim.accountingDocumentId,
      },
    }, { client: tx });

    return { claim: updatedClaim, replayed: false };
  });
  try {
    return await execute();
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const concurrent = await client.distributorDamageLossClaim.findUnique({
      where: { requestKey: payload.requestKey },
    });
    if (!concurrent) throw error;
    if (concurrent.requestHash !== payload.requestHash) {
      throw fail("This request key was already used with different review details.", "IDEMPOTENCY_CONFLICT", 409);
    }
    return { claim: concurrent, replayed: true };
  }
};
