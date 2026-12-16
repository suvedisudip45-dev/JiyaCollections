import { randomUUID } from "node:crypto";
import {
  applyInventoryMovement,
  ensureInventoryLocation,
  ensureInventorySku,
} from "./inventoryLedgerService.js";
import { syncProductStock } from "./stockSyncService.js";

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });
const normalized = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const parseArray = (items) => {
  if (Array.isArray(items)) return items;
  if (typeof items !== "string") return [];
  try {
    const parsed = JSON.parse(items);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const groupItemsBySku = async (tx, items, { includeCondition = false } = {}) => {
  const grouped = new Map();
  for (const item of parseArray(items)) {
    const productId = String(item.productId || "").trim();
    const quantity = Number(item.quantity);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("Exchange custody items require a product and positive whole-number quantities.", "EXCHANGE_CUSTODY_ITEMS_INVALID");
    }
    const sku = await ensureInventorySku(tx, {
      productId,
      size: item.size || "Standard",
      color: item.color || "Standard",
    });
    const condition = String(item.condition || "GOOD").toUpperCase();
    const groupKey = includeCondition ? `${sku.id}:${condition}` : sku.id;
    const current = grouped.get(groupKey) || {
      inventorySkuId: sku.id,
      productId,
      quantity: 0,
      condition,
      conditionNotes: item.conditionNotes || null,
      inventoryUnitIds: [],
    };
    current.quantity += quantity;
    current.inventoryUnitIds.push(...(item.inventoryUnitIds || []));
    grouped.set(groupKey, current);
  }
  if (!grouped.size) throw fail("Exchange custody has no inventory lines.", "EXCHANGE_CUSTODY_ITEMS_EMPTY");
  return [...grouped.values()];
};

export const reserveExchangeReplacementInventory = async ({ tx, distributorId, items }) => {
  if (!distributorId) throw fail("The exchange has no distributor stock owner.", "EXCHANGE_DISTRIBUTOR_MISSING");
  const quantities = new Map();
  for (const item of parseArray(items)) {
    const productId = String(item.productId || "").trim();
    const sizeKey = normalized(item.size);
    const colorKey = normalized(item.color);
    const quantity = Number(item.quantity);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("Replacement items require valid SKUs and positive whole-number quantities.", "EXCHANGE_REPLACEMENT_ITEMS_INVALID");
    }
    const key = JSON.stringify([productId, sizeKey, colorKey]);
    const existing = quantities.get(key);
    if (existing) existing.quantity += quantity;
    else quantities.set(key, { productId, sizeKey, colorKey, quantity });
  }

  const reservations = [];
  for (const item of quantities.values()) {
    const sku = await tx.inventorySku.findUnique({
      where: { productId_sizeKey_colorKey: { productId: item.productId, sizeKey: item.sizeKey, colorKey: item.colorKey } },
      select: { id: true, isActive: true },
    });
    if (!sku?.isActive) {
      throw fail(`Replacement SKU is missing or inactive for product ${item.productId}.`, "EXCHANGE_REPLACEMENT_SKU_MISSING");
    }
    const balances = await tx.inventoryBalance.findMany({
      where: {
        inventorySkuId: sku.id,
        location: { distributorId, kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", isActive: true },
      },
      orderBy: { locationId: "asc" },
    });
    let remaining = item.quantity;
    for (const balance of balances) {
      const available = balance.quantityOnHand - balance.reservedQuantity;
      const reserveQuantity = Math.min(remaining, available);
      if (reserveQuantity <= 0) continue;
      const updated = await tx.inventoryBalance.updateMany({
        where: {
          id: balance.id,
          quantityOnHand: balance.quantityOnHand,
          reservedQuantity: balance.reservedQuantity,
        },
        data: { reservedQuantity: { increment: reserveQuantity } },
      });
      if (updated.count !== 1) throw fail("Distributor stock changed while approving the exchange. Retry the review.", "EXCHANGE_STOCK_CONFLICT");
      reservations.push({ productId: item.productId, inventorySkuId: sku.id, locationId: balance.locationId, quantity: reserveQuantity });
      remaining -= reserveQuantity;
      if (remaining === 0) break;
    }
    if (remaining > 0) {
      throw fail(`Insufficient distributor replacement stock for product ${item.productId}.`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE");
    }
  }
  return reservations;
};

export const releaseExchangeReplacementInventory = async ({ tx, reservations, requestId }) => {
  if (!Array.isArray(reservations) || !reservations.length) {
    throw fail("The exchange replacement reservation cannot be verified for release.", "EXCHANGE_RESERVATION_MISSING");
  }
  for (const reservation of reservations) {
    const quantity = Number(reservation.quantity);
    if (!reservation.inventorySkuId || !reservation.locationId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("The recorded replacement reservation is invalid; reconcile inventory before closing this exchange.", "EXCHANGE_RESERVATION_INVALID");
    }
    const balance = await tx.inventoryBalance.findUnique({
      where: { locationId_inventorySkuId: { locationId: reservation.locationId, inventorySkuId: reservation.inventorySkuId } },
    });
    if (!balance || balance.reservedQuantity < quantity) {
      throw fail("The recorded replacement reservation no longer matches distributor inventory.", "EXCHANGE_RESERVATION_CONFLICT");
    }
    const released = await tx.inventoryBalance.updateMany({
      where: { id: balance.id, reservedQuantity: balance.reservedQuantity },
      data: { reservedQuantity: { decrement: quantity } },
    });
    if (released.count !== 1) throw fail("Replacement inventory changed while closing the exchange. Retry after reconciliation.", "EXCHANGE_RESERVATION_CONFLICT");
  }
};

export const consumeExchangeReplacementInventory = async ({
  tx,
  request,
  reservations,
  scannedUnitIdsBySku = new Map(),
  actorId,
  actorRole,
}) => {
  if (!Array.isArray(reservations) || !reservations.length) {
    throw fail("The approved replacement stock reservation could not be found.", "EXCHANGE_RESERVATION_MISSING");
  }
  const products = new Set();
  const allocated = new Map();
  const requested = new Map();
  const items = parseArray(request.replacementItems).length ? parseArray(request.replacementItems) : parseArray(request.items);
  for (const item of items) {
    const key = JSON.stringify([item.productId, normalized(item.size), normalized(item.color)]);
    requested.set(key, (requested.get(key) || 0) + Number(item.quantity || 0));
  }
  for (const reservation of reservations) {
    const sku = await tx.inventorySku.findUnique({
      where: { id: reservation.inventorySkuId },
      select: { productId: true, sizeKey: true, colorKey: true, isActive: true },
    });
    if (!sku?.isActive) throw fail("A reserved replacement SKU is no longer active.", "EXCHANGE_REPLACEMENT_SKU_MISSING");
    const key = JSON.stringify([sku.productId, normalized(sku.sizeKey), normalized(sku.colorKey)]);
    allocated.set(key, (allocated.get(key) || 0) + Number(reservation.quantity || 0));
    products.add(sku.productId);
  }
  if (requested.size !== allocated.size || [...requested].some(([key, quantity]) => allocated.get(key) !== quantity)) {
    throw fail("The recorded stock reservation does not match the approved replacement items.", "EXCHANGE_RESERVATION_MISMATCH");
  }
  const allScannedUnitIds = [...scannedUnitIdsBySku.values()].flat();
  const scannedUnits = allScannedUnitIds.length
    ? await tx.inventoryUnit.findMany({
        where: {
          id: { in: allScannedUnitIds },
          status: "IN_STOCK",
          currentLocationId: { in: reservations.map((reservation) => reservation.locationId) },
        },
        select: { id: true, inventorySkuId: true, currentLocationId: true },
      })
    : [];
  if (scannedUnits.length !== allScannedUnitIds.length) {
    throw fail("One or more scanned replacement units are no longer available at the distributor hub.", "EXCHANGE_REPLACEMENT_UNIT_UNAVAILABLE");
  }
  for (const [inventorySkuId, unitIds] of scannedUnitIdsBySku) {
    const reservedQuantity = reservations
      .filter((reservation) => reservation.inventorySkuId === inventorySkuId)
      .reduce((total, reservation) => total + Number(reservation.quantity || 0), 0);
    if (unitIds.length > reservedQuantity) {
      throw fail("Scanned replacement units exceed the reserved replacement quantity.", "EXCHANGE_REPLACEMENT_UNIT_QUANTITY_MISMATCH");
    }
  }
  const unitIdsBySkuAndLocation = new Map();
  for (const unit of scannedUnits) {
    const key = `${unit.inventorySkuId}:${unit.currentLocationId}`;
    if (!reservations.some((reservation) =>
      reservation.inventorySkuId === unit.inventorySkuId &&
      reservation.locationId === unit.currentLocationId
    )) {
      throw fail("A scanned replacement unit is not covered by the reserved distributor stock.", "EXCHANGE_REPLACEMENT_UNIT_RESERVATION_MISMATCH");
    }
    const ids = unitIdsBySkuAndLocation.get(key) || [];
    ids.push(unit.id);
    unitIdsBySkuAndLocation.set(key, ids);
  }
  for (const reservation of reservations) {
    const quantity = Number(reservation.quantity);
    const balance = await tx.inventoryBalance.findUnique({
      where: { locationId_inventorySkuId: { locationId: reservation.locationId, inventorySkuId: reservation.inventorySkuId } },
    });
    if (!balance || balance.quantityOnHand < quantity || balance.reservedQuantity < quantity) {
      throw fail("Reserved replacement stock is no longer available at the distributor hub.", "EXCHANGE_RESERVATION_UNAVAILABLE");
    }
    const updated = await tx.inventoryBalance.updateMany({
      where: {
        id: balance.id,
        quantityOnHand: balance.quantityOnHand,
        reservedQuantity: balance.reservedQuantity,
      },
      data: {
        reservedQuantity: { decrement: quantity },
      },
    });
    if (updated.count !== 1) throw fail("Replacement stock changed during dispatch. Retry the action.", "EXCHANGE_STOCK_CONFLICT");
    await applyInventoryMovement(tx, {
      inventorySkuId: reservation.inventorySkuId,
      sourceLocationId: reservation.locationId,
      quantity,
      movementType: "FULFILLMENT",
      referenceType: "EXCHANGE",
      referenceId: request.id,
      inventoryUnitIds: unitIdsBySkuAndLocation.get(`${reservation.inventorySkuId}:${reservation.locationId}`) || [],
      idempotencyKey: `EXCHANGE_REPLACEMENT:${request.id}:${reservation.inventorySkuId}:${reservation.locationId}`,
      actorId,
      actorRole,
      reason: `Exchange replacement stock handed to the carrier for request ${request.id}`,
    });
  }
  await Promise.all([...products].map((productId) => syncProductStock(productId, { client: tx, throwOnError: true })));
};

export const receiveExchangeItemsIntoHold = async ({
  tx,
  requestId,
  distributorId,
  items,
  actorId,
  actorRole,
  purpose,
  reason,
}) => {
  if (!distributorId) throw fail("The original distributor is required to record exchange-item custody.", "EXCHANGE_DISTRIBUTOR_MISSING");
  const grouped = await groupItemsBySku(tx, items, { includeCondition: true });
  const transferKind = purpose === "REPLACEMENT_RECOVERY"
    ? "EXCHANGE_REPLACEMENT_RECOVERY"
    : "EXCHANGE_RETURN_INBOUND";
  const existingTransfer = await tx.stockTransfer.findFirst({
    where: { exchangeRequestId: requestId, transferKind },
    include: { lines: true },
    orderBy: { createdAt: "desc" },
  });
  if (existingTransfer) return { transfer: existingTransfer, grouped, replayed: true };
  const transitLocation = await ensureInventoryLocation(tx, {
    kind: "IN_TRANSIT",
    referenceId: `EXCHANGE:${requestId}:${purpose}`,
    name: `Exchange ${purpose.toLowerCase()} transit ${requestId}`,
  });
  const holdLocation = await ensureInventoryLocation(tx, {
    kind: "RETURN_HOLD",
    distributorId,
    name: `Exchange return hold ${distributorId}`,
  });
  for (const line of grouped) {
    await applyInventoryMovement(tx, {
      inventorySkuId: line.inventorySkuId,
      destinationLocationId: transitLocation.id,
      quantity: line.quantity,
      movementType: "RETURN",
      inventoryUnitIds: line.inventoryUnitIds,
      referenceType: "EXCHANGE_CUSTODY_RECEIPT",
      referenceId: requestId,
      idempotencyKey: `EXCHANGE_CUSTODY:${requestId}:${purpose}:${line.inventorySkuId}:${line.condition}:RETURN`,
      actorId,
      actorRole,
      reason,
    });
    await applyInventoryMovement(tx, {
      inventorySkuId: line.inventorySkuId,
      sourceLocationId: transitLocation.id,
      destinationLocationId: holdLocation.id,
      quantity: line.quantity,
      movementType: "TRANSFER_RECEIPT",
      inventoryUnitIds: line.inventoryUnitIds,
      referenceType: "EXCHANGE_CUSTODY_RECEIPT",
      referenceId: requestId,
      idempotencyKey: `EXCHANGE_CUSTODY:${requestId}:${purpose}:${line.inventorySkuId}:${line.condition}:RECEIPT`,
      actorId,
      actorRole,
      reason,
    });
  }
  const now = new Date();
  const transferLines = new Map();
  for (const line of grouped) {
    const current = transferLines.get(line.inventorySkuId) || {
      inventorySkuId: line.inventorySkuId,
      quantity: 0,
    };
    current.quantity += line.quantity;
    transferLines.set(line.inventorySkuId, current);
  }
  const transfer = await tx.stockTransfer.create({
    data: {
      id: randomUUID(),
      exchangeRequestId: requestId,
      transferKind,
      distributorId,
      sourceLocationId: transitLocation.id,
      destinationLocationId: holdLocation.id,
      status: "RECEIVED",
      requestedByAccountId: actorId,
      reviewedByAccountId: actorId,
      reviewedAt: now,
      dispatchedAt: now,
      completedAt: now,
      adminNote: String(reason || "").slice(0, 2000),
      availabilityPassed: true,
      qualityPassed: true,
      colorPassed: true,
      sizePassed: true,
      packagingPassed: true,
      lines: {
        create: [...transferLines.values()].map((line) => ({
          inventorySkuId: line.inventorySkuId,
          requestedQuantity: line.quantity,
          approvedQuantity: line.quantity,
          dispatchedQuantity: line.quantity,
        })),
      },
    },
    include: { lines: true },
  });
  await Promise.all([...new Set(grouped.map((line) => line.productId))].map((productId) =>
    syncProductStock(productId, { client: tx, throwOnError: true })
  ));
  return { transfer, holdLocation, transitLocation, grouped, replayed: false };
};

export const restockExchangeItemsFromHold = async ({
  tx,
  request,
  items,
  actorId,
  actorRole,
  purpose,
}) => {
  const distributorId = request.distributorId || request.settlementDistributorId;
  if (!distributorId) throw fail("The exchange has no original distributor for return-item disposition.", "EXCHANGE_DISTRIBUTOR_MISSING");
  const grouped = await groupItemsBySku(tx, items, { includeCondition: true });
  const holdLocation = await ensureInventoryLocation(tx, {
    kind: "RETURN_HOLD",
    distributorId,
    name: `Exchange return hold ${distributorId}`,
  });
  const stockLocation = await ensureInventoryLocation(tx, {
    kind: "DISTRIBUTOR",
    distributorId,
    name: `Distributor ${distributorId} stock`,
  });
  const transitLocation = await ensureInventoryLocation(tx, {
    kind: "IN_TRANSIT",
    referenceId: `EXCHANGE:${request.id}:${purpose}`,
    name: `Exchange ${purpose.toLowerCase()} transfer ${request.id}`,
  });
  const affectedProducts = new Set();
  for (const line of grouped) {
    const condition = String(line.condition || "GOOD").toUpperCase();
    if (condition === "DAMAGED") {
      const damagedLocation = await ensureInventoryLocation(tx, {
        kind: "DAMAGED",
        distributorId,
        name: `Damaged exchange returns ${distributorId}`,
      });
      await applyInventoryMovement(tx, {
        inventorySkuId: line.inventorySkuId,
        sourceLocationId: holdLocation.id,
        destinationLocationId: damagedLocation.id,
        quantity: line.quantity,
        movementType: "DAMAGE",
        inventoryUnitIds: line.inventoryUnitIds,
        referenceType: "EXCHANGE_CUSTODY_DISPOSITION",
        referenceId: request.id,
        idempotencyKey: `EXCHANGE_CUSTODY:${request.id}:${purpose}:${line.inventorySkuId}:${line.condition}:DAMAGED`,
        actorId,
        actorRole,
        reason: `Inspected exchange item ${request.id} was confirmed damaged: ${String(line.conditionNotes || request.inspectionNotes || "Admin inspection").slice(0, 400)}`,
      });
      await tx.inventoryDiscrepancy.upsert({
        where: { idempotencyKey: `EXCHANGE_CUSTODY:${request.id}:${purpose}:${line.inventorySkuId}:${line.condition}:DISCREPANCY` },
        create: {
          distributorId,
          inventoryLocationId: damagedLocation.id,
          inventorySkuId: line.inventorySkuId,
          discrepancyType: "OTHER_DAMAGE",
          custodyStage: "EXCHANGE_RETURN_INSPECTION",
          quantity: line.quantity,
          status: "OPEN",
          reportedBy: actorId,
          reportedByRole: actorRole,
          details: String(line.conditionNotes || request.inspectionNotes || `Exchange ${request.id} return was inspected as damaged.`).slice(0, 2000),
          idempotencyKey: `EXCHANGE_CUSTODY:${request.id}:${purpose}:${line.inventorySkuId}:${line.condition}:DISCREPANCY`,
        },
        update: {},
      });
    } else {
      await applyInventoryMovement(tx, {
        inventorySkuId: line.inventorySkuId,
        sourceLocationId: holdLocation.id,
        destinationLocationId: transitLocation.id,
        quantity: line.quantity,
        movementType: "TRANSFER_DISPATCH",
        inventoryUnitIds: line.inventoryUnitIds,
        referenceType: "EXCHANGE_CUSTODY_DISPOSITION",
        referenceId: request.id,
        idempotencyKey: `EXCHANGE_CUSTODY:${request.id}:${purpose}:${line.inventorySkuId}:${line.condition}:DISPATCH`,
        actorId,
        actorRole,
        reason: `Release inspected exchange item ${request.id} to distributor stock.`,
      });
      await applyInventoryMovement(tx, {
        inventorySkuId: line.inventorySkuId,
        sourceLocationId: transitLocation.id,
        destinationLocationId: stockLocation.id,
        quantity: line.quantity,
        movementType: "TRANSFER_RECEIPT",
        inventoryUnitIds: line.inventoryUnitIds,
        referenceType: "EXCHANGE_CUSTODY_DISPOSITION",
        referenceId: request.id,
        idempotencyKey: `EXCHANGE_CUSTODY:${request.id}:${purpose}:${line.inventorySkuId}:${line.condition}:RESTOCK`,
        actorId,
        actorRole,
        reason: `Restock inspected exchange item ${request.id} after ${purpose.toLowerCase()}.`,
      });
    }
    affectedProducts.add(line.productId);
  }
  await Promise.all([...affectedProducts].map((productId) => syncProductStock(productId, { client: tx, throwOnError: true })));
};

export const dispatchHeldExchangeItemsToCustomer = async ({
  tx,
  request,
  deliveryMode,
  trackingReference,
  adminId,
}) => {
  const distributorId = request.distributorId || request.settlementDistributorId;
  if (!distributorId) throw fail("The original distributor is required to return exchange goods to the customer.", "EXCHANGE_DISTRIBUTOR_MISSING");
  const mode = String(deliveryMode || "").trim().toUpperCase();
  const tracking = String(trackingReference || "").trim();
  if (!["NCM", "SELF_DELIVERY"].includes(mode) || tracking.length < 3 || tracking.length > 191) {
    throw fail("Choose NCM or self-delivery and provide a valid tracking/evidence reference.", "EXCHANGE_RETURN_DELIVERY_DETAILS_INVALID");
  }
  const existing = await tx.stockTransfer.findFirst({
    where: { exchangeRequestId: request.id, transferKind: "CUSTOMER_EXCHANGE_RETURN" },
    include: { shipments: true },
    orderBy: { createdAt: "desc" },
  });
  if (existing) {
    if (existing.status !== "CANCELLED") {
      return { transfer: existing, shipment: existing.shipments?.[0] || null, replayed: true };
    }
  }
  const grouped = await groupItemsBySku(tx, request.items);
  const holdLocation = await ensureInventoryLocation(tx, {
    kind: "RETURN_HOLD",
    distributorId,
    name: `Exchange return hold ${distributorId}`,
  });
  const shipmentId = randomUUID();
  const transitLocation = await ensureInventoryLocation(tx, {
    kind: "IN_TRANSIT",
    referenceId: `EXCHANGE:${request.id}:CUSTOMER_RETURN:${shipmentId}`,
    name: `Exchange old-item delivery ${request.id}`,
  });
  const transferId = randomUUID();
  const now = new Date();
  const lines = grouped.map((line) => ({
    id: randomUUID(),
    inventorySkuId: line.inventorySkuId,
    requestedQuantity: line.quantity,
    approvedQuantity: line.quantity,
    dispatchedQuantity: line.quantity,
  }));
  const transfer = await tx.stockTransfer.create({
    data: {
      id: transferId,
      exchangeRequestId: request.id,
      transferKind: "CUSTOMER_EXCHANGE_RETURN",
      distributorId,
      sourceLocationId: holdLocation.id,
      destinationLocationId: transitLocation.id,
      status: "IN_TRANSIT",
      requestedByAccountId: adminId,
      reviewedByAccountId: adminId,
      reviewedAt: now,
      dispatchedAt: now,
      adminNote: `Inspected exchange item sent back to customer via ${mode}; ${tracking}`,
      availabilityPassed: true,
      qualityPassed: true,
      colorPassed: true,
      sizePassed: true,
      packagingPassed: true,
      lines: { create: lines },
    },
    include: { lines: true },
  });
  const shipment = await tx.stockTransferShipment.create({
    data: {
      id: shipmentId,
      stockTransferId: transfer.id,
      status: "DISPATCHED",
      bookingMode: mode === "NCM" ? "NCM" : "SELF_STORE",
      deliveryPartner: mode === "NCM" ? "NCM" : "Distributor self-delivery",
      trackingNumber: tracking,
      externalReference: tracking,
      productType: "Exchange return",
      productDescription: `Exchange ${request.id} old item return to customer`,
      dispatchedAt: now,
      lines: {
        create: transfer.lines.map((line) => ({
          stockTransferLineId: line.id,
          quantity: line.approvedQuantity,
          uncostedQuantity: line.approvedQuantity,
        })),
      },
    },
  });
  for (const line of grouped) {
    await applyInventoryMovement(tx, {
      inventorySkuId: line.inventorySkuId,
      sourceLocationId: holdLocation.id,
      destinationLocationId: transitLocation.id,
      quantity: line.quantity,
      movementType: "TRANSFER_DISPATCH",
      inventoryUnitIds: line.inventoryUnitIds,
      referenceType: "STOCK_TRANSFER",
      referenceId: transfer.id,
      idempotencyKey: `EXCHANGE_OLD_ITEM_RETURN:${request.id}:${line.inventorySkuId}:DISPATCH`,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: `Dispatch inspected exchange item ${request.id} to the customer via ${mode}.`,
    });
  }
  await tx.stockTransferShipmentEvent.create({
    data: {
      shipmentId: shipment.id,
      eventKey: `EXCHANGE_OLD_ITEM_RETURN:${request.id}:DISPATCHED`,
      source: "ADMIN",
      eventType: "CUSTOMER_RETURN_DISPATCHED",
      status: "DISPATCHED",
      payload: { exchangeRequestId: request.id, deliveryMode: mode, trackingReference: tracking },
      occurredAt: now,
    },
  });
  return { transfer, shipment, transitLocation, grouped, replayed: false };
};

export const confirmHeldExchangeItemsDelivered = async ({ tx, request, transfer, adminId, evidenceReference }) => {
  const shipment = transfer.shipments?.[0] || await tx.stockTransferShipment.findFirst({
    where: { stockTransferId: transfer.id },
    orderBy: { createdAt: "desc" },
  });
  if (!shipment || shipment.status !== "DISPATCHED") {
    throw fail("The old-item return must be dispatched before delivery can be confirmed.", "EXCHANGE_RETURN_NOT_DISPATCHED");
  }
  const transferLines = await tx.stockTransferLine.findMany({ where: { stockTransferId: transfer.id } });
  const transitLocation = await tx.inventoryLocation.findUnique({ where: { id: transfer.destinationLocationId } });
  if (!transitLocation || transitLocation.kind !== "IN_TRANSIT") {
    throw fail("The exchange return transit location is missing.", "EXCHANGE_RETURN_TRANSIT_MISSING");
  }
  for (const line of transferLines) {
    await applyInventoryMovement(tx, {
      inventorySkuId: line.inventorySkuId,
      sourceLocationId: transitLocation.id,
      quantity: line.dispatchedQuantity,
      movementType: "FULFILLMENT",
      inventoryUnitIds: line.inventoryUnitIds || [],
      referenceType: "STOCK_TRANSFER",
      referenceId: transfer.id,
      idempotencyKey: `EXCHANGE_OLD_ITEM_RETURN:${request.id}:${line.inventorySkuId}:DELIVERED`,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: `Admin confirmed customer receipt of exchange item ${request.id}; evidence ${evidenceReference}.`,
    });
  }
  const now = new Date();
  await tx.stockTransferShipment.update({
    where: { id: shipment.id },
    data: { status: "DELIVERED", deliveredAt: now },
  });
  await tx.stockTransfer.update({
    where: { id: transfer.id },
    data: { status: "RECEIVED", completedAt: now },
  });
  await tx.stockTransferShipmentEvent.create({
    data: {
      shipmentId: shipment.id,
      eventKey: `EXCHANGE_OLD_ITEM_RETURN:${request.id}:DELIVERED`,
      source: "ADMIN",
      eventType: "CUSTOMER_RETURN_DELIVERED",
      status: "DELIVERED",
      payload: { exchangeRequestId: request.id, evidenceReference },
      occurredAt: now,
    },
  });
  return { shipment, deliveredAt: now };
};
