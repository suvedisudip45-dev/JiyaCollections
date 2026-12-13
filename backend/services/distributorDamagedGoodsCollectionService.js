import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import { applyInventoryMovement, ensureInventoryLocation } from "./inventoryLedgerService.js";
import { recordSystemAudit } from "./auditService.js";
import { getLayerBalancesAtLocation, planLayerRange } from "./distributorStockReturnService.js";

const fail = (message, code, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const clean = (value, maxLength = 191) => {
  const text = String(value ?? "").trim();
  if (text.length > maxLength) throw fail(`Value cannot exceed ${maxLength} characters.`, "INVALID_DAMAGED_GOODS_COLLECTION");
  return text;
};

export const normalizeDamagedGoodsCollectionLines = (input) => {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    throw fail("A damaged-goods pickup must include between 1 and 100 SKU lines.", "INVALID_DAMAGED_GOODS_LINES");
  }
  const seen = new Set();
  return input.map((line) => {
    const inventorySkuId = clean(line?.inventorySkuId);
    const scheduledQuantity = Number(line?.scheduledQuantity);
    if (
      !inventorySkuId ||
      seen.has(inventorySkuId) ||
      !Number.isSafeInteger(scheduledQuantity) ||
      scheduledQuantity < 1 ||
      scheduledQuantity > 2147483647
    ) {
      throw fail("Each damaged-goods line needs a unique SKU and a positive whole-number quantity.", "INVALID_DAMAGED_GOODS_LINES");
    }
    seen.add(inventorySkuId);
    return { inventorySkuId, scheduledQuantity };
  }).sort((left, right) => left.inventorySkuId.localeCompare(right.inventorySkuId));
};

export const normalizeDamagedGoodsCollectionSchedule = (input, now = new Date()) => {
  const scheduledFor = new Date(input?.scheduledFor);
  const notes = clean(input?.notes || "", 2000);
  const idempotencyKey = clean(input?.idempotencyKey || "", 191);
  if (!Number.isFinite(scheduledFor.getTime()) || scheduledFor.getTime() < now.getTime() - 60_000) {
    throw fail("Choose a valid pickup date and time that is not in the past.", "INVALID_DAMAGED_GOODS_SCHEDULE");
  }
  if (!idempotencyKey) throw fail("An idempotency key is required to schedule a pickup.", "INVALID_DAMAGED_GOODS_SCHEDULE");
  const lines = normalizeDamagedGoodsCollectionLines(input?.lines);
  return { scheduledFor, notes: notes || null, idempotencyKey, lines };
};

