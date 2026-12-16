import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../config/db.js";
import { applyInventoryMovement, ensureInventoryLocation, ensureInventorySku } from "./inventoryLedgerService.js";
import { syncProductStock } from "./stockSyncService.js";

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });

const parseItems = (items) => {
  if (Array.isArray(items)) return items;
  if (typeof items !== "string") return [];
  try {
    const parsed = JSON.parse(items);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const groupReturnItems = async (tx, items) => {
  const grouped = new Map();
  for (const item of parseItems(items)) {
    const productId = String(item.productId || "").trim();
    const quantity = Number(item.quantity);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("Customer return items must have a product and positive whole-number quantities.", "CUSTOMER_RETURN_INVENTORY_ITEMS_INVALID");
    }
    const sku = await ensureInventorySku(tx, {
      productId,
      size: item.size || "Standard",
      color: item.color || "Standard",
    });
    const current = grouped.get(sku.id) || { inventorySkuId: sku.id, productId, quantity: 0 };
    current.quantity += quantity;
    grouped.set(sku.id, current);
  }
  if (!grouped.size) throw fail("Customer return has no inventory lines to transfer.", "CUSTOMER_RETURN_INVENTORY_ITEMS_EMPTY");
  return [...grouped.values()];
};

const eventKey = (returnId, eventType, timestamp) => createHash("sha256")
  .update(`${returnId}:${eventType}:${timestamp || ""}`)
  .digest("hex");

export const createCustomerReturnStockTransfer = async (
  tx,
  { returnRecord, ncmOrderId, returnComment, adminId },
) => {
  const existing = await tx.stockTransfer.findUnique({
    where: { customerReturnId: returnRecord.id },
    include: { lines: true, shipments: { include: { lines: true } } },
  });
  if (existing) {
    const existingShipment = existing.shipments.find(
      (shipment) => shipment.externalReference === String(ncmOrderId),
    );
    if (!existingShipment) {
      throw fail("This customer return is already linked to a different stock transfer shipment.", "CUSTOMER_RETURN_TRANSFER_CONFLICT");
    }
    return { transfer: existing, shipment: existingShipment, replayed: true };
  }

  const lines = await groupReturnItems(tx, returnRecord.items);
  const distributorLocation = await ensureInventoryLocation(tx, {
    kind: "DISTRIBUTOR",
    distributorId: returnRecord.distributorId,
    name: `Distributor return stock ${returnRecord.distributorId}`,
  });
  const transferId = randomUUID();
  const shipmentId = randomUUID();
  const transitLocation = await ensureInventoryLocation(tx, {
    kind: "IN_TRANSIT",
    referenceId: shipmentId,
    name: `Customer return shipment ${returnRecord.id}`,
  });
  const now = new Date();
  const transferLines = lines.map((line) => ({
    id: randomUUID(),
    inventorySkuId: line.inventorySkuId,
    requestedQuantity: line.quantity,
    approvedQuantity: line.quantity,
  }));
  const bookingRequestHash = createHash("sha256")
    .update(JSON.stringify({ returnId: returnRecord.id, ncmOrderId, returnComment }))
    .digest("hex");

  const transfer = await tx.stockTransfer.create({
    data: {
      id: transferId,
      customerReturnId: returnRecord.id,
      transferKind: "CUSTOMER_RETURN",
      distributorId: returnRecord.distributorId,
      sourceLocationId: transitLocation.id,
      destinationLocationId: distributorLocation.id,
      status: "APPROVED",
      requestedByAccountId: adminId || null,
      reviewedByAccountId: adminId || null,
      reviewedAt: now,
      adminNote: `NCM portal refund drop-off waybill ${ncmOrderId}; return stock enters inventory only through receipt inspection.`,
      availabilityPassed: true,
      qualityPassed: true,
      colorPassed: true,
      sizePassed: true,
      packagingPassed: true,
      lines: { create: transferLines },
    },
    include: { lines: true },
  });
  const shipment = await tx.stockTransferShipment.create({
    data: {
      id: shipmentId,
      stockTransferId: transfer.id,
      status: "BOOKED",
      bookingMode: "NCM",
      bookingIdempotencyKey: `customer-return:${returnRecord.id}:ncm-order:${ncmOrderId}`,
      bookingRequestHash,
      deliveryPartner: "NCM",
      trackingNumber: String(ncmOrderId),
      externalReference: String(ncmOrderId),
      ncmOrderId: String(ncmOrderId),
      ncmStatus: "Drop off Order Created",
      ncmStatusHistory: [{ status: "Drop off Order Created", timestamp: now.toISOString() }],
      productType: "Customer Return",
      productDescription: `Customer return RMA ${returnRecord.id.slice(0, 8)}`,
      deliveryInstruction: String(returnComment || "").slice(0, 500) || null,
      bookedAt: now,
      lines: {
        create: transfer.lines.map((line) => ({
          stockTransferLineId: line.id,
          quantity: line.approvedQuantity,
          uncostedQuantity: line.approvedQuantity,
        })),
      },
    },
    include: { lines: true },
  });
  await tx.stockTransferShipmentEvent.create({
    data: {
      shipmentId: shipment.id,
      eventKey: `customer-return:${returnRecord.id}:ncm-booked`,
      source: "NCM_PORTAL",
      eventType: "RETURN_WAYBILL_REGISTERED",
      status: "BOOKED",
      payload: { ncmOrderId: Number(ncmOrderId), source: "NCM_PORTAL_REFUND", codCharge: 0 },
      occurredAt: now,
    },
  });
  return { transfer, shipment, replayed: false };
};

export const markCustomerReturnStockTransferDispatched = async (
  tx,
  { returnRecord, status, timestamp },
) => {
  const transfer = await tx.stockTransfer.findUnique({
    where: { customerReturnId: returnRecord.id },
    include: { lines: true, shipments: { include: { lines: true } } },
  });
  if (!transfer) return null;
  const shipment = transfer.shipments.find(
    (candidate) => candidate.externalReference === String(returnRecord.ncmReturnOrderId),
  );
  if (!shipment) throw fail("NCM vendor return has no linked stock-transfer shipment.", "CUSTOMER_RETURN_SHIPMENT_MISSING");
  if (["DELIVERED", "DISCREPANCY", "LOST", "CANCELLED"].includes(shipment.status)) return shipment;

  const transitLocation = await tx.inventoryLocation.findUnique({
    where: { id: transfer.sourceLocationId },
  });
  if (!transitLocation || transitLocation.kind !== "IN_TRANSIT") {
    throw fail("Customer return transit inventory location is missing.", "CUSTOMER_RETURN_TRANSIT_LOCATION_MISSING");
  }
  for (const line of shipment.lines) {
    const transferLine = transfer.lines.find((candidate) => candidate.id === line.stockTransferLineId);
    if (!transferLine) throw fail("Customer return shipment line is not linked to its stock transfer.", "CUSTOMER_RETURN_SHIPMENT_LINE_INVALID");
    await applyInventoryMovement(tx, {
      inventorySkuId: transferLine.inventorySkuId,
      destinationLocationId: transitLocation.id,
      quantity: line.quantity,
      movementType: "RETURN",
      referenceType: "CUSTOMER_RETURN_NCM_SHIPMENT",
      referenceId: returnRecord.id,
      idempotencyKey: `customer-return:${returnRecord.id}:transit:${transferLine.inventorySkuId}`,
      actorId: "NCM_WEBHOOK",
      actorRole: "SYSTEM",
      reason: `Customer return ${returnRecord.id} entered NCM return transit.`,
    });
    await tx.stockTransferLine.update({
      where: { id: transferLine.id },
      data: { dispatchedQuantity: line.quantity },
    });
  }
  const happenedAt = timestamp && !Number.isNaN(new Date(timestamp).getTime())
    ? new Date(timestamp)
    : new Date();
  const nextShipmentStatus = shipment.status === "BOOKED" ? "DISPATCHED" : shipment.status;
  const updatedShipment = await tx.stockTransferShipment.update({
    where: { id: shipment.id },
    data: {
      status: nextShipmentStatus,
      dispatchedAt: shipment.dispatchedAt || happenedAt,
      ncmStatus: String(status || "Pickup Complete").slice(0, 191),
      ncmLastSyncedAt: happenedAt,
      ncmLastEventAt: happenedAt,
    },
  });
  await tx.stockTransfer.update({
    where: { id: transfer.id },
    data: {
      status: "IN_TRANSIT",
      dispatchedAt: transfer.dispatchedAt || happenedAt,
    },
  });
  await tx.stockTransferShipmentEvent.upsert({
    where: { eventKey: `customer-return:${eventKey(returnRecord.id, status, timestamp)}` },
    create: {
      shipmentId: shipment.id,
      eventKey: `customer-return:${eventKey(returnRecord.id, status, timestamp)}`,
      source: "NCM_WEBHOOK",
      eventType: "RETURN_PICKUP_COMPLETE",
      status: String(status || "Pickup Complete").slice(0, 191),
      payload: { returnId: returnRecord.id, ncmOrderId: returnRecord.ncmReturnOrderId },
      occurredAt: happenedAt,
    },
    update: {},
  });
  return updatedShipment;
};

export const recordCustomerReturnStockTransferReceipt = async (
  tx,
  { returnRecord, inspection, inspectionItems, notes, actorId, actorRole = "ADMIN" },
) => {
  const transfer = await tx.stockTransfer.findUnique({
    where: { customerReturnId: returnRecord.id },
    include: {
      distributor: { select: { name: true } },
      lines: { include: { inventorySku: { select: { productId: true } } } },
      shipments: { include: { lines: true, receipts: { include: { lines: true } } } },
    },
  });
  const shipment = transfer?.shipments.find(
    (candidate) => candidate.externalReference === String(returnRecord.ncmReturnOrderId),
  );
  if (!transfer || !shipment || shipment.status !== "DISPATCHED") {
    throw fail("The NCM customer return must be in transit and physically received before distributor inspection.", "CUSTOMER_RETURN_SHIPMENT_NOT_RECEIVABLE");
  }
  const inspectedBySku = new Map();
  if (Array.isArray(inspectionItems)) {
    for (const item of inspectionItems) {
      const sku = await ensureInventorySku(tx, {
        productId: item.productId,
        size: item.size || "Standard",
        color: item.color || "Standard",
      });
      const condition = String(item.condition || "").toUpperCase();
      const quantities = inspectedBySku.get(sku.id) || {
        GOOD: 0,
        DAMAGED: 0,
        unitIds: { GOOD: [], DAMAGED: [] },
      };
      quantities[condition] += Number(item.quantity);
      quantities.unitIds[condition].push(...(item.inventoryUnitIds || []));
      inspectedBySku.set(sku.id, quantities);
    }
  }
  const receiptLines = shipment.lines.map((line) => {
    const transferLine = transfer.lines.find((candidate) => candidate.id === line.stockTransferLineId);
    const split = inspectedBySku.get(transferLine?.inventorySkuId);
    if (inspectionItems && (!split || split.GOOD + split.DAMAGED !== line.quantity)) {
      throw fail("Inspected quantities must match the NCM return shipment for each product variant.", "CUSTOMER_RETURN_INSPECTION_QUANTITY_MISMATCH");
    }
    return {
      shipmentLineId: line.id,
      goodQuantity: inspectionItems ? split.GOOD : inspection === "RESTOCKABLE" ? line.quantity : 0,
      damagedQuantity: inspectionItems ? split.DAMAGED : inspection === "DAMAGED" ? line.quantity : 0,
      missingQuantity: inspection === "MISSING" ? line.quantity : 0,
      damageType: inspectionItems ? (split.DAMAGED ? "OTHER_DAMAGE" : null) : inspection === "DAMAGED" ? "OTHER_DAMAGE" : null,
      note: notes || null,
    };
  });
  if (inspectionItems && inspectedBySku.size !== transfer.lines.length) {
    throw fail("Inspected items do not match the NCM return shipment.", "CUSTOMER_RETURN_INSPECTION_ITEMS_MISMATCH");
  }
  const hasDamaged = receiptLines.some((line) => line.damagedQuantity > 0);
  const hasMissing = receiptLines.some((line) => line.missingQuantity > 0);
  const requestHash = createHash("sha256").update(JSON.stringify({ inspection, notes, receiptLines })).digest("hex");
  const receipt = await tx.stockTransferReceipt.create({
    data: {
      shipmentId: shipment.id,
      idempotencyKey: `${shipment.id}:customer-return:${returnRecord.id}:inspection`,
      requestHash,
      status: hasDamaged || hasMissing ? "DISPUTED" : "CONFIRMED",
      receivedBy: actorId,
      notes: notes || `Customer return ${inspection.toLowerCase()} inspection.`,
      lines: { create: receiptLines },
    },
    include: { lines: true },
  });
  const transitLocation = await tx.inventoryLocation.findUnique({
    where: { id: transfer.sourceLocationId },
  });
  if (!transitLocation) throw fail("Customer return transit location is missing.", "CUSTOMER_RETURN_TRANSIT_LOCATION_MISSING");
  const destinationLocation = await tx.inventoryLocation.findUnique({
    where: { id: transfer.destinationLocationId },
  });
  if (!destinationLocation || destinationLocation.kind !== "DISTRIBUTOR" || destinationLocation.distributorId !== transfer.distributorId) {
    throw fail("Customer return distributor inventory location is invalid.", "CUSTOMER_RETURN_DESTINATION_INVALID");
  }
  const damagedLocation = hasDamaged
    ? await ensureInventoryLocation(tx, {
        kind: "DAMAGED",
        distributorId: transfer.distributorId,
        name: `Damaged stock ${transfer.distributor.name}`,
      })
    : null;
  const lostLocation = hasMissing
    ? await ensureInventoryLocation(tx, {
        kind: "LOST",
        distributorId: transfer.distributorId,
        name: `Lost stock ${transfer.distributor.name}`,
      })
    : null;
  for (const [inventorySkuId, split] of inspectedBySku) {
    const inventoryUnitIds = [...split.unitIds.GOOD, ...split.unitIds.DAMAGED];
    if (!inventoryUnitIds.length) continue;
    const transitMovement = await tx.inventoryLedgerEntry.findUnique({
      where: { idempotencyKey: `customer-return:${returnRecord.id}:transit:${inventorySkuId}` },
      select: { id: true, serializedUnitIds: true },
    });
    if (!transitMovement) {
      throw fail("The original NCM return transit movement is missing for scanned serialized units.", "CUSTOMER_RETURN_TRANSIT_MOVEMENT_MISSING");
    }
    const units = await tx.inventoryUnit.findMany({
      where: { id: { in: inventoryUnitIds }, inventorySkuId },
      select: { id: true, currentLocationId: true, status: true },
    });
    if (units.length !== inventoryUnitIds.length || units.some((unit) =>
      (unit.currentLocationId !== null && unit.currentLocationId !== transitLocation.id) ||
      (unit.currentLocationId === null && !["SOLD", "WITH_CUSTOMER"].includes(unit.status))
    )) {
      throw fail("One or more scanned product units are not available for this NCM return.", "CUSTOMER_RETURN_UNIT_UNAVAILABLE");
    }
    const toAttach = units.filter((unit) => unit.currentLocationId === null);
    if (toAttach.length) {
      const attached = await tx.inventoryUnit.updateMany({
        where: {
          id: { in: toAttach.map((unit) => unit.id) },
          currentLocationId: null,
          status: { in: ["SOLD", "WITH_CUSTOMER"] },
        },
        data: { currentLocationId: transitLocation.id, status: "IN_TRANSIT" },
      });
      if (attached.count !== toAttach.length) {
        throw fail("One or more scanned customer-return units changed during receipt; refresh and retry.", "CUSTOMER_RETURN_UNIT_CONFLICT");
      }
      await tx.inventoryUnitMovement.createMany({
        data: toAttach.map((unit) => ({
          inventoryUnitId: unit.id,
          inventoryLedgerEntryId: transitMovement.id,
          destinationLocationId: transitLocation.id,
          statusAfter: "IN_TRANSIT",
        })),
      });
    }
    const recordedUnitIds = Array.isArray(transitMovement.serializedUnitIds)
      ? transitMovement.serializedUnitIds
      : [];
    const serializedUnitIds = [...new Set([...recordedUnitIds, ...inventoryUnitIds])].sort();
    await tx.inventoryLedgerEntry.update({
      where: { id: transitMovement.id },
      data: { serializedUnitIds },
    });
  }
  for (const receiptLine of receipt.lines) {
    const shipmentLine = shipment.lines.find((line) => line.id === receiptLine.shipmentLineId);
    const transferLine = transfer.lines.find((line) => line.id === shipmentLine?.stockTransferLineId);
    if (!transferLine) throw fail("Customer return receipt line has no inventory SKU.", "CUSTOMER_RETURN_RECEIPT_LINE_INVALID");
    const movementBase = {
      inventorySkuId: transferLine.inventorySkuId,
      sourceLocationId: transitLocation.id,
      referenceType: "STOCK_TRANSFER_RECEIPT",
      referenceId: receipt.id,
      actorId,
      actorRole,
    };
    if (receiptLine.goodQuantity > 0) {
      await applyInventoryMovement(tx, {
        ...movementBase,
        destinationLocationId: destinationLocation.id,
        quantity: receiptLine.goodQuantity,
        movementType: "TRANSFER_RECEIPT",
        inventoryUnitIds: inspectedBySku.get(transferLine.inventorySkuId)?.unitIds.GOOD || [],
        idempotencyKey: `${receipt.id}:${shipmentLine.id}:good`,
        reason: `Customer return ${returnRecord.id} accepted into distributor inventory.`,
      });
    }
    if (receiptLine.damagedQuantity > 0) {
      await applyInventoryMovement(tx, {
        ...movementBase,
        destinationLocationId: damagedLocation.id,
        quantity: receiptLine.damagedQuantity,
        movementType: "DAMAGE",
        inventoryUnitIds: inspectedBySku.get(transferLine.inventorySkuId)?.unitIds.DAMAGED || [],
        idempotencyKey: `${receipt.id}:${shipmentLine.id}:damaged`,
        reason: `Customer return ${returnRecord.id} inspected as damaged.`,
      });
      await tx.inventoryDiscrepancy.create({
        data: {
          stockTransferId: transfer.id,
          shipmentId: shipment.id,
          receiptId: receipt.id,
          distributorId: transfer.distributorId,
          inventoryLocationId: damagedLocation.id,
          inventorySkuId: transferLine.inventorySkuId,
          discrepancyType: "OTHER_DAMAGE",
          custodyStage: "CUSTOMER_RETURN_INSPECTION",
          quantity: receiptLine.damagedQuantity,
          status: "OPEN",
          reportedBy: actorId,
          reportedByRole: actorRole,
          details: notes || `Customer return ${returnRecord.id} was inspected as damaged.`,
          idempotencyKey: `customer-return:${returnRecord.id}:damaged:${transferLine.inventorySkuId}`,
        },
      });
    }
    if (receiptLine.missingQuantity > 0) {
      await applyInventoryMovement(tx, {
        ...movementBase,
        destinationLocationId: lostLocation.id,
        quantity: receiptLine.missingQuantity,
        movementType: "LOSS",
        idempotencyKey: `${receipt.id}:${shipmentLine.id}:missing`,
        reason: `Customer return ${returnRecord.id} was reported missing at distributor receipt.`,
      });
      await tx.inventoryDiscrepancy.create({
        data: {
          stockTransferId: transfer.id,
          shipmentId: shipment.id,
          receiptId: receipt.id,
          distributorId: transfer.distributorId,
          inventoryLocationId: lostLocation.id,
          inventorySkuId: transferLine.inventorySkuId,
          discrepancyType: "MISSING",
          custodyStage: "CUSTOMER_RETURN_RECEIPT",
          quantity: receiptLine.missingQuantity,
          status: "OPEN",
          reportedBy: actorId,
          reportedByRole: actorRole,
          details: notes || `Customer return ${returnRecord.id} was reported missing at distributor receipt.`,
          idempotencyKey: `customer-return:${returnRecord.id}:missing:${transferLine.inventorySkuId}`,
        },
      });
    }
  }
  const hasDiscrepancy = hasDamaged || hasMissing;
  await tx.stockTransferShipment.update({
    where: { id: shipment.id },
    data: {
      status: hasDiscrepancy ? "DISCREPANCY" : "DELIVERED",
      deliveredAt: new Date(),
    },
  });
  await tx.stockTransfer.update({
    where: { id: transfer.id },
    data: {
      status: hasDiscrepancy ? "DISCREPANCY" : "RECEIVED",
      completedAt: new Date(),
    },
  });
  const productIds = [...new Set(
    transfer.lines.map((line) => line.inventorySku.productId),
  )];
  if (receiptLines.some((line) => line.goodQuantity > 0)) {
    await Promise.all(productIds.map((productId) =>
      syncProductStock(productId, { client: tx, throwOnError: true })
    ));
  }
  return { transfer, shipment, receipt };
};

export const findCustomerReturnStockTransfer = (returnId, client = prisma) =>
  client.stockTransfer.findUnique({
    where: { customerReturnId: returnId },
    include: { lines: true, shipments: { include: { lines: true, receipts: { include: { lines: true } } } } },
  });
