import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import { applyInventoryMovement, ensureInventoryLocation } from "../services/inventoryLedgerService.js";
import { syncProductStock } from "../services/stockSyncService.js";
import { recordSystemAudit } from "../services/auditService.js";
import {
  barcodeScanIdempotencyKey,
  cycleCountSubmissionMatches,
  normalizeCycleCountReview,
  normalizeCycleCountInput,
  normalizePrePackInput,
  normalizeWarehouseScanInput,
  resolveDistributorBarcode,
  fail,
} from "../services/distributorWarehouseService.js";
import { logger } from "../utils/logger.js";

const respondError = (res, error) => res.status(error.statusCode || 500).json({
  success: false,
  message: error.statusCode ? error.message : "The warehouse operation could not be completed.",
  ...(error.code ? { code: error.code } : {}),
});

export const getDistributorBarcode = async (req, res) => {
  try {
    const code = String(req.params.code || "").trim();
    const result = await prisma.$transaction(async (tx) =>
      resolveDistributorBarcode({ tx, distributorId: req.distributorId, code })
    );
    return res.json({ success: true, sku: result });
  } catch (error) {
    return respondError(res, error);
  }
};

export const listDistributorPrePacks = async (req, res) => {
  try {
    const prePacks = await prisma.distributorPrePack.findMany({
      where: { distributorId: req.distributorId, isActive: true },
      orderBy: { updatedAt: "desc" },
      include: {
        lines: {
          include: {
            inventorySku: {
              include: { product: { select: { id: true, name: true, image: true, price: true } } },
            },
          },
        },
      },
    });
    return res.json({ success: true, prePacks });
  } catch (error) {
    return respondError(res, error);
  }
};

export const createDistributorPrePack = async (req, res) => {
  try {
    const input = normalizePrePackInput(req.body);
    const prePack = await prisma.$transaction(async (tx) => {
      const skus = await tx.inventorySku.findMany({
        where: { id: { in: input.lines.map((line) => line.inventorySkuId) }, isActive: true },
        select: { id: true },
      });
      if (skus.length !== input.lines.length) {
        throw fail("Every pre-pack line must reference an active inventory SKU.", "INVALID_PRE_PACK_SKU", 409);
      }
      return tx.distributorPrePack.create({
        data: {
          distributorId: req.distributorId,
          name: input.name,
          description: input.description,
          createdByAccountId: req.auth.accountId,
          lines: { create: input.lines },
        },
        include: { lines: { include: { inventorySku: { include: { product: true } } } } },
      });
    }, { isolationLevel: "Serializable" });
    return res.status(201).json({ success: true, prePack: prePack });
  } catch (error) {
    return respondError(res, error);
  }
};

