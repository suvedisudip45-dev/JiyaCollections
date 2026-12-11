import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { createAccountingDocument } from "./accountingSubledgerService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { applyInventoryMovement, ensureInventoryLocation } from "./inventoryLedgerService.js";
import { planCanonicalTransferDispatch } from "./stockTransferService.js";

const fail = (message, code, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const normalizeText = (value) => String(value || "").trim();
const normalizeEvidence = (value) => {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 10) {
    throw fail("Damage claim evidence must be a list of up to ten references.", "INVALID_DAMAGE_CLAIM_EVIDENCE");
  }
  const evidence = value.map((entry) => normalizeText(entry)).filter(Boolean);
  if (evidence.some((entry) => entry.length > 2048)) {
    throw fail("Damage claim evidence references cannot exceed 2048 characters.", "INVALID_DAMAGE_CLAIM_EVIDENCE");
  }
  return evidence;
};

const resolveSource = async (tx, { sourceType, sourceId, distributorId, manufacturerId }) => {
  if (sourceType === "CUSTOMER_RETURN") {
    const source = await tx.customerReturn.findFirst({
      where: {
        id: sourceId,
        distributorId,
        lifecycleStatus: { in: ["RECEIVED_AT_WAREHOUSE", "REFUND_PENDING", "REFUNDED"] },
      },
      select: { id: true, distributorId: true, manufacturerId: true },
    });
    if (!source) throw fail("The customer return is not available for a distributor damage claim.", "DAMAGE_CLAIM_SOURCE_NOT_FOUND", 404);
    if (source.manufacturerId && source.manufacturerId !== manufacturerId) {
      throw fail("The selected manufacturer does not match the customer return.", "DAMAGE_CLAIM_MANUFACTURER_MISMATCH", 409);
    }
    const transfer = await tx.stockTransfer.findUnique({
      where: { customerReturnId: source.id },
      select: { id: true },
    });
    if (!transfer) throw fail("The customer return has no linked stock transfer.", "DAMAGE_CLAIM_TRANSFER_MISSING", 409);
    return { source, transferId: transfer.id, exchangeRequestId: null };
  }
  if (sourceType === "EXCHANGE") {
    const source = await tx.orderExchangeRequest.findFirst({
      where: {
        id: sourceId,
        distributorId,
        deliveryRoute: "NCM",
        status: { in: ["INSPECTED", "COMPLETED"] },
      },
      select: { id: true, distributorId: true, manufacturerId: true },
    });
    if (!source) throw fail("The exchange is not available for a distributor damage claim.", "DAMAGE_CLAIM_SOURCE_NOT_FOUND", 404);
    if (source.manufacturerId && source.manufacturerId !== manufacturerId) {
      throw fail("The selected manufacturer does not match the exchange.", "DAMAGE_CLAIM_MANUFACTURER_MISMATCH", 409);
    }
    const transfer = await tx.stockTransfer.findFirst({
      where: { exchangeRequestId: source.id, transferKind: "EXCHANGE_RETURN_INBOUND" },
      select: { id: true },
      orderBy: { createdAt: "desc" },
    });
    if (!transfer) throw fail("The exchange return has no linked custody transfer.", "DAMAGE_CLAIM_TRANSFER_MISSING", 409);
    return { source, transferId: transfer.id, exchangeRequestId: source.id };
  }
  throw fail("Damage claim source must be a customer return or exchange.", "INVALID_DAMAGE_CLAIM_SOURCE");
};

const prepareClaim = ({ requestKey, manufacturerId, sourceType, sourceId, discrepancyIds, reason, evidence }) => {
  const normalizedRequestKey = normalizeText(requestKey);
  if (!/^[A-Za-z0-9._:-]{1,191}$/.test(normalizedRequestKey)) {
    throw fail("A valid damage claim request key is required.", "DAMAGE_CLAIM_REQUEST_KEY_REQUIRED");
  }
  if (!normalizeText(manufacturerId) || !normalizeText(sourceId)) {
    throw fail("Manufacturer and source identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED");
  }
  if (!["CUSTOMER_RETURN", "EXCHANGE"].includes(sourceType)) {
    throw fail("Damage claim source must be a customer return or exchange.", "INVALID_DAMAGE_CLAIM_SOURCE");
  }
  if (!Array.isArray(discrepancyIds) || !discrepancyIds.length || discrepancyIds.length > 100) {
    throw fail("Select between one and 100 damaged discrepancies.", "INVALID_DAMAGE_CLAIM_LINES");
  }
  const normalizedIds = [...new Set(discrepancyIds.map(normalizeText).filter(Boolean))];
  if (normalizedIds.length !== discrepancyIds.length) {
    throw fail("Damage claim discrepancy IDs must be unique.", "INVALID_DAMAGE_CLAIM_LINES");
  }
  const normalizedReason = normalizeText(reason);
  if (!normalizedReason || normalizedReason.length > 2000) {
    throw fail("Damage claim reason is required and cannot exceed 2000 characters.", "INVALID_DAMAGE_CLAIM_REASON");
  }
  return {
    requestKey: normalizedRequestKey,
    manufacturerId: normalizeText(manufacturerId),
    sourceType,
    sourceId: normalizeText(sourceId),
    discrepancyIds: normalizedIds,
    reason: normalizedReason,
    evidence: normalizeEvidence(evidence),
  };
};