export const normalizeDamagedGoodsCollectionReceipt = (input, collectionLines) => {
  if (!Array.isArray(input?.lines) || input.lines.length !== collectionLines.length) {
    throw fail("Pickup confirmation must account for every scheduled SKU line.", "INVALID_DAMAGED_GOODS_RECEIPT");
  }
  const notes = clean(input?.notes || "", 2000);
  const idempotencyKey = clean(input?.idempotencyKey || "", 191);
  const rawEvidence = input?.evidence === undefined || input?.evidence === null ? [] : input.evidence;
  if (!idempotencyKey || !Array.isArray(rawEvidence) || rawEvidence.length > 10) {
    throw fail("A pickup idempotency key and up to ten evidence references are required.", "INVALID_DAMAGED_GOODS_RECEIPT");
  }
  const evidence = rawEvidence.map((item) => clean(item, 2048)).filter(Boolean);
  if (evidence.some((item) => !/^https:\/\//i.test(item))) {
    throw fail("Pickup evidence references must use HTTPS.", "INVALID_DAMAGED_GOODS_RECEIPT");
  }
  const expected = new Map(collectionLines.map((line) => [line.id, line]));
  const seen = new Set();
  const lines = input.lines.map((line) => {
    const collectionLineId = clean(line?.collectionLineId);
    const collectedQuantity = Number(line?.collectedQuantity);
    const scheduled = expected.get(collectionLineId);
    if (
      !scheduled ||
      seen.has(collectionLineId) ||
      !Number.isSafeInteger(collectedQuantity) ||
      collectedQuantity < 0 ||
      collectedQuantity > scheduled.scheduledQuantity
    ) {
      throw fail("Collected quantities must be whole numbers between zero and the scheduled amount.", "INVALID_DAMAGED_GOODS_RECEIPT");
    }
    seen.add(collectionLineId);
    return { collectionLineId, collectedQuantity };
  }).sort((left, right) => left.collectionLineId.localeCompare(right.collectionLineId));
  if (!lines.some((line) => line.collectedQuantity > 0)) {
    throw fail("Record at least one unit physically handed over to Admin.", "INVALID_DAMAGED_GOODS_RECEIPT");
  }
  return { notes: notes || null, idempotencyKey, evidence, lines };
};

const requestHash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const collectionInclude = { lines: { include: { inventorySku: { include: { product: { select: { name: true } } } } } } };
const auditActor = (actor) => ({
  actorId: actor.accountId,
  actorRole: "ADMIN",
  portalSource: "ADMIN",
  ipAddress: actor.ipAddress || null,
  userAgent: actor.userAgent || null,
  correlationId: actor.correlationId || null,
});

export const listDistributorDamagedGoodsCollections = async (distributorId, { client = prisma } = {}) => {
  const normalizedDistributorId = clean(distributorId);
  if (!normalizedDistributorId) throw fail("Distributor ID is required.", "DISTRIBUTOR_ID_REQUIRED");
  const distributor = await client.distributor.findUnique({
    where: { id: normalizedDistributorId },
    select: { id: true },
  });
  if (!distributor) throw fail("Distributor not found.", "DISTRIBUTOR_NOT_FOUND", 404);
  const location = await client.inventoryLocation.findFirst({
    where: {
      distributorId: normalizedDistributorId,
      kind: "DAMAGED",
      isActive: true,
      inventoryOwner: "PLATFORM",
    },
    select: { id: true },
  });
  const [balances, scheduled, collections] = await Promise.all([
    location
      ? client.inventoryBalance.findMany({
          where: { locationId: location.id, quantityOnHand: { gt: 0 } },
          include: {
            inventorySku: {
              select: {
                id: true,
                size: true,
                color: true,
                product: { select: { name: true } },
              },
            },
          },
          orderBy: [{ inventorySku: { product: { name: "asc" } } }, { inventorySku: { size: "asc" } }, { inventorySku: { color: "asc" } }],
        })
      : [],
    client.distributorDamagedGoodsCollection.findMany({
      where: { distributorId: normalizedDistributorId, status: "SCHEDULED" },
      include: { lines: { select: { inventorySkuId: true, scheduledQuantity: true } } },
    }),
    client.distributorDamagedGoodsCollection.findMany({
      where: { distributorId: normalizedDistributorId },
      orderBy: [{ scheduledFor: "desc" }, { id: "desc" }],
      take: 50,
      include: collectionInclude,
    }),
  ]);
  const reserved = new Map();
  for (const collection of scheduled) {
    for (const line of collection.lines) {
      reserved.set(line.inventorySkuId, (reserved.get(line.inventorySkuId) || 0) + line.scheduledQuantity);
    }
  }
  return {
    damagedGoods: balances.map((balance) => ({
      inventorySkuId: balance.inventorySkuId,
      productName: balance.inventorySku.product.name,
      size: balance.inventorySku.size,
      color: balance.inventorySku.color,
      quantityOnHand: balance.quantityOnHand,
      reservedForScheduledPickup: reserved.get(balance.inventorySkuId) || 0,
      availableToSchedule: Math.max(0, balance.quantityOnHand - (reserved.get(balance.inventorySkuId) || 0)),
    })),
    collections,
  };
};

export const scheduleDistributorDamagedGoodsCollection = async ({
  distributorId,
  scheduledFor,
  notes = null,
  lines: rawLines,
  idempotencyKey: rawIdempotencyKey,
  actor,
  client = prisma,
  now = new Date(),
} = {}) => {
  const actorId = clean(actor?.accountId);
  if (!actorId) throw fail("An authenticated administrator is required.", "ADMIN_ACTOR_REQUIRED", 401);
  const input = normalizeDamagedGoodsCollectionSchedule({ scheduledFor, notes, lines: rawLines, idempotencyKey: rawIdempotencyKey }, now);
  const normalizedDistributorId = clean(distributorId);
  const digest = requestHash({
    distributorId: normalizedDistributorId,
    scheduledFor: input.scheduledFor.toISOString(),
    notes: input.notes,
    lines: input.lines,
  });
  return client.$transaction(async (tx) => {
    const existing = await tx.distributorDamagedGoodsCollection.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: collectionInclude,
    });
    if (existing) {
      if (existing.requestHash !== digest || existing.distributorId !== normalizedDistributorId) {
        throw fail("This pickup key was already used with different details.", "IDEMPOTENCY_CONFLICT", 409);
      }
      return { collection: existing, replayed: true };
    }
    const distributor = await tx.distributor.findUnique({ where: { id: normalizedDistributorId }, select: { id: true } });
    if (!distributor) throw fail("Distributor not found.", "DISTRIBUTOR_NOT_FOUND", 404);
    const location = await tx.inventoryLocation.findFirst({
      where: { distributorId: normalizedDistributorId, kind: "DAMAGED", isActive: true, inventoryOwner: "PLATFORM" },
      select: { id: true },
    });
    if (!location) throw fail("This distributor has no damaged-stock location.", "DAMAGED_STOCK_LOCATION_NOT_FOUND", 409);
    const balances = await tx.inventoryBalance.findMany({
      where: { locationId: location.id, inventorySkuId: { in: input.lines.map((line) => line.inventorySkuId) } },
      select: { inventorySkuId: true, quantityOnHand: true },
    });
    const balanceBySku = new Map(balances.map((balance) => [balance.inventorySkuId, balance.quantityOnHand]));
    const activeCollections = await tx.distributorDamagedGoodsCollection.findMany({
      where: { distributorId: normalizedDistributorId, status: "SCHEDULED" },
      include: { lines: { select: { inventorySkuId: true, scheduledQuantity: true } } },
    });
    const reservedBySku = new Map();
    for (const collection of activeCollections) {
      for (const line of collection.lines) {
        reservedBySku.set(line.inventorySkuId, (reservedBySku.get(line.inventorySkuId) || 0) + line.scheduledQuantity);
      }
    }
    const skus = await tx.inventorySku.findMany({
      where: { id: { in: input.lines.map((line) => line.inventorySkuId) }, isActive: true },
      select: { id: true },
    });
    if (skus.length !== input.lines.length) throw fail("A pickup line references an inactive or unknown SKU.", "INVALID_DAMAGED_GOODS_SKU", 409);
    for (const line of input.lines) {
      const available = (balanceBySku.get(line.inventorySkuId) || 0) - (reservedBySku.get(line.inventorySkuId) || 0);
      if (line.scheduledQuantity > available) {
        throw fail(`Pickup quantity exceeds unreserved damaged stock for SKU ${line.inventorySkuId}.`, "DAMAGED_GOODS_QUANTITY_UNAVAILABLE", 409);
      }
    }
    const collection = await tx.distributorDamagedGoodsCollection.create({
      data: {
        distributorId: normalizedDistributorId,
        status: "SCHEDULED",
        scheduledFor: input.scheduledFor,
        idempotencyKey: input.idempotencyKey,
        requestHash: digest,
        notes: input.notes,
        createdByAccountId: actorId,
        lines: { create: input.lines },
      },
      include: collectionInclude,
    });
    await recordSystemAudit(auditActor(actor), {
      action: "DISTRIBUTOR_DAMAGED_GOODS_PICKUP_SCHEDULED",
      entityType: "DistributorDamagedGoodsCollection",
      entityId: collection.id,
      afterState: {
        distributorId: normalizedDistributorId,
        scheduledFor: input.scheduledFor,
        lines: input.lines,
      },
    }, { client: tx });
    return { collection, replayed: false };
  }, { isolationLevel: "Serializable" });
};