export const recordDistributorWarehouseScan = async (req, res) => {
  try {
    const input = normalizeWarehouseScanInput(req.body);
    const suppliedKey = String(req.headers["idempotency-key"] || req.body.idempotencyKey || "").trim();
    if (suppliedKey.length > 191) throw fail("Idempotency-Key is too long.");
    const event = await prisma.$transaction(async (tx) => {
      const sku = await resolveDistributorBarcode({ tx, distributorId: req.distributorId, code: input.scanCode });
      const key = suppliedKey || barcodeScanIdempotencyKey({
        distributorId: req.distributorId,
        operation: input.operation,
        scanCode: input.scanCode,
        referenceId: input.referenceId,
        actorId: req.auth.accountId,
      });
      const replay = await tx.warehouseScanEvent.findUnique({ where: { idempotencyKey: key } });
      if (replay) {
        const replayMatches = replay.distributorId === req.distributorId &&
          replay.operation === input.operation &&
          replay.scanCode === input.scanCode &&
          replay.referenceId === input.referenceId &&
          replay.quantity === input.quantity &&
          replay.inventorySkuId === sku.inventorySkuId;
        if (!replayMatches) {
          throw fail("The scan idempotency key was used for different scan details.", "IDEMPOTENCY_CONFLICT", 409);
        }
        return { event: replay, expected: replay.matched, sku, replayed: true };
      }
      if (input.expectedInventorySkuId && input.expectedInventorySkuId !== sku.inventorySkuId) {
        const mismatch = await tx.warehouseScanEvent.create({
          data: {
            distributorId: req.distributorId,
            inventorySkuId: sku.inventorySkuId,
            scanCode: input.scanCode,
            operation: input.operation,
            referenceType: input.referenceType,
            referenceId: input.referenceId,
            quantity: input.quantity,
            matched: false,
            idempotencyKey: key,
            actorAccountId: req.auth.accountId,
          },
        });
        return { event: mismatch, expected: false, sku };
      }
      const created = await tx.warehouseScanEvent.create({
        data: {
          distributorId: req.distributorId,
          inventorySkuId: sku.inventorySkuId,
          scanCode: input.scanCode,
          operation: input.operation,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          quantity: input.quantity,
          matched: true,
          idempotencyKey: key,
          actorAccountId: req.auth.accountId,
        },
      });
      return { event: created, expected: true, sku };
    }, { isolationLevel: "Serializable" });

    if (!event.expected) {
      return res.status(409).json({
        success: false,
        code: "WRONG_SKU_SCAN",
        message: `Scanned ${event.sku.productName} (${event.sku.size}/${event.sku.color}) does not match the expected SKU.`,
        scannedSku: event.sku,
      });
    }
    return res.json({ success: true, matched: true, scan: event.event, sku: event.sku });
  } catch (error) {
    return respondError(res, error);
  }
};

export const createDistributorCycleCount = async (req, res) => {
  let input;
  try {
    input = normalizeCycleCountInput(req.body);
    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.warehouseCycleCount.findUnique({
        where: { countCode: input.countCode },
        include: { lines: true },
      });
      if (existing) {
        if (!cycleCountSubmissionMatches(existing, req.distributorId, input)) {
          throw fail("This cycle count code is already in use for different count details.", "CYCLE_COUNT_CODE_CONFLICT", 409);
        }
        return { count: existing, replayed: true };
      }

      const destination = await tx.inventoryLocation.findFirst({
        where: { kind: "DISTRIBUTOR", distributorId: req.distributorId, isActive: true },
        select: { id: true },
      });
      if (!destination) throw fail("No active distributor inventory location was found.", "DISTRIBUTOR_LOCATION_NOT_FOUND", 409);
      const activeSkus = await tx.inventorySku.findMany({
        where: { id: { in: input.lines.map((line) => line.inventorySkuId) }, isActive: true },
        select: { id: true },
      });
      if (activeSkus.length !== input.lines.length) {
        throw fail("The cycle count includes an unknown or inactive SKU.", "INVALID_CYCLE_COUNT_SKU", 400);
      }
      const balances = await tx.inventoryBalance.findMany({
        where: {
          locationId: destination.id,
          inventorySkuId: { in: input.lines.map((line) => line.inventorySkuId) },
        },
        select: { inventorySkuId: true, quantityOnHand: true, reservedQuantity: true },
      });
      const balanceBySku = new Map(balances.map((balance) => [balance.inventorySkuId, balance]));
      const count = await tx.warehouseCycleCount.create({
        data: {
          distributorId: req.distributorId,
          countCode: input.countCode,
          notes: input.notes,
          createdByAccountId: req.auth.accountId,
          lines: {
            create: input.lines.map((line) => {
              const balance = balanceBySku.get(line.inventorySkuId);
              const systemQuantity = balance ? Number(balance.quantityOnHand) : 0;
              return {
                inventorySkuId: line.inventorySkuId,
                systemQuantity,
                countedQuantity: line.countedQuantity,
                varianceQuantity: line.countedQuantity - systemQuantity,
                note: line.note,
              };
            }),
          },
        },
        include: { lines: { include: { inventorySku: { include: { product: true } } } } },
      });
      return { count, replayed: false };
    }, { isolationLevel: "Serializable" });
    return res.status(outcome.replayed ? 200 : 201).json({
      success: true,
      cycleCount: outcome.count,
      ...(outcome.replayed ? { replayed: true } : {}),
    });
  } catch (error) {
    if (error.code === "P2002" && input) {
      try {
        const existing = await prisma.warehouseCycleCount.findUnique({
          where: { countCode: input.countCode },
          include: { lines: true },
        });
        if (cycleCountSubmissionMatches(existing, req.distributorId, input)) {
          return res.status(200).json({ success: true, cycleCount: existing, replayed: true });
        }
        if (existing) {
          return res.status(409).json({
            success: false,
            code: "CYCLE_COUNT_CODE_CONFLICT",
            message: "This cycle count code is already in use for different count details.",
          });
        }
      } catch (lookupError) {
        logger.error("Distributor cycle count replay lookup failed.", {
          errorCode: lookupError.code || null,
          errorMessage: lookupError.message,
          correlationId: req.correlationId || null,
        });
      }
    }
    if (error.code === "P2003") {
      error = fail("The cycle count includes an unknown SKU.", "INVALID_CYCLE_COUNT_SKU", 400);
    } else if (error.code === "P2002") {
      error = fail("The cycle count code or SKU lines conflict with an existing count. Start a new count.", "CYCLE_COUNT_CODE_CONFLICT", 409);
    } else if (error.code === "P2021" || error.code === "P2022") {
      error = fail("Warehouse cycle-count storage is unavailable; apply the warehouse database migration.", "WAREHOUSE_SCHEMA_NOT_READY", 503);
    } else if (error.code === "P2034") {
      error = fail("The warehouse inventory changed while the count was being recorded. Retry the same count.", "CYCLE_COUNT_RETRY", 409);
    }
    if (!error.statusCode) {
      logger.error("Distributor cycle count failed.", {
        errorCode: error.code || null,
        errorMessage: error.message,
        correlationId: req.correlationId || null,
      });
    }
    return respondError(res, error);
  }
};