export const createManufacturerDamageClaim = async ({
  distributorId,
  actorId,
  input,
  client = prisma,
} = {}) => {
  if (!distributorId || !actorId) {
    throw fail("Distributor identity and actor are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  const prepared = prepareClaim(input || {});
  const execute = async (tx) => {
    const existing = await tx.manufacturerDamageClaim.findUnique({
      where: { requestKey: prepared.requestKey },
      include: { lines: true },
    });
    if (existing) {
      const replayHash = createHash("sha256").update(JSON.stringify({
        distributorId,
        manufacturerId: prepared.manufacturerId,
        sourceType: prepared.sourceType,
        sourceId: prepared.sourceId,
        discrepancyIds: prepared.discrepancyIds,
        reason: prepared.reason,
        evidence: prepared.evidence,
      })).digest("hex");
      if (existing.requestHash !== replayHash) {
        throw fail("Damage claim request key was already used for different details.", "DAMAGE_CLAIM_IDEMPOTENCY_CONFLICT", 409);
      }
      return { claim: existing, replayed: true };
    }

    const source = await resolveSource(tx, {
      sourceType: prepared.sourceType,
      sourceId: prepared.sourceId,
      distributorId,
      manufacturerId: prepared.manufacturerId,
    });
    const discrepancies = await tx.inventoryDiscrepancy.findMany({
      where: {
        id: { in: prepared.discrepancyIds },
        distributorId,
        stockTransferId: source.transferId,
        status: "OPEN",
        discrepancyType: { in: ["STITCH_DAMAGE", "DELIVERY_DAMAGE", "OTHER_DAMAGE"] },
        inventoryLocation: {
          is: {
            kind: "DAMAGED",
            distributorId,
            inventoryOwner: "PLATFORM",
            isActive: true,
          },
        },
        quantity: { gt: 0 },
      },
      select: {
        id: true,
        inventorySkuId: true,
        quantity: true,
        discrepancyType: true,
        evidence: true,
        details: true,
      },
    });
    if (discrepancies.length !== prepared.discrepancyIds.length) {
      throw fail("Every selected discrepancy must be open, damaged, and linked to this source.", "DAMAGE_CLAIM_DISCREPANCY_MISMATCH", 409);
    }

    const lines = [];
    for (const discrepancy of discrepancies) {
      const sku = await tx.inventorySku.findUnique({
        where: { id: discrepancy.inventorySkuId },
        select: { id: true, productId: true },
      });
      if (!sku) throw fail("A damaged claim SKU is unavailable.", "DAMAGE_CLAIM_SKU_MISSING", 409);
      const costLayer = await tx.manufacturerInventoryCostLayer.findFirst({
        where: {
          manufacturerId: prepared.manufacturerId,
          productId: sku.productId,
          inventorySkuId: sku.id,
        },
        orderBy: { createdAt: "desc" },
        select: { unitCogs: true },
      });
      if (!costLayer) {
        throw fail("No manufacturer cost layer exists for one damaged SKU.", "DAMAGE_CLAIM_COST_MISSING", 409);
      }
      const unitCost = new Prisma.Decimal(String(costLayer.unitCogs)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      const claimAmount = unitCost.mul(discrepancy.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      lines.push({
        discrepancyId: discrepancy.id,
        inventorySkuId: discrepancy.inventorySkuId,
        quantity: discrepancy.quantity,
        unitCost,
        claimAmount,
        damageType: discrepancy.discrepancyType,
        evidence: discrepancy.evidence,
      });
    }
    const totalClaimAmount = lines.reduce(
      (total, line) => total.plus(line.claimAmount),
      new Prisma.Decimal(0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const requestHash = createHash("sha256").update(JSON.stringify({
      distributorId,
      manufacturerId: prepared.manufacturerId,
      sourceType: prepared.sourceType,
      sourceId: prepared.sourceId,
      discrepancyIds: prepared.discrepancyIds,
      reason: prepared.reason,
      evidence: prepared.evidence,
    })).digest("hex");

    const claim = await tx.manufacturerDamageClaim.create({
      data: {
        id: randomUUID(),
        requestKey: prepared.requestKey,
        requestHash,
        distributorId,
        manufacturerId: prepared.manufacturerId,
        customerReturnId: prepared.sourceType === "CUSTOMER_RETURN" ? prepared.sourceId : null,
        exchangeRequestId: source.exchangeRequestId,
        status: "SUBMITTED",
        reason: prepared.reason,
        evidence: prepared.evidence,
        totalClaimAmount,
        submittedAt: new Date(),
        lines: { create: lines },
      },
      include: { lines: true },
    });
    const updatedDiscrepancies = await tx.inventoryDiscrepancy.updateMany({
      where: { id: { in: prepared.discrepancyIds }, status: "OPEN" },
      data: {
        status: "UNDER_REVIEW",
        responsiblePartyRole: "MANUFACTURER",
        responsiblePartyId: prepared.manufacturerId,
        details: `${prepared.reason}\nManufacturer damage claim ${claim.id} submitted.`,
      },
    });
    if (updatedDiscrepancies.count !== prepared.discrepancyIds.length) {
      throw fail("A selected damage discrepancy changed while the claim was being submitted.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
    }
    return { claim, replayed: false };
  };

  return client.$transaction(execute, { isolationLevel: "Serializable" });
};

export const listManufacturerDamageClaims = async ({
  distributorId = null,
  manufacturerId = null,
  admin = false,
  client = prisma,
} = {}) => {
  if (!admin && !distributorId && !manufacturerId) {
    throw fail("A distributor, manufacturer, or Admin scope is required.", "DAMAGE_CLAIM_SCOPE_REQUIRED", 403);
  }
  return client.manufacturerDamageClaim.findMany({
    where: {
      ...(distributorId ? { distributorId } : {}),
      ...(manufacturerId ? { manufacturerId } : {}),
    },
    include: {
      lines: {
        include: {
          discrepancy: {
            select: { id: true, discrepancyType: true, quantity: true, evidence: true, details: true, status: true },
          },
          inventorySku: { select: { id: true, productId: true, size: true, color: true } },
        },
      },
      distributor: { select: { id: true, name: true } },
      manufacturer: { select: { id: true, name: true } },
      stockTransfer: {
        include: {
          lines: { include: { inventorySku: { select: { size: true, color: true } } } },
          shipments: true,
          discrepancies: {
            include: { investigationReviews: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
        },
      },
      replacementStockTransfer: {
        include: {
          lines: { include: { inventorySku: { select: { size: true, color: true } } } },
          shipments: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
};

export const listManufacturerDamageClaimCandidates = async ({
  distributorId,
  sourceType,
  sourceId,
  manufacturerId,
  client = prisma,
} = {}) => {
  if (!distributorId || !sourceId || !manufacturerId ||
      !["CUSTOMER_RETURN", "EXCHANGE"].includes(String(sourceType || "").toUpperCase())) {
    throw fail("Distributor, manufacturer, and valid return or exchange context are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 400);
  }
  const normalizedSourceType = String(sourceType).toUpperCase();
  const source = await resolveSource(client, {
    sourceType: normalizedSourceType,
    sourceId,
    distributorId,
    manufacturerId,
  });
  const discrepancies = await client.inventoryDiscrepancy.findMany({
    where: {
      distributorId,
      stockTransferId: source.transferId,
      status: "OPEN",
      discrepancyType: { in: ["STITCH_DAMAGE", "DELIVERY_DAMAGE", "OTHER_DAMAGE"] },
      inventoryLocation: {
        is: {
          kind: "DAMAGED",
          distributorId,
          inventoryOwner: "PLATFORM",
          isActive: true,
        },
      },
      damageClaimLine: { is: null },
      quantity: { gt: 0 },
    },
    select: {
      id: true,
      inventorySkuId: true,
      quantity: true,
      discrepancyType: true,
      evidence: true,
      details: true,
      createdAt: true,
      inventorySku: {
        select: {
          id: true,
          productId: true,
          size: true,
          color: true,
          product: { select: { name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const candidates = await Promise.all(discrepancies.map(async (discrepancy) => {
    const costLayer = await client.manufacturerInventoryCostLayer.findFirst({
      where: {
        manufacturerId,
        productId: discrepancy.inventorySku.productId,
        inventorySkuId: discrepancy.inventorySkuId,
      },
      orderBy: { createdAt: "desc" },
      select: { unitCogs: true },
    });
    const unitCost = costLayer
      ? new Prisma.Decimal(String(costLayer.unitCogs)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      : null;
    return {
      ...discrepancy,
      unitCost,
      claimAmount: unitCost
        ? unitCost.mul(discrepancy.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        : null,
    };
  }));
  return { manufacturerId, sourceType: normalizedSourceType, sourceId, candidates };
};

const normalizeResolution = (resolutionType) => {
  const normalized = normalizeText(resolutionType).toUpperCase();
  if (!["CREDIT", "REPLACEMENT", "REPAIR", "PHYSICAL_RETURN"].includes(normalized)) {
    throw fail("Select a valid manufacturer damage resolution.", "INVALID_DAMAGE_CLAIM_RESOLUTION");
  }
  return normalized;
};

export const respondManufacturerDamageClaim = async ({
  claimId,
  manufacturerId,
  resolutionType,
  decision,
  evidence,
  client = prisma,
} = {}) => {
  if (!claimId || !manufacturerId) {
    throw fail("Claim and manufacturer identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  const normalizedResolution = normalizeResolution(resolutionType);
  const normalizedDecision = normalizeText(decision);
  if (!normalizedDecision || normalizedDecision.length > 2000) {
    throw fail("Manufacturer decision notes are required and cannot exceed 2000 characters.", "INVALID_DAMAGE_CLAIM_DECISION");
  }
  const normalizedEvidence = normalizeEvidence(evidence);
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findFirst({
      where: { id: claimId, manufacturerId, status: "SUBMITTED" },
    });
    if (!claim) {
      throw fail("This damage claim is not available for manufacturer response.", "DAMAGE_CLAIM_NOT_ACTIONABLE", 409);
    }
    return tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: {
        status: "MANUFACTURER_RESPONDED",
        resolutionType: normalizedResolution,
        manufacturerDecision: normalizedDecision,
        manufacturerEvidence: normalizedEvidence,
        manufacturerRespondedAt: new Date(),
      },
      include: { lines: true },
    });
  }, { isolationLevel: "Serializable" });
};

export const reviewManufacturerDamageClaim = async ({
  claimId,
  decision,
  reason,
  client = prisma,
} = {}) => {
  if (!claimId || !["APPROVE", "REJECT"].includes(normalizeText(decision).toUpperCase())) {
    throw fail("Select a valid Admin damage claim decision.", "INVALID_DAMAGE_CLAIM_ADMIN_DECISION");
  }
  const normalizedReason = normalizeText(reason);
  if (!normalizedReason || normalizedReason.length > 2000) {
    throw fail("Admin review reason is required and cannot exceed 2000 characters.", "INVALID_DAMAGE_CLAIM_REVIEW_REASON");
  }
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findUnique({
      where: { id: claimId },
    });
    if (!claim || claim.status !== "MANUFACTURER_RESPONDED") {
      throw fail("This damage claim is not awaiting Admin review.", "DAMAGE_CLAIM_NOT_ACTIONABLE", 409);
    }
    const normalizedDecision = normalizeText(decision).toUpperCase();
    const status = normalizedDecision === "REJECT"
      ? "REJECTED"
      : claim.resolutionType === "CREDIT"
        ? "CREDIT_APPROVED"
        : claim.resolutionType === "REPLACEMENT"
          ? "REPLACEMENT_APPROVED"
          : claim.resolutionType === "PHYSICAL_RETURN"
            ? "PHYSICAL_RETURN_REQUIRED"
            : "REPAIR_APPROVED";
    return tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: {
        status,
        adminDecision: normalizedDecision === "REJECT" ? `REJECT: ${normalizedReason}` : `APPROVE: ${normalizedReason}`,
        adminReviewedAt: new Date(),
        decidedAt: new Date(),
        ...(normalizedDecision === "REJECT" ? { closedAt: new Date() } : {}),
      },
      include: { lines: true },
    });
  }, { isolationLevel: "Serializable" });
};

export const executeManufacturerDamageCredit = async ({
  claimId,
  actorId,
  client = prisma,
  partyResolver = ensureAccountingParty,
  journalPoster = postJournalEntry,
  documentService = createAccountingDocument,
} = {}) => {
  if (!claimId || !actorId) {
    throw fail("Claim and actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findUnique({
      where: { id: claimId },
      include: { manufacturer: { select: { id: true, name: true } } },
    });
    if (!claim || claim.status !== "CREDIT_APPROVED") {
      throw fail("Only an Admin-approved damage credit can be posted.", "DAMAGE_CLAIM_CREDIT_NOT_APPROVED", 409);
    }
    if (claim.accountingDocumentId || claim.accountingJournalEntryId) {
      throw fail("This damage credit has already been posted.", "DAMAGE_CLAIM_CREDIT_ALREADY_POSTED", 409);
    }
    const amount = new Prisma.Decimal(String(claim.totalClaimAmount));
    if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
      throw fail("Damage claim credit amount must be positive.", "DAMAGE_CLAIM_AMOUNT_INVALID", 409);
    }
    const party = await partyResolver({
      partyType: "MANUFACTURER",
      sourceEntityId: claim.manufacturerId,
      displayName: claim.manufacturer.name,
    }, { client: tx });
    const journal = await journalPoster({
      transactionDate: new Date(),
      sourceType: "MANUFACTURER_DAMAGE_CLAIM",
      sourceId: claim.id,
      idempotencyKey: `MANUFACTURER_DAMAGE_CLAIM:${claim.id}`,
      referenceNumber: `MFG-DAMAGE-${claim.id.slice(-8).toUpperCase()}`,
      description: `Manufacturer credit for approved damaged-item claim ${claim.id}`,
      createdBy: actorId,
      lines: [
        {
          mappingKey: "MANUFACTURER_PAYABLE",
          debit: amount,
          credit: 0,
          description: `Reduce manufacturer payable for damage claim ${claim.id}`,
          accountingPartyId: party.id,
        },
        {
          accountCode: "5400",
          debit: 0,
          credit: amount,
          description: `Manufacturer supplier credit for damaged items`,
          accountingPartyId: party.id,
        },
      ],
      client: tx,
    });
    const document = await documentService({
      documentType: "CREDIT_NOTE",
      documentNumber: `MFG-DMG-${claim.id.replace(/-/g, "").slice(-20).toUpperCase()}`,
      partyId: party.id,
      side: "RECEIVABLE",
      sourceType: "MANUFACTURER_DAMAGE_CLAIM",
      sourceId: claim.id,
      issueDate: new Date(),
      amount,
      idempotencyKey: `MANUFACTURER_DAMAGE_CLAIM_CREDIT:${claim.id}`,
      notes: `Manufacturer credit for approved damaged-item claim ${claim.id}.`,
    }, { client: tx });
    const updated = await tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: {
        status: "CREDIT_POSTED",
        accountingJournalEntryId: journal.id,
        accountingDocumentId: document.id,
        closedAt: new Date(),
      },
      include: { lines: true },
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

export const prepareManufacturerDamageReplacement = async ({
  claimId,
  actorId,
  client = prisma,
  locationResolver = ensureInventoryLocation,
} = {}) => {
  if (!claimId || !actorId) {
    throw fail("Claim and actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findUnique({
      where: { id: claimId },
      include: {
        lines: true,
        replacementStockTransfer: { include: { lines: true, shipments: true } },
      },
    });
    if (!claim || claim.status !== "REPLACEMENT_APPROVED") {
      throw fail("Only an Admin-approved manufacturer replacement can be prepared.", "DAMAGE_CLAIM_REPLACEMENT_NOT_APPROVED", 409);
    }
    if (claim.replacementStockTransfer) {
      return { claim, transfer: claim.replacementStockTransfer, replayed: true };
    }

    const factoryLocation = await locationResolver(tx, {
      kind: "FACTORY",
      manufacturerId: claim.manufacturerId,
      name: `Manufacturer factory stock ${claim.manufacturerId}`,
    });
    const distributorLocation = await locationResolver(tx, {
      kind: "DISTRIBUTOR",
      distributorId: claim.distributorId,
      name: `Distributor stock ${claim.distributorId}`,
    });
    const quantityBySku = new Map();
    for (const line of claim.lines) {
      quantityBySku.set(
        line.inventorySkuId,
        (quantityBySku.get(line.inventorySkuId) || 0) + line.quantity,
      );
    }
    const inventorySkuIds = [...quantityBySku.keys()];
    const balances = await tx.inventoryBalance.findMany({
      where: {
        locationId: factoryLocation.id,
        inventorySkuId: { in: inventorySkuIds },
      },
      select: { inventorySkuId: true, quantityOnHand: true, reservedQuantity: true },
    });
    const balanceBySku = new Map(balances.map((balance) => [balance.inventorySkuId, balance]));
    for (const [inventorySkuId, quantity] of quantityBySku) {
      const balance = balanceBySku.get(inventorySkuId);
      const available = balance
        ? Math.max(0, Number(balance.quantityOnHand) - Number(balance.reservedQuantity))
        : 0;
      if (quantity > available) {
        throw fail(
          `Insufficient good factory stock for replacement SKU ${inventorySkuId}: ${available} available, ${quantity} required.`,
          "INSUFFICIENT_REPLACEMENT_STOCK",
          409,
        );
      }
    }
    const transfer = await tx.stockTransfer.create({
      data: {
        id: randomUUID(),
        manufacturerId: claim.manufacturerId,
        distributorId: claim.distributorId,
        transferKind: "MANUFACTURER_REPLACEMENT",
        sourceLocationId: factoryLocation.id,
        destinationLocationId: distributorLocation.id,
        status: "APPROVED",
        requestedByAccountId: actorId,
        reviewedByAccountId: actorId,
        reviewedAt: new Date(),
        adminNote: `Manufacturer-approved replacement fulfillment for damage claim ${claim.id}.`,
        availabilityPassed: true,
        qualityPassed: true,
        colorPassed: true,
        sizePassed: true,
        packagingPassed: true,
        lines: {
          create: [...quantityBySku].map(([inventorySkuId, quantity]) => ({
            id: randomUUID(),
            inventorySkuId,
            requestedQuantity: quantity,
            approvedQuantity: quantity,
          })),
        },
      },
      include: { lines: true, shipments: true },
    });
    await tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: { replacementStockTransferId: transfer.id },
    });
    return {
      claim: await tx.manufacturerDamageClaim.findUnique({
        where: { id: claim.id },
        include: { lines: true, replacementStockTransfer: { include: { lines: true, shipments: true } } },
      }),
      transfer,
      replayed: false,
    };
  }, { isolationLevel: "Serializable" });
};

const createDamageReturnTransfer = async (tx, claim, actorId, locationResolver) => {
  const damagedLocation = await locationResolver(tx, {
    kind: "DAMAGED",
    distributorId: claim.distributorId,
    name: `Distributor damaged stock ${claim.distributorId}`,
  });
  const factoryLocation = await locationResolver(tx, {
    kind: "DAMAGED",
    manufacturerId: claim.manufacturerId,
    name: `Manufacturer damaged return ${claim.manufacturerId}`,
  });
  const quantityBySku = new Map();
  for (const line of claim.lines) {
    quantityBySku.set(
      line.inventorySkuId,
      (quantityBySku.get(line.inventorySkuId) || 0) + line.quantity,
    );
  }
  const transfer = await tx.stockTransfer.create({
    data: {
      id: randomUUID(),
      manufacturerId: claim.manufacturerId,
      distributorId: claim.distributorId,
      transferKind: "MANUFACTURER_DAMAGE_RETURN",
      sourceLocationId: damagedLocation.id,
      destinationLocationId: factoryLocation.id,
      status: "APPROVED",
      requestedByAccountId: actorId,
      reviewedByAccountId: actorId,
      reviewedAt: new Date(),
      adminNote: `Consolidated manufacturer damage return for claim ${claim.id}.`,
      availabilityPassed: true,
      qualityPassed: true,
      colorPassed: true,
      sizePassed: true,
      packagingPassed: true,
      lines: {
        create: [...quantityBySku].map(([inventorySkuId, quantity]) => ({
          id: randomUUID(),
          inventorySkuId,
          requestedQuantity: quantity,
          approvedQuantity: quantity,
        })),
      },
    },
    include: { lines: true },
  });
  const shipment = await tx.stockTransferShipment.create({
    data: {
      id: randomUUID(),
      stockTransferId: transfer.id,
      status: "PREPARING",
      bookingMode: "MANUAL",
      bookingIdempotencyKey: `MANUFACTURER_DAMAGE_RETURN:${claim.id}`,
      deliveryPartner: "MANUAL_CONSOLIDATED",
      productType: "Damaged manufacturer return",
      productDescription: `Damaged units for manufacturer claim ${claim.id}`,
      lines: {
        create: transfer.lines.map((line) => ({
          stockTransferLineId: line.id,
          quantity: line.approvedQuantity,
          uncostedQuantity: line.approvedQuantity,
        })),
      },
    },
  });
  await tx.manufacturerDamageClaim.update({
    where: { id: claim.id },
    data: { stockTransferId: transfer.id },
  });
  return { transfer, shipment };
};

export const prepareManufacturerDamageReturn = async ({
  claimId,
  actorId,
  client = prisma,
  locationResolver = ensureInventoryLocation,
} = {}) => {
  if (!claimId || !actorId) {
    throw fail("Claim and actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findUnique({
      where: { id: claimId },
      include: {
        lines: true,
        stockTransfer: { include: { lines: true, shipments: true } },
      },
    });
    if (!claim || claim.status !== "PHYSICAL_RETURN_REQUIRED") {
      throw fail("Only an approved physical damage return can be prepared.", "DAMAGE_CLAIM_RETURN_NOT_APPROVED", 409);
    }
    if (claim.stockTransfer) return { claim, transfer: claim.stockTransfer, replayed: true };
    const result = await createDamageReturnTransfer(tx, claim, actorId, locationResolver);
    return {
      claim: await tx.manufacturerDamageClaim.findUnique({ where: { id: claim.id }, include: { lines: true } }),
      transfer: result.transfer,
      shipment: result.shipment,
      replayed: false,
    };
  }, { isolationLevel: "Serializable" });
};

export const dispatchManufacturerDamageReturn = async ({
  claimId,
  actorId,
  client = prisma,
  locationResolver = ensureInventoryLocation,
  movementRecorder = applyInventoryMovement,
} = {}) => {
  if (!claimId || !actorId) {
    throw fail("Claim and actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findUnique({
      where: { id: claimId },
      include: {
        lines: true,
        stockTransfer: { include: { lines: true, shipments: true } },
      },
    });
    if (claim?.status === "SHIPPED") return claim;
    if (!claim || claim.status !== "PHYSICAL_RETURN_REQUIRED" || !claim.stockTransfer) {
      throw fail("A prepared physical damage return is required.", "DAMAGE_CLAIM_RETURN_NOT_PREPARED", 409);
    }
    const shipment = claim.stockTransfer.shipments[0];
    if (!shipment || shipment.status !== "PREPARING" || claim.stockTransfer.status !== "APPROVED") {
      throw fail("A prepared damage-return shipment is missing.", "DAMAGE_CLAIM_SHIPMENT_MISSING", 409);
    }
    const transitLocation = await locationResolver(tx, {
      kind: "IN_TRANSIT",
      referenceId: shipment.id,
      name: `Manufacturer damage return ${shipment.id}`,
    });
    const movements = planCanonicalTransferDispatch({
      transfer: claim.stockTransfer,
      shipment,
      transferLines: claim.stockTransfer.lines,
      transitLocationId: transitLocation.id,
      actorId,
      actorRole: "ADMIN",
    });
    for (const movement of movements) {
      await movementRecorder(tx, movement);
      const transferLine = claim.stockTransfer.lines.find((line) => line.id === movement.transferLineId);
      const updatedLine = await tx.stockTransferLine.updateMany({
        where: {
          id: transferLine.id,
          dispatchedQuantity: transferLine.dispatchedQuantity,
          reservedShipmentQuantity: transferLine.reservedShipmentQuantity,
        },
        data: { dispatchedQuantity: { increment: movement.quantity } },
      });
      if (updatedLine.count !== 1) {
        throw fail("The damage-return transfer line changed concurrently; refresh and retry.", "TRANSFER_LINE_CONFLICT", 409);
      }
      transferLine.dispatchedQuantity += movement.quantity;
    }
    await tx.stockTransferShipment.update({
      where: { id: shipment.id },
      data: { status: "DISPATCHED", dispatchedAt: new Date() },
    });
    await tx.stockTransfer.update({
      where: { id: claim.stockTransfer.id },
      data: { status: "IN_TRANSIT", dispatchedAt: new Date() },
    });
    return tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: { status: "SHIPPED" },
      include: { lines: true },
    });
  }, { isolationLevel: "Serializable" });
};

export const receiveManufacturerDamageReturn = async ({
  claimId,
  manufacturerId,
  actorId,
  input,
  client = prisma,
  locationResolver = ensureInventoryLocation,
  movementRecorder = applyInventoryMovement,
} = {}) => {
  if (!claimId || !manufacturerId || !actorId) {
    throw fail("Claim, manufacturer, and actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  const requestKey = normalizeText(input?.requestKey);
  if (!/^[A-Za-z0-9._:-]{1,140}$/.test(requestKey)) {
    throw fail("A valid receipt idempotency key is required.", "DAMAGE_CLAIM_RECEIPT_KEY_REQUIRED");
  }
  const notes = normalizeText(input?.notes);
  if (notes.length > 2000) {
    throw fail("Manufacturer receipt notes cannot exceed 2000 characters.", "INVALID_DAMAGE_CLAIM_RECEIPT");
  }
  const evidence = normalizeEvidence(input?.evidence);
  if (!Array.isArray(input?.receivedLines) || !input.receivedLines.length || input.receivedLines.length > 100) {
    throw fail("Receipt must account for each damaged SKU line.", "INVALID_DAMAGE_CLAIM_RECEIPT");
  }
  const receivedLines = input.receivedLines.map((line) => ({
    inventorySkuId: normalizeText(line?.inventorySkuId),
    quantity: Number(line?.quantity),
  }));
  if (receivedLines.some((line) => !line.inventorySkuId ||
      !Number.isSafeInteger(line.quantity) || line.quantity < 0 || line.quantity > 2147483647) ||
      new Set(receivedLines.map((line) => line.inventorySkuId)).size !== receivedLines.length) {
    throw fail("Receipt SKU lines must be unique and contain non-negative whole quantities.", "INVALID_DAMAGE_CLAIM_RECEIPT");
  }
  const requestHash = createHash("sha256").update(JSON.stringify({
    claimId,
    manufacturerId,
    receivedLines: [...receivedLines].sort((left, right) => left.inventorySkuId.localeCompare(right.inventorySkuId)),
    notes,
    evidence,
  })).digest("hex");

  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findFirst({
      where: { id: claimId, manufacturerId },
      include: {
        lines: true,
        stockTransfer: { include: { lines: true, shipments: { include: { lines: true } } } },
      },
    });
    if (!claim) throw fail("Manufacturer damage claim not found.", "DAMAGE_CLAIM_NOT_FOUND", 404);
    if (claim.receiptRequestKey) {
      if (claim.receiptRequestKey !== requestKey || claim.receiptRequestHash !== requestHash) {
        throw fail("This damage return was already received with different receipt details.", "DAMAGE_CLAIM_RECEIPT_CONFLICT", 409);
      }
      return claim;
    }
    if (claim.status !== "SHIPPED" || !claim.stockTransfer) {
      throw fail("Only a dispatched manufacturer damage return can be received.", "DAMAGE_CLAIM_RETURN_NOT_DISPATCHED", 409);
    }
    const shipment = claim.stockTransfer.shipments[0];
    if (!shipment || shipment.status !== "DISPATCHED") {
      throw fail("The dispatched damage-return shipment is missing.", "DAMAGE_CLAIM_SHIPMENT_MISSING", 409);
    }
    const receivedBySku = new Map(receivedLines.map((line) => [line.inventorySkuId, line.quantity]));
    const expectedLines = claim.stockTransfer.lines;
    if (receivedBySku.size !== expectedLines.length ||
        expectedLines.some((line) => !receivedBySku.has(line.inventorySkuId) ||
          receivedBySku.get(line.inventorySkuId) > Number(line.approvedQuantity))) {
      throw fail("Manufacturer receipt quantities must list every SKU and cannot exceed dispatched units.", "DAMAGE_CLAIM_RECEIPT_QUANTITY_MISMATCH", 409);
    }
    const destination = await tx.inventoryLocation.findUnique({
      where: { id: claim.stockTransfer.destinationLocationId },
      select: { id: true, kind: true, manufacturerId: true, inventoryOwner: true, isActive: true },
    });
    if (!destination || destination.kind !== "DAMAGED" ||
        destination.manufacturerId !== manufacturerId ||
        destination.inventoryOwner !== "PLATFORM" || destination.isActive !== true) {
      throw fail("The manufacturer damaged quarantine location is invalid.", "DAMAGE_CLAIM_DESTINATION_INVALID", 409);
    }
    const transitLocation = await locationResolver(tx, {
      kind: "IN_TRANSIT",
      referenceId: shipment.id,
      name: `Manufacturer damage return ${shipment.id}`,
    });
    const hasMissing = expectedLines.some((line) =>
      Number(line.approvedQuantity) > receivedBySku.get(line.inventorySkuId)
    );
    const receiptLines = [];
    for (const line of expectedLines) {
      const shipmentLine = shipment.lines.find((candidate) => candidate.stockTransferLineId === line.id);
      if (!shipmentLine || Number(shipmentLine.quantity) !== Number(line.approvedQuantity)) {
        throw fail("Shipment lines do not match the approved damaged return.", "DAMAGE_CLAIM_SHIPMENT_LINE_MISMATCH", 409);
      }
      const receivedQuantity = receivedBySku.get(line.inventorySkuId);
      const missingQuantity = Number(line.approvedQuantity) - receivedQuantity;
      receiptLines.push({
        inventorySkuId: line.inventorySkuId,
        stockTransferLineId: line.id,
        receivedQuantity,
        missingQuantity,
      });
      if (receivedQuantity > 0) {
        await movementRecorder(tx, {
          inventorySkuId: line.inventorySkuId,
          sourceLocationId: transitLocation.id,
          destinationLocationId: destination.id,
          quantity: receivedQuantity,
          movementType: "TRANSFER_RECEIPT",
          referenceType: "MANUFACTURER_DAMAGE_RETURN_RECEIPT",
          referenceId: claim.id,
          idempotencyKey: `MANUFACTURER_DAMAGE_RETURN_RECEIPT:${claim.id}:${line.id}:received`,
          actorId,
          actorRole: "MANUFACTURER",
          reason: `Manufacturer received damaged units for claim ${claim.id}; quarantine pending disposition.`,
        });
      }
      if (missingQuantity > 0) {
        await tx.inventoryDiscrepancy.create({
          data: {
            stockTransferId: claim.stockTransfer.id,
            shipmentId: shipment.id,
            inventoryLocationId: transitLocation.id,
            inventorySkuId: line.inventorySkuId,
            discrepancyType: "SHORT_RECEIPT",
            custodyStage: "MANUFACTURER_DAMAGE_RETURN",
            quantity: missingQuantity,
            status: "OPEN",
            reportedBy: actorId,
            reportedByRole: "MANUFACTURER",
            evidence: evidence === null ? Prisma.DbNull : evidence,
            details: notes || `Manufacturer reported ${missingQuantity} unreceived units for claim ${claim.id}.`,
            idempotencyKey: `manufacturer-damage-return:${claim.id}:missing:${line.id}`,
          },
        });
      }
    }
    if (!hasMissing) {
      const resolvedDiscrepancies = await tx.inventoryDiscrepancy.updateMany({
        where: {
          id: { in: claim.lines.map((line) => line.discrepancyId) },
          status: "UNDER_REVIEW",
          responsiblePartyRole: "MANUFACTURER",
          responsiblePartyId: manufacturerId,
        },
        data: {
          status: "RESOLVED",
          reviewedBy: actorId,
          resolution: `Manufacturer physically received all claimed damaged units under claim ${claim.id}; stock remains quarantined.`,
          resolvedAt: new Date(),
        },
      });
      if (resolvedDiscrepancies.count !== claim.lines.length) {
        throw fail("Damage discrepancies changed while the manufacturer receipt was being recorded.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
      }
    }
    await tx.stockTransferShipment.update({
      where: { id: shipment.id },
      data: { status: hasMissing ? "DISCREPANCY" : "DELIVERED", deliveredAt: new Date() },
    });
    await tx.stockTransfer.update({
      where: { id: claim.stockTransfer.id },
      data: { status: hasMissing ? "DISCREPANCY" : "RECEIVED", completedAt: new Date() },
    });
    return tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: {
        status: hasMissing ? "RECEIPT_EXCEPTION" : "CLOSED",
        receiptRequestKey: requestKey,
        receiptRequestHash: requestHash,
        manufacturerReceiptQuantity: receiptLines.reduce((total, line) => total + line.receivedQuantity, 0),
        manufacturerReceiptLines: receiptLines,
        manufacturerReceiptEvidence: evidence,
        manufacturerReceiptNotes: notes || null,
        manufacturerReceivedAt: new Date(),
        closedAt: hasMissing ? null : new Date(),
      },
      include: { lines: true },
    });
  }, { isolationLevel: "Serializable" });
};

export const recordManufacturerDamageReceiptDiscrepancyReview = async ({
  claimId,
  discrepancyId,
  actorId,
  input,
  client = prisma,
} = {}) => {
  if (!claimId || !discrepancyId || !actorId) {
    throw fail("Claim, discrepancy, and Admin actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  const requestKey = normalizeText(input?.requestKey);
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(requestKey)) {
    throw fail("A valid discrepancy review idempotency key is required.", "DAMAGE_CLAIM_REVIEW_KEY_REQUIRED");
  }
  const notes = normalizeText(input?.notes);
  if (notes.length < 5 || notes.length > 2000) {
    throw fail("Discrepancy investigation notes must contain 5 to 2000 characters.", "INVALID_DAMAGE_CLAIM_REVIEW");
  }
  const evidence = normalizeEvidence(input?.evidence);
  const idempotencyKey = `MANUFACTURER_DAMAGE_RETURN_REVIEW:${claimId}:${discrepancyId}:${requestKey}`;
  if (idempotencyKey.length > 191) {
    throw fail("The discrepancy review idempotency key is too long.", "DAMAGE_CLAIM_REVIEW_KEY_REQUIRED");
  }
  const requestHash = createHash("sha256").update(JSON.stringify({
    claimId,
    discrepancyId,
    notes,
    evidence: evidence ? [...evidence].sort() : null,
  })).digest("hex");

  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findFirst({
      where: { id: claimId, status: "RECEIPT_EXCEPTION" },
      select: { id: true, stockTransferId: true },
    });
    if (!claim?.stockTransferId) {
      throw fail("Only a manufacturer damage claim with a receipt exception can be reviewed.", "DAMAGE_CLAIM_RECEIPT_REVIEW_NOT_ALLOWED", 409);
    }
    const existing = await tx.inventoryDiscrepancyReview.findUnique({
      where: { idempotencyKey },
      include: { discrepancy: true },
    });
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw fail("This review idempotency key was already used for different notes or evidence.", "DAMAGE_CLAIM_REVIEW_CONFLICT", 409);
      }
      return { review: existing, discrepancy: existing.discrepancy, replayed: true };
    }
    const discrepancy = await tx.inventoryDiscrepancy.findFirst({
      where: {
        id: discrepancyId,
        stockTransferId: claim.stockTransferId,
        custodyStage: "MANUFACTURER_DAMAGE_RETURN",
        discrepancyType: "SHORT_RECEIPT",
      },
    });
    if (!discrepancy) {
      throw fail("The short-receipt discrepancy does not belong to this manufacturer damage claim.", "DAMAGE_CLAIM_DISCREPANCY_NOT_FOUND", 404);
    }
    if (!["OPEN", "UNDER_REVIEW"].includes(discrepancy.status)) {
      throw fail("Only open short-receipt discrepancies can receive investigation notes.", "DAMAGE_CLAIM_DISCREPANCY_NOT_REVIEWABLE", 409);
    }
    const review = await tx.inventoryDiscrepancyReview.create({
      data: {
        discrepancyId,
        idempotencyKey,
        requestHash,
        reviewedBy: actorId,
        notes,
        evidence: evidence === null ? Prisma.DbNull : evidence,
      },
    });
    const updated = await tx.inventoryDiscrepancy.updateMany({
      where: { id: discrepancyId, status: { in: ["OPEN", "UNDER_REVIEW"] } },
      data: { status: "UNDER_REVIEW", reviewedBy: actorId },
    });
    if (updated.count !== 1) {
      throw fail("The receipt discrepancy changed while the investigation was recorded.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
    }
    return {
      review,
      discrepancy: { ...discrepancy, status: "UNDER_REVIEW", reviewedBy: actorId },
      replayed: false,
    };
  }, { isolationLevel: "Serializable" });
};

export const approveManufacturerDamageReceiptWriteOff = async ({
  claimId,
  actorId,
  input,
  client = prisma,
  locationResolver = ensureInventoryLocation,
  movementRecorder = applyInventoryMovement,
} = {}) => {
  if (!claimId || !actorId) {
    throw fail("Claim and Admin actor identifiers are required.", "DAMAGE_CLAIM_CONTEXT_REQUIRED", 403);
  }
  const requestKey = normalizeText(input?.requestKey);
  if (!/^[A-Za-z0-9._:-]{1,140}$/.test(requestKey)) {
    throw fail("A valid receipt reconciliation idempotency key is required.", "DAMAGE_CLAIM_RECONCILIATION_KEY_REQUIRED");
  }
  const notes = normalizeText(input?.notes);
  if (notes.length < 5 || notes.length > 2000) {
    throw fail("Write-off approval reason must contain 5 to 2000 characters.", "INVALID_DAMAGE_CLAIM_RECONCILIATION");
  }
  const evidence = normalizeEvidence(input?.evidence);
  const idempotencyKey = `MANUFACTURER_DAMAGE_RECEIPT_WRITE_OFF:${claimId}:${requestKey}`;
  if (idempotencyKey.length > 191) {
    throw fail("The receipt reconciliation idempotency key is too long.", "DAMAGE_CLAIM_RECONCILIATION_KEY_REQUIRED");
  }
  const requestHash = createHash("sha256").update(JSON.stringify({
    claimId,
    decision: "WRITE_OFF",
    notes,
    evidence: evidence ? [...evidence].sort() : null,
  })).digest("hex");

  return client.$transaction(async (tx) => {
    const claim = await tx.manufacturerDamageClaim.findFirst({
      where: { id: claimId },
      include: {
        lines: true,
        stockTransfer: { include: { lines: true, shipments: { include: { lines: true } } } },
      },
    });
    if (!claim) throw fail("Manufacturer damage claim not found.", "DAMAGE_CLAIM_NOT_FOUND", 404);
    if (claim.receiptReconciliationRequestKey) {
      if (claim.receiptReconciliationRequestKey !== idempotencyKey ||
          claim.receiptReconciliationRequestHash !== requestHash) {
        throw fail("This claim's receipt reconciliation was already completed with different details.", "DAMAGE_CLAIM_RECONCILIATION_CONFLICT", 409);
      }
      return claim;
    }
    if (claim.status !== "RECEIPT_EXCEPTION" || !claim.stockTransfer) {
      throw fail("Only a claim with a short-receipt exception can be reconciled.", "DAMAGE_CLAIM_RECONCILIATION_NOT_ALLOWED", 409);
    }
    const shipment = claim.stockTransfer.shipments[0];
    if (!shipment || shipment.status !== "DISCREPANCY" || claim.stockTransfer.status !== "DISCREPANCY") {
      throw fail("The claim's short-receipt transfer is not in discrepancy status.", "DAMAGE_CLAIM_SHIPMENT_MISSING", 409);
    }
    const expectedMissingLines = (claim.manufacturerReceiptLines || [])
      .filter((line) => Number(line.missingQuantity) > 0);
    const discrepancies = await tx.inventoryDiscrepancy.findMany({
      where: {
        stockTransferId: claim.stockTransfer.id,
        shipmentId: shipment.id,
        custodyStage: "MANUFACTURER_DAMAGE_RETURN",
        discrepancyType: "SHORT_RECEIPT",
        status: { in: ["OPEN", "UNDER_REVIEW"] },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (!expectedMissingLines.length || discrepancies.length !== expectedMissingLines.length ||
        expectedMissingLines.some((line) => !discrepancies.some((item) =>
          item.inventorySkuId === line.inventorySkuId && item.quantity === Number(line.missingQuantity)
        ))) {
      throw fail("Short-receipt discrepancies do not match the recorded per-SKU receipt counts.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
    }
    const investigations = await tx.inventoryDiscrepancyReview.findMany({
      where: { discrepancyId: { in: discrepancies.map((item) => item.id) } },
      select: { discrepancyId: true },
    });
    const investigatedIds = new Set(investigations.map((item) => item.discrepancyId));
    if (discrepancies.some((item) => !investigatedIds.has(item.id))) {
      throw fail("Record an Admin investigation note for every short-receipt discrepancy before approving write-off.", "DAMAGE_CLAIM_INVESTIGATION_REQUIRED", 409);
    }
    const transitLocation = await locationResolver(tx, {
      kind: "IN_TRANSIT",
      referenceId: shipment.id,
      name: `Manufacturer damage return ${shipment.id}`,
    });
    const lostLocation = await locationResolver(tx, {
      kind: "LOST",
      manufacturerId: claim.manufacturerId,
      name: `Approved manufacturer damage-return shortage ${claim.id}`,
    });
    const reviewedAt = new Date();
    for (const discrepancy of discrepancies) {
      await movementRecorder(tx, {
        inventorySkuId: discrepancy.inventorySkuId,
        sourceLocationId: transitLocation.id,
        destinationLocationId: lostLocation.id,
        quantity: discrepancy.quantity,
        movementType: "LOSS",
        referenceType: "MANUFACTURER_DAMAGE_RECEIPT_WRITE_OFF",
        referenceId: claim.id,
        idempotencyKey: `MANUFACTURER_DAMAGE_RECEIPT_WRITE_OFF:${claim.id}:${discrepancy.id}`,
        actorId,
        actorRole: "ADMIN",
        reason: `Admin-approved write-off after investigation of manufacturer damage-return shortage: ${notes}`,
      });
      await tx.inventoryDiscrepancyReview.create({
        data: {
          discrepancyId: discrepancy.id,
          idempotencyKey: `MANUFACTURER_DAMAGE_WRITE_OFF_REVIEW:${createHash("sha256")
            .update(`${idempotencyKey}:${discrepancy.id}`).digest("hex")}`,
          requestHash,
          reviewedBy: actorId,
          notes,
          evidence: evidence === null ? Prisma.DbNull : evidence,
        },
      });
      const resolvedShortage = await tx.inventoryDiscrepancy.updateMany({
        where: { id: discrepancy.id, status: { in: ["OPEN", "UNDER_REVIEW"] } },
        data: {
          status: "RESOLVED",
          inventoryLocationId: lostLocation.id,
          reviewedBy: actorId,
          resolution: `Admin approved physical inventory write-off after investigation: ${notes}`,
          resolvedAt: reviewedAt,
        },
      });
      if (resolvedShortage.count !== 1) {
        throw fail("A short-receipt discrepancy changed during write-off approval.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
      }
    }
    const resolvedSourceDiscrepancies = await tx.inventoryDiscrepancy.updateMany({
      where: {
        id: { in: claim.lines.map((line) => line.discrepancyId) },
        status: "UNDER_REVIEW",
        responsiblePartyRole: "MANUFACTURER",
        responsiblePartyId: claim.manufacturerId,
      },
      data: {
        status: "RESOLVED",
        reviewedBy: actorId,
        resolution: `Admin approved the investigated manufacturer damage-return shortage under claim ${claim.id}; received goods remain quarantined.`,
        resolvedAt: reviewedAt,
      },
    });
    if (resolvedSourceDiscrepancies.count !== claim.lines.length) {
      throw fail("Source damage discrepancies changed during write-off approval.", "DAMAGE_CLAIM_DISCREPANCY_CONFLICT", 409);
    }
    return tx.manufacturerDamageClaim.update({
      where: { id: claim.id },
      data: {
        status: "CLOSED",
        receiptReconciliationRequestKey: idempotencyKey,
        receiptReconciliationRequestHash: requestHash,
        receiptReconciliationDecision: "WRITE_OFF",
        receiptReconciliationNotes: notes,
        receiptReconciliationEvidence: evidence === null ? Prisma.DbNull : evidence,
        receiptReconciledBy: actorId,
        receiptReconciledAt: reviewedAt,
        closedAt: reviewedAt,
      },
      include: { lines: true },
    });
  }, { isolationLevel: "Serializable" });
};
