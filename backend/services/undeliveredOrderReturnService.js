import { prisma } from "../config/db.js";
import {
  applyInventoryMovement,
  ensureInventoryLocation,
} from "./inventoryLedgerService.js";
import { syncProductStock } from "./stockSyncService.js";
import { reconcilePurchaseRewardsForOrderChange } from "./purchaseRewardService.js";

const fail = (message, code = "UNDELIVERED_RETURN_ERROR", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
const evidenceUrlValid = (value) => {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:";
  } catch {
    return false;
  }
};

export const confirmUndeliveredOrderPhysicalReturn = async ({
  deliveryId = null,
  assignmentId = null,
  distributorId = null,
  result,
  evidenceUrl,
  notes = "",
  actorId,
  actorRole = "ADMIN",
  client = prisma,
}) => {
  const normalizedResult = String(result || "").trim().toUpperCase();
  if (!["RESTOCKABLE", "DAMAGED"].includes(normalizedResult)) {
    throw fail("Choose RESTOCKABLE or DAMAGED.", "INVALID_UNDELIVERED_RETURN_RESULT");
  }
  if (!evidenceUrlValid(evidenceUrl)) {
    throw fail("HTTPS evidence is required for physical undelivered-return confirmation.", "UNDELIVERED_RETURN_EVIDENCE_REQUIRED");
  }
  if (!deliveryId && (!assignmentId || !distributorId)) {
    throw fail("A delivery or distributor assignment is required.", "UNDELIVERED_RETURN_CONTEXT_REQUIRED");
  }

  return client.$transaction(async (tx) => {
    let orderId;
    let resolvedDistributorId = distributorId;
    let deliveryReturnKey;

    if (deliveryId) {
      const delivery = await tx.deliveryOrder.findUnique({
        where: { id: deliveryId },
        select: {
          id: true,
          orderId: true,
          distributorId: true,
          state: true,
          deliveredAt: true,
          ncmReconciliationRequired: true,
        },
      });
      if (!delivery) throw fail("NCM delivery was not found.", "DELIVERY_NOT_FOUND", 404);
      if (delivery.deliveredAt || delivery.state === "DELIVERED") {
        throw fail("Delivered orders must use the return workflow, not undelivered-return restocking.", "DELIVERY_ALREADY_CONFIRMED", 409);
      }
      if (!["CUSTOMER_NOT_FOUND", "OUT_FOR_DELIVERY", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "RETURN_REQUESTED", "RETURNED"].includes(delivery.state)) {
        throw fail("The NCM delivery is not in a physical-return state.", "UNDELIVERED_RETURN_STATE_INVALID", 409);
      }
      orderId = delivery.orderId;
      resolvedDistributorId = delivery.distributorId;
      deliveryReturnKey = `NCM_UNDELIVERED_RETURN:${delivery.id}`;
    } else {
      const assignment = await tx.orderAssignment.findFirst({
        where: { id: assignmentId, distributorId },
      });
      if (!assignment) throw fail("Distributor assignment was not found.", "ASSIGNMENT_NOT_FOUND", 404);
      if (assignment.deliveredAt || ["delivered", "Delivered"].includes(assignment.status)) {
        throw fail("Delivered orders must use the customer-return workflow.", "DELIVERY_ALREADY_CONFIRMED", 409);
      }
      if (!["dispatched", "on_the_way", "out_for_delivery", "customer_not_found", "undelivered"].includes(String(assignment.status || "").trim().toLowerCase())) {
        throw fail("The self-delivery order is not in a failed-attempt state.", "UNDELIVERED_RETURN_STATE_INVALID", 409);
      }
      orderId = assignment.orderId;
      deliveryReturnKey = `SELF_UNDELIVERED_RETURN:${assignment.id}`;
    }

    if (!orderId || !resolvedDistributorId) {
      throw fail("The order and destination distributor are missing.", "UNDELIVERED_RETURN_CONTEXT_INVALID");
    }

    const existing = await tx.deliveryReturn.findFirst({
      where: {
        orderId,
        restockDecision: { in: ["RESTOCKABLE", "DAMAGED"] },
        receivedAt: { not: null },
        inspectedAt: { not: null },
      },
    });
    if (existing) {
      return { replayed: true, returnRecord: existing, restockedQuantity: 0, damagedQuantity: 0 };
    }

    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, items: true, status: true, fulfillmentStatus: true },
    });
    if (!order) throw fail("Order was not found.", "ORDER_NOT_FOUND", 404);

    const hubLocation = await ensureInventoryLocation(tx, {
      kind: "DISTRIBUTOR",
      distributorId: resolvedDistributorId,
      name: `Distributor ${resolvedDistributorId.slice(-8)}`,
    });
    const damagedLocation = await ensureInventoryLocation(tx, {
      kind: "DAMAGED",
      distributorId: resolvedDistributorId,
      name: `Damaged stock ${resolvedDistributorId.slice(-8)}`,
    });

    let restockedQuantity = 0;
    let damagedQuantity = 0;
    const affectedProductIds = new Set();

    for (const item of parseJsonArray(order.items)) {
      const productId = String(item.productId || item._id || item.id || "").trim();
      const quantity = Number(item.quantity || 1);
      if (!productId || !Number.isSafeInteger(quantity) || quantity < 1) continue;
      const sku = await tx.inventorySku.findUnique({
        where: {
          productId_sizeKey_colorKey: {
            productId,
            sizeKey: normalizeSkuKey(item.size),
            colorKey: normalizeSkuKey(item.color),
          },
        },
        select: { id: true, isActive: true },
      });
      if (!sku?.isActive) continue;
      affectedProductIds.add(productId);

      const priorFulfillment = await tx.inventoryLedgerEntry.findMany({
        where: {
          inventorySkuId: sku.id,
          referenceType: "ORDER",
          referenceId: orderId,
          movementType: "FULFILLMENT",
        },
        select: { quantity: true },
      });
      const alreadyConsumed = priorFulfillment.reduce((sum, entry) => sum + entry.quantity, 0);

      if (normalizedResult === "RESTOCKABLE") {
        if (alreadyConsumed > 0) {
          await applyInventoryMovement(tx, {
            inventorySkuId: sku.id,
            destinationLocationId: hubLocation.id,
            quantity: alreadyConsumed,
            movementType: "RETURN",
            referenceType: "UNDELIVERED_ORDER_RETURN",
            referenceId: orderId,
            idempotencyKey: `${deliveryReturnKey}:RESTOCK:${sku.id}`,
            actorId: String(actorId || "SYSTEM"),
            actorRole: String(actorRole || "ADMIN").toUpperCase(),
            reason: `Undelivered order physically returned and restocked: ${orderId}`,
          });
          restockedQuantity += alreadyConsumed;
          const allocations = await tx.manufacturerInventoryCostAllocation.findMany({
            where: { orderId, state: "CONSUMED" },
            include: { costLayer: { select: { id: true, inventorySkuId: true } } },
            orderBy: [{ orderItemIndex: "asc" }, { createdAt: "asc" }],
          });
          let remaining = alreadyConsumed;
          for (const allocation of allocations) {
            if (remaining <= 0) break;
            if (allocation.costLayer?.inventorySkuId !== sku.id) continue;
            const restorable = allocation.quantity - allocation.returnedQuantity;
            if (restorable <= 0) continue;
            const quantityToReturn = Math.min(remaining, restorable);
            const updated = await tx.manufacturerInventoryCostAllocation.updateMany({
              where: { id: allocation.id, state: "CONSUMED", returnedQuantity: allocation.returnedQuantity },
              data: { returnedQuantity: { increment: quantityToReturn } },
            });
            if (updated.count === 1) {
              await tx.manufacturerInventoryCostLayer.update({
                where: { id: allocation.costLayerId },
                data: {
                  consumedQuantity: { decrement: quantityToReturn },
                  availableQuantity: { increment: quantityToReturn },
                },
              });
              remaining -= quantityToReturn;
            }
          }
        }
      } else if (normalizedResult === "DAMAGED") {
        if (alreadyConsumed > 0) {
          await applyInventoryMovement(tx, {
            inventorySkuId: sku.id,
            destinationLocationId: damagedLocation.id,
            quantity: alreadyConsumed,
            movementType: "ADJUSTMENT",
            referenceType: "UNDELIVERED_ORDER_RETURN",
            referenceId: orderId,
            idempotencyKey: `${deliveryReturnKey}:DAMAGE:${sku.id}`,
            actorId: String(actorId || "SYSTEM"),
            actorRole: String(actorRole || "ADMIN").toUpperCase(),
            reason: `Undelivered order physically returned damaged: ${orderId}`,
          });
          const allocations = await tx.manufacturerInventoryCostAllocation.findMany({
            where: { orderId, state: "CONSUMED" },
            include: { costLayer: { select: { id: true, inventorySkuId: true } } },
            orderBy: [{ orderItemIndex: "asc" }, { createdAt: "asc" }],
          });
          let remaining = alreadyConsumed;
          for (const allocation of allocations) {
            if (remaining <= 0) break;
            if (allocation.costLayer?.inventorySkuId !== sku.id) continue;
            const restorable = allocation.quantity - allocation.returnedQuantity;
            if (restorable <= 0) continue;
            const quantityToReturn = Math.min(remaining, restorable);
            const updated = await tx.manufacturerInventoryCostAllocation.updateMany({
              where: { id: allocation.id, state: "CONSUMED", returnedQuantity: allocation.returnedQuantity },
              data: { returnedQuantity: { increment: quantityToReturn } },
            });
            if (updated.count === 1) {
              await tx.manufacturerInventoryCostLayer.update({
                where: { id: allocation.costLayerId },
                data: { consumedQuantity: { decrement: quantityToReturn } },
              });
              remaining -= quantityToReturn;
            }
          }
        } else {
          await applyInventoryMovement(tx, {
            inventorySkuId: sku.id,
            sourceLocationId: hubLocation.id,
            destinationLocationId: damagedLocation.id,
            quantity,
            movementType: "DAMAGE",
            referenceType: "UNDELIVERED_ORDER_RETURN",
            referenceId: orderId,
            idempotencyKey: `${deliveryReturnKey}:DAMAGE:${sku.id}`,
            actorId: String(actorId || "SYSTEM"),
            actorRole: String(actorRole || "ADMIN").toUpperCase(),
            reason: `Undelivered order physically returned damaged: ${orderId}`,
          });
        }
        damagedQuantity += alreadyConsumed > 0 ? alreadyConsumed : quantity;
        await tx.inventoryDiscrepancy.create({
          data: {
            distributorId: resolvedDistributorId,
            inventoryLocationId: damagedLocation.id,
            inventorySkuId: sku.id,
            discrepancyType: "DELIVERY_DAMAGE",
            custodyStage: "UNDELIVERED_RETURN_RECEIPT",
            quantity: alreadyConsumed > 0 ? alreadyConsumed : quantity,
            status: "OPEN",
            reportedBy: String(actorId || "SYSTEM"),
            reportedByRole: String(actorRole || "ADMIN").toUpperCase(),
            evidence: { evidenceUrl: String(evidenceUrl).trim(), notes: String(notes || "").trim() },
            details: String(notes || "Undelivered parcel returned damaged").trim(),
            idempotencyKey: `${deliveryReturnKey}:DISCREPANCY:${sku.id}`,
          },
        });
      }
    }

    const now = new Date();
    let returnRecord = null;
    const existingForOrder = await tx.deliveryReturn.findFirst({ where: { orderId } });
    if (existingForOrder) {
      returnRecord = await tx.deliveryReturn.update({
        where: { id: existingForOrder.id },
        data: {
          state: "RECEIVED_AND_INSPECTED",
          receivedAt: now,
          inspectedAt: now,
          inspectionResult: normalizedResult,
          restockDecision: normalizedResult,
          notes: JSON.stringify({ evidenceUrl: String(evidenceUrl).trim(), restockedQuantity, damagedQuantity }),
        },
      });
    } else if (deliveryId) {
      returnRecord = await tx.deliveryReturn.create({
        data: {
          deliveryOrderId: deliveryId,
          orderId,
          distributorId: resolvedDistributorId,
          state: "RECEIVED_AND_INSPECTED",
          returnReason: String(notes || "Undelivered parcel physically returned").trim(),
          receivedAt: now,
          inspectedAt: now,
          inspectionResult: normalizedResult,
          restockDecision: normalizedResult,
          notes: JSON.stringify({ evidenceUrl: String(evidenceUrl).trim(), restockedQuantity, damagedQuantity }),
        },
      });
    }

    await tx.orderAssignment.updateMany({
      where: { orderId, distributorId: resolvedDistributorId },
      data: { status: "returned", returnedAt: now },
    });
    await tx.order.update({
      where: { id: orderId },
      data: { status: "Returned", fulfillmentStatus: "returned" },
    });
    await reconcilePurchaseRewardsForOrderChange(tx, orderId);
    await Promise.all([...affectedProductIds].map((productId) =>
      syncProductStock(productId, { client: tx, throwOnError: true })
    ));

    return {
      replayed: false,
      returnRecord,
      restockedQuantity,
      damagedQuantity,
    };
  }, { isolationLevel: "Serializable" });
};