export const listDistributorCycleCounts = async (req, res) => {
  try {
    const counts = await prisma.warehouseCycleCount.findMany({
      where: { distributorId: req.distributorId },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { lines: { include: { inventorySku: { include: { product: true } } } } },
    });
    return res.json({ success: true, cycleCounts: counts });
  } catch (error) {
    return respondError(res, error);
  }
};

export const listAdminDistributorCycleCounts = async (req, res) => {
  try {
    const distributorId = String(req.params.id || "").trim();
    const counts = await prisma.warehouseCycleCount.findMany({
      where: { distributorId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 100,
      include: {
        lines: {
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
          orderBy: { inventorySkuId: "asc" },
        },
      },
    });
    return res.json({ success: true, cycleCounts: counts });
  } catch (error) {
    return respondError(res, error);
  }
};

export const reviewAdminDistributorCycleCount = async (req, res) => {
  try {
    const distributorId = String(req.params.id || "").trim();
    const countId = String(req.params.countId || "").trim();
    const actorId = String(req.auth?.accountId || "").trim();
    if (!actorId) throw fail("An authenticated administrator is required.", "ADMIN_ACTOR_REQUIRED", 401);
    const input = normalizeCycleCountReview({
      ...req.body,
      idempotencyKey: req.headers["idempotency-key"] || req.body?.idempotencyKey,
    });
    const requestHash = createHash("sha256").update(JSON.stringify({
      distributorId,
      countId,
      decision: input.decision,
      notes: input.notes,
      evidence: input.evidence,
    })).digest("hex");
    const count = await prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM WarehouseCycleCount WHERE id = ${countId} AND distributorId = ${distributorId} FOR UPDATE`;
      }
      const current = await tx.warehouseCycleCount.findFirst({
        where: { id: countId, distributorId },
        include: { lines: { orderBy: { inventorySkuId: "asc" } } },
      });
      if (!current) throw fail("Cycle count not found.", "CYCLE_COUNT_NOT_FOUND", 404);
      if (current.reviewIdempotencyKey === input.idempotencyKey) {
        if (current.reviewRequestHash !== requestHash) {
          throw fail("This review key was already used with different cycle-count details.", "IDEMPOTENCY_CONFLICT", 409);
        }
        return current;
      }
      if (current.status !== "OPEN") {
        throw fail("This cycle count has already been reviewed.", "CYCLE_COUNT_ALREADY_REVIEWED", 409);
      }

      if (input.decision === "APPROVE") {
        const location = await tx.inventoryLocation.findFirst({
          where: { kind: "DISTRIBUTOR", distributorId, isActive: true, inventoryOwner: "PLATFORM" },
          select: { id: true },
        });
        if (!location) throw fail("No active distributor inventory location was found.", "DISTRIBUTOR_LOCATION_NOT_FOUND", 409);
        for (const line of current.lines) {
          const balance = await tx.inventoryBalance.findUnique({
            where: { locationId_inventorySkuId: { locationId: location.id, inventorySkuId: line.inventorySkuId } },
          });
          const currentQuantity = balance?.quantityOnHand || 0;
          if (currentQuantity !== line.systemQuantity) {
            throw fail(
              `Stock for SKU ${line.inventorySkuId} changed after this count. Record a fresh count before applying it.`,
              "CYCLE_COUNT_STALE",
              409,
            );
          }
          const variance = line.countedQuantity - line.systemQuantity;
          if (!variance) continue;
          await applyInventoryMovement(tx, {
            inventorySkuId: line.inventorySkuId,
            sourceLocationId: variance < 0 ? location.id : null,
            destinationLocationId: variance > 0 ? location.id : null,
            quantity: Math.abs(variance),
            movementType: "ADJUSTMENT",
            inventoryOwner: "PLATFORM",
            referenceType: "WAREHOUSE_CYCLE_COUNT",
            referenceId: current.id,
            idempotencyKey: `cycle-count-adjustment:${current.id}:${line.id}`,
            actorId,
            actorRole: "ADMIN",
            reason: `Admin-approved cycle count ${current.countCode}: ${input.notes}${input.evidence.length ? ` Evidence: ${input.evidence.join(", ")}` : ""}`,
          });
        }
        const affectedSkus = await tx.inventorySku.findMany({
          where: { id: { in: current.lines.map((line) => line.inventorySkuId) } },
          select: { productId: true },
        });
        const affectedProductIds = [...new Set(affectedSkus.map((sku) => sku.productId))];
        await Promise.all(affectedProductIds.map((productId) =>
          syncProductStock(productId, { client: tx, throwOnError: true })
        ));
      }

      const updated = await tx.warehouseCycleCount.update({
        where: { id: current.id },
        data: {
          status: input.decision === "APPROVE" ? "COMPLETED" : "CANCELLED",
          completedByAccountId: actorId,
          completedAt: new Date(),
          reviewNotes: input.notes,
          reviewEvidence: input.evidence,
          reviewIdempotencyKey: input.idempotencyKey,
          reviewRequestHash: requestHash,
        },
        include: { lines: { orderBy: { inventorySkuId: "asc" } } },
      });
      await recordSystemAudit({
        actorId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
        ipAddress: req.ip || null,
        userAgent: req.get("user-agent") || null,
        correlationId: req.requestId || req.correlationId || null,
      }, {
        action: input.decision === "APPROVE" ? "DISTRIBUTOR_CYCLE_COUNT_ADJUSTED" : "DISTRIBUTOR_CYCLE_COUNT_REJECTED",
        entityType: "WarehouseCycleCount",
        entityId: current.id,
        beforeState: { status: current.status },
        afterState: {
          status: updated.status,
          reviewNotes: input.notes,
          varianceLines: current.lines.filter((line) => line.varianceQuantity !== 0).length,
        },
      }, { client: tx });
      return updated;
    }, { isolationLevel: "Serializable" });
    return res.status(200).json({ success: true, cycleCount: count });
  } catch (error) {
    if (error.code === "P2021" || error.code === "P2022") {
      error = fail("Cycle-count review storage is unavailable; apply the warehouse database migration.", "WAREHOUSE_SCHEMA_NOT_READY", 503);
    } else if (error.code === "P2034") {
      error = fail("Inventory changed during cycle-count review. Refresh and retry.", "CYCLE_COUNT_RETRY", 409);
    }
    return respondError(res, error);
  }
};