export const recordDistributorDamagedGoodsCollection = async ({
  distributorId,
  collectionId,
  lines: rawLines,
  notes = null,
  evidence = null,
  idempotencyKey: rawIdempotencyKey,
  actor,
  client = prisma,
  now = new Date(),
} = {}) => {
  const actorId = clean(actor?.accountId);
  if (!actorId) throw fail("An authenticated administrator is required.", "ADMIN_ACTOR_REQUIRED", 401);
  const normalizedDistributorId = clean(distributorId);
  const normalizedCollectionId = clean(collectionId);
  const current = await client.distributorDamagedGoodsCollection.findFirst({
    where: { id: normalizedCollectionId, distributorId: normalizedDistributorId },
    include: { lines: true },
  });
  if (!current) throw fail("Scheduled damaged-goods pickup not found.", "DAMAGED_GOODS_COLLECTION_NOT_FOUND", 404);
  const input = normalizeDamagedGoodsCollectionReceipt({
    lines: rawLines,
    notes,
    evidence,
    idempotencyKey: rawIdempotencyKey,
  }, current.lines);
  const digest = requestHash({
    distributorId: normalizedDistributorId,
    collectionId: normalizedCollectionId,
    notes: input.notes,
    evidence: input.evidence,
    lines: input.lines,
  });

  return client.$transaction(async (tx) => {
    const collection = await tx.distributorDamagedGoodsCollection.findFirst({
      where: { id: normalizedCollectionId, distributorId: normalizedDistributorId },
      include: collectionInclude,
    });
    if (!collection) throw fail("Scheduled damaged-goods pickup not found.", "DAMAGED_GOODS_COLLECTION_NOT_FOUND", 404);
    if (collection.collectionIdempotencyKey === input.idempotencyKey) {
      if (collection.collectionRequestHash !== digest) {
        throw fail("This pickup confirmation key was already used with different quantities.", "IDEMPOTENCY_CONFLICT", 409);
      }
      return { collection, replayed: true };
    }
    if (collection.status !== "SCHEDULED") {
      throw fail("This damaged-goods pickup has already been completed or cancelled.", "DAMAGED_GOODS_COLLECTION_NOT_OPEN", 409);
    }
    const damagedLocation = await tx.inventoryLocation.findFirst({
      where: { distributorId: normalizedDistributorId, kind: "DAMAGED", isActive: true, inventoryOwner: "PLATFORM" },
      select: { id: true },
    });
    if (!damagedLocation) throw fail("This distributor has no damaged-stock location.", "DAMAGED_STOCK_LOCATION_NOT_FOUND", 409);
    const receiptLocation = await ensureInventoryLocation(tx, {
      kind: "RETURN_RECEIPT",
      referenceId: collection.id,
      name: `Collected damaged distributor goods ${collection.id}`,
    });
    const inputByLine = new Map(input.lines.map((line) => [line.collectionLineId, line]));
    let totalScheduled = 0;
    let totalCollected = 0;
    for (const line of collection.lines) {
      const collectedQuantity = inputByLine.get(line.id)?.collectedQuantity ?? 0;
      totalScheduled += line.scheduledQuantity;
      totalCollected += collectedQuantity;
      if (!collectedQuantity) continue;
      const layers = await getLayerBalancesAtLocation(tx, line.inventorySkuId, damagedLocation.id);
      const allocations = planLayerRange(layers, 0, collectedQuantity);
      for (const allocation of allocations) {
        const layerKey = allocation.layer?.id || "uncosted";
        await applyInventoryMovement(tx, {
          inventorySkuId: line.inventorySkuId,
          sourceLocationId: damagedLocation.id,
          destinationLocationId: receiptLocation.id,
          quantity: allocation.quantity,
          movementType: "TRANSFER_DISPATCH",
          inventoryOwner: "PLATFORM",
          referenceType: "DISTRIBUTOR_DAMAGED_GOODS_COLLECTION",
          referenceId: collection.id,
          productionCostLayerId: allocation.layer?.id || null,
          idempotencyKey: `damaged-goods-pickup:${collection.id}:${line.id}:${layerKey}`,
          actorId,
          actorRole: "ADMIN",
          reason: `Admin scheduled pickup of damaged returned goods for ${new Date(collection.scheduledFor).toISOString()}.`,
        });
      }
      await tx.distributorDamagedGoodsCollectionLine.update({
        where: { id: line.id },
        data: { collectedQuantity },
      });
    }
    const updated = await tx.distributorDamagedGoodsCollection.update({
      where: { id: collection.id },
      data: {
        status: totalCollected === totalScheduled ? "COLLECTED" : "PARTIALLY_COLLECTED",
        collectionIdempotencyKey: input.idempotencyKey,
        collectionRequestHash: digest,
        receiptLocationId: receiptLocation.id,
        collectionNotes: input.notes,
        handoverEvidence: input.evidence,
        collectedByAccountId: actorId,
        collectedAt: now,
      },
      include: collectionInclude,
    });
    await recordSystemAudit(auditActor(actor), {
      action: totalCollected === totalScheduled
        ? "DISTRIBUTOR_DAMAGED_GOODS_PICKUP_COLLECTED"
        : "DISTRIBUTOR_DAMAGED_GOODS_PICKUP_PARTIALLY_COLLECTED",
      entityType: "DistributorDamagedGoodsCollection",
      entityId: collection.id,
      beforeState: { status: collection.status },
      afterState: {
        status: updated.status,
        collectedAt: now,
        receiptLocationId: receiptLocation.id,
        lines: input.lines,
      },
    }, { client: tx });
    return { collection: updated, replayed: false };
  }, { isolationLevel: "Serializable" });
};
