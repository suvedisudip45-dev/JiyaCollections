import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "../services/auditService.js";
import { applyInventoryMovement, ensureInventoryLocation, normalizeSkuOption } from "../services/inventoryLedgerService.js";
import { buildManufacturerStockMovements } from "../services/manufacturerInventoryAudit.js";
import { syncProductStock } from "../services/stockSyncService.js";
import { ensureAccountingParty } from "../services/accountingPartyService.js";
import {
  postJournalEntry,
  postDirectExpenseAccounting,
  postManufacturerLogisticsAccounting,
} from "../services/accountingPostingEngine.js";
import { createAccountingDocument } from "../services/accountingSubledgerService.js";
import {
  ADMIN_HUB_STOCK_SOURCE_ID,
  assertDistributorStockSourceAccess,
  getDistributorStockSourceAccess,
} from "../services/distributorStockSourceAccessService.js";
import {
  createAdminPortalNotifications,
  createPortalNotificationForProfile,
} from "../services/portalNotificationService.js";
import {
  normalizeDistributorInboundChecklist,
  normalizeDistributorStockDecrease,
} from "../services/distributorStockService.js";
import {
  buildReceiptRequestHash,
  buildShipmentRequestHash,
  deriveTransferStatus,
  normalizeApprovalLines,
  normalizeShipmentReceiptLines,
  normalizeTransferPreparationChecklist,
  normalizeTransferRequestLines,
  buildNcmStockTransferPayload,
  extractNcmOrderId,
  latestNcmStockTransferStatus,
  normalizeNcmStockTransferEvent,
  normalizeNcmOrderId,
  normalizeNcmStockTransferStatusHistory,
  normalizeNcmStockTransferPackageDetails,
  isNcmBranchEligible,
  shouldAdvanceNcmStockTransferStatus,
  isStaleNcmStockTransferEvent,
  isTransferPreparationComplete,
  isStockTransferEditable,
  isSameProfileOwner,
  isPositiveLocalFreightCharge,
  normalizeLocalFreightContactPhone,
  planCostLayerAllocations,
  planReceivedCostLayerAllocations,
  planTransferReceiptCostAllocations,
  shouldAccrueAdminNcmTransferFreight,
  normalizeDispatchRequestLines,
  assertDispatchAvailability,
  planCanonicalTransferDispatch,
  validateWebhookDispatchAuthorization,
  assessLegacyDispatchProjectionConsistency,
  remainingApprovedQuantity,
  validateTransferRequestAvailability,
  evaluateTransferReceiptEligibility,
  evaluateStockTransferReceiptReplay,
  buildStockTransferReceiptCorrectionPlan,
  normalizeReceiptWholeNumber,
} from "../services/stockTransferService.js";
import {
  createOrderOnce,
  getNcmErrorMessage,
  getNcmResponseRejection,
  getOrder,
  getOrderStatus,
  getShippingRate,
  requestOrderReturnOnce,
} from "../services/ncmClient.js";

const fail = (message, code = "INVALID_STOCK_TRANSFER", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });
const clean = (value) => String(value || "").trim();
const MAX_PAGE_SIZE = 100;

const validateDistributorStockLimit = async (tx, {
  distributorId,
  destinationLocationId,
  additionalQuantity,
  transferId = null,
}) => {
  const distributor = await tx.distributor.findUnique({
    where: { id: distributorId },
    select: { maximumStockLimit: true, storeCode: true },
  });
  if (!distributor || !distributor.maximumStockLimit) return;
  const balances = await tx.inventoryBalance.findMany({
    where: { locationId: destinationLocationId },
    select: { quantityOnHand: true, reservedQuantity: true },
  });
  const currentQuantity = balances.reduce(
    (total, balance) => total + Number(balance.quantityOnHand || 0) + Number(balance.reservedQuantity || 0),
    0,
  );
  const nextQuantity = currentQuantity + Number(additionalQuantity || 0);
  if (!Number.isSafeInteger(nextQuantity) || nextQuantity > distributor.maximumStockLimit) {
    throw fail(
      `This transfer would exceed store stock limit ${distributor.maximumStockLimit} units${distributor.storeCode ? ` for ${distributor.storeCode}` : ""}.`,
      "DISTRIBUTOR_STOCK_LIMIT_EXCEEDED",
      409,
    );
  }
};

const transferInclude = {
  manufacturer: { select: { id: true, name: true, phone: true, city: true, pickupAddress: true, pickupContactName: true, pickupContactPhone: true, ncmPickupBranch: true, pickupBranchStatus: true } },
  distributor: { select: { id: true, name: true, phone: true, address: true, city: true, ncmPickupBranch: true, pickupBranchStatus: true } },
  lines: {
    include: {
      inventorySku: { include: { product: { select: { id: true, name: true } } } },
      shipmentLines: {
        include: {
          shipment: { select: {
            id: true, status: true, bookingMode: true, deliveryPartner: true,
            deliveryContactPhone: true,
            trackingNumber: true, externalReference: true, ncmOrderId: true,
            freightCharge: true, freightPaidAmount: true, freightSettlementStatus: true, packageWeight: true,
            packageType: true, productType: true, productDescription: true,
            packageDimensions: true, isFragile: true, deliveryInstruction: true,
            originBranch: true,
            packagingNotes: true, ncmStatus: true, ncmStatusHistory: true,
            ncmPaymentStatus: true, ncmLastSyncedAt: true, ncmLastEventAt: true,
            ncmReturnStatus: true, ncmReturnReason: true, ncmReturnRequestedAt: true,
            createdAt: true, dispatchedAt: true, deliveredAt: true,
          } },
          receiptLines: { include: { receipt: { select: { id: true, receivedAt: true, receivedBy: true, notes: true, status: true } } } },
          costLayerAllocations: { include: { costLayer: { select: { id: true, unitCogs: true, unitDeliveryCost: true } } } },
        },
      },
    },
  },
  shipments: {
    include: {
      lines: {
        include: {
          stockTransferLine: { include: { inventorySku: { include: { product: { select: { id: true, name: true } } } } } },
          receiptLines: { include: { receipt: { select: { id: true, receivedAt: true, receivedBy: true, notes: true, status: true } } } },
          costLayerAllocations: { include: { costLayer: { select: { id: true, unitCogs: true, unitDeliveryCost: true } } } },
        },
      },
      receipts: { orderBy: { receivedAt: "desc" }, include: { lines: true } },
      discrepancies: { orderBy: { createdAt: "desc" } },
      events: { orderBy: [{ occurredAt: "desc" }, { receivedAt: "desc" }] },
    },
  },
  discrepancies: { orderBy: { createdAt: "desc" } },
};

const respondError = (res, error, action) => {
  console.error(`${action} error:`, error);
  if (error?.code === "P2022" || error?.code === "P2021") {
    const column = error?.meta?.column || error?.meta?.column_name || null;
    const table = error?.meta?.table || null;
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: "The database schema does not match the deployed backend. Apply the pending Prisma migrations and regenerate the Prisma client.",
      ...(column ? { missingColumn: String(column) } : {}),
      ...(table ? { missingTable: String(table) } : {}),
    });
  }
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : "The stock transfer operation could not be completed.",
    ...(error.code ? { code: String(error.code) } : {}),
  });
};

const actorFor = (req) => ({
  id: req.auth?.accountId || req.auth?.profileId,
  role: String(req.auth?.role || "").toUpperCase(),
});

const isOwnStoreTransfer = async (tx, transfer) => {
  const [manufacturer, distributor] = await Promise.all([
    tx.manufacturer.findUnique({ where: { id: transfer.manufacturerId }, select: { accountId: true } }),
    tx.distributor.findUnique({ where: { id: transfer.distributorId }, select: { accountId: true } }),
  ]);
  return isSameProfileOwner(manufacturer?.accountId, distributor?.accountId);
};

const assertPreparationComplete = (transfer) => {
  if (!isTransferPreparationComplete(transfer)) {
    throw fail("Complete and save every manufacturer product preparation check before dispatch.", "TRANSFER_PREPARATION_REQUIRED", 409);
  }
};

const requestKeyFor = (req) => clean(req.get?.("Idempotency-Key") || req.body?.idempotencyKey);

const assertStockTransferRequestSchema = async (tx) => {
  await tx.stockTransfer.findMany({
    take: 1,
    select: {
      id: true,
      manufacturerId: true,
      transferKind: true,
      sourceDistributorId: true,
      customerReturnId: true,
      exchangeRequestId: true,
      sourceLocationId: true,
      destinationLocationId: true,
      status: true,
    },
  });
  await tx.stockTransferLine.findMany({
    take: 1,
    select: {
      id: true,
      stockTransferId: true,
      inventorySkuId: true,
      requestedQuantity: true,
      approvedQuantity: true,
      dispatchedQuantity: true,
      reservedShipmentQuantity: true,
    },
  });
};

const resolveStockRequestLines = async (tx, lines) => {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 100) {
    throw fail("A stock request must contain between 1 and 100 SKU lines.");
  }
  const variantLines = lines.map((line) => {
    if (line?.inventorySkuId) return null;
    const productId = clean(line?.productId);
    if (!clean(line?.size) || !clean(line?.color)) {
      throw fail("Each variant stock request must include a size and color.");
    }
    const size = normalizeSkuOption(line?.size);
    const color = normalizeSkuOption(line?.color);
    const quantity = Number(line?.quantity);
    if (!productId || productId.length > 191 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) {
      throw fail("Each variant stock request must include a valid product, size, color, and positive whole-number quantity.");
    }
    return { productId, size, color };
  });
  const variantKeys = new Set(variantLines.filter(Boolean).map(({ productId, size, color }) =>
    JSON.stringify([productId, size.key, color.key])
  ));
  let variantSkuByKey = new Map();
  if (variantKeys.size) {
    const variantInputs = variantLines.filter(Boolean);
    const skus = await tx.inventorySku.findMany({
      where: {
        isActive: true,
        OR: variantInputs.map(({ productId, size, color }) => ({
          productId,
          sizeKey: size.key,
          colorKey: color.key,
        })),
      },
      select: { id: true, productId: true, sizeKey: true, colorKey: true },
    });
    variantSkuByKey = new Map(skus.map((sku) => [
      JSON.stringify([sku.productId, sku.sizeKey, sku.colorKey]),
      sku.id,
    ]));
  }
  const resolvedLines = lines.map((line, index) => {
    if (line?.inventorySkuId) return line;
    const variant = variantLines[index];
    const inventorySkuId = variantSkuByKey.get(JSON.stringify([variant.productId, variant.size.key, variant.color.key]));
    if (!inventorySkuId) {
      throw fail(`No active inventory SKU exists for product ${variant.productId} (${variant.size.label}/${variant.color.label}).`, "SKU_NOT_FOUND", 404);
    }
    return { inventorySkuId, quantity: line.quantity };
  });
  return normalizeTransferRequestLines(resolvedLines);
};

const ensureActiveDistributor = async (tx, distributorId) => {
  const distributor = await tx.distributor.findFirst({
    where: { id: distributorId, status: "ACTIVE", isActive: true },
    select: { id: true, name: true, phone: true, address: true, city: true },
  });
  if (!distributor) throw fail("An active distributor profile is required.", "DISTRIBUTOR_NOT_ACTIVE", 403);
  return distributor;
};

const loadTransfer = (tx, id) => tx.stockTransfer.findUnique({
  where: { id },
  include: {
    manufacturer: { select: { id: true, name: true, phone: true, city: true, pickupAddress: true, pickupContactName: true, pickupContactPhone: true, ncmPickupBranch: true, pickupBranchStatus: true } },
    distributor: {
      select: {
        id: true,
        name: true,
        phone: true,
        address: true,
        city: true,
        ncmPickupBranch: true,
        pickupBranchStatus: true,
      },
    },
    lines: { include: { inventorySku: { include: { product: { select: { id: true, name: true } } } } } },
    shipments: { select: { id: true } },
  },
});

const normalizeFreightCharge = (value) => {
  if (value === undefined || value === null || value === "") return null;
  let amount;
  try {
    amount = new Prisma.Decimal(String(value));
  } catch {
    throw fail("Freight charge must be a valid non-negative amount.");
  }
  if (!amount.isFinite() || amount.lessThan(0) || amount.greaterThan("999999999999999999.99")) {
    throw fail("Freight charge must be a non-negative amount within the supported limit.");
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const shipmentHashPayload = ({
  bookingMode,
  deliveryPartner,
  deliveryContactPhone,
  trackingNumber,
  externalReference,
  freightCharge,
  packageDetails,
  originBranch = null,
  destinationBranch = null,
  lines,
}) => ({
  bookingMode,
  deliveryPartner: deliveryPartner || null,
  ...(deliveryContactPhone ? { deliveryContactPhone } : {}),
  trackingNumber: trackingNumber || null,
  externalReference: externalReference || null,
  freightCharge: freightCharge === null ? null : String(freightCharge),
  weight: packageDetails?.packageWeight ?? null,
  packageDetails: packageDetails ?? null,
  originBranch,
  destinationBranch,
  lines: [...lines]
    .map(({ stockTransferLineId, quantity }) => ({ stockTransferLineId, quantity }))
    .sort((left, right) => left.stockTransferLineId.localeCompare(right.stockTransferLineId)),
});

const groupedShipmentLines = (transfer, shipmentLines) => {
  const transferLines = new Map(transfer.lines.map((line) => [line.id, line]));
  const grouped = new Map();
  for (const shipmentLine of shipmentLines) {
    const line = transferLines.get(shipmentLine.stockTransferLineId);
    if (!line) throw fail("A shipment line no longer belongs to this stock transfer.", "TRANSFER_LINE_NOT_FOUND", 409);
    const productId = line.inventorySku.productId;
    const group = grouped.get(productId) || [];
    group.push({ line, quantity: shipmentLine.quantity });
    grouped.set(productId, group);
  }
  return grouped;
};

const updateLegacyFactoryStock = async (tx, transfer, shipmentLines, { reserve = false, release = false, actorId = null } = {}) => {
  if (transfer.transferKind === "ADMIN_TO_DISTRIBUTOR") return;
  const grouped = groupedShipmentLines(transfer, shipmentLines);
  for (const [productId, stockLines] of grouped) {
    const inventory = await tx.manufacturerInventory.findUnique({
      where: { manufacturerId_productId: { manufacturerId: transfer.manufacturerId, productId } },
    });
    if (!inventory) throw fail("Legacy factory stock is missing; reconcile before transferring inventory.", "LEGACY_FACTORY_STOCK_MISSING", 409);
    let variants;
    try {
      variants = Array.isArray(inventory.variantsStock)
        ? inventory.variantsStock.map((variant) => ({ ...variant }))
        : JSON.parse(inventory.variantsStock || "[]");
    } catch {
      throw fail("Legacy factory variant data is invalid; reconcile before transferring inventory.", "LEGACY_FACTORY_STOCK_INVALID", 409);
    }
    if (!Array.isArray(variants)) throw fail("Legacy factory variants are invalid; reconcile before transferring inventory.", "LEGACY_FACTORY_STOCK_INVALID", 409);
    let quantityDelta = 0;
    let reservedDelta = 0;
    let projectionQuantity = 0;
    for (const { line, quantity } of stockLines) {
      projectionQuantity += quantity;
      const sizeKey = normalizeSkuOption(line.inventorySku.size).key;
      const colorKey = normalizeSkuOption(line.inventorySku.color).key;
      const variant = variants.find((item) =>
        normalizeSkuOption(item.size).key === sizeKey && normalizeSkuOption(item.color).key === colorKey
      );
      if (!variant) throw fail("A requested variant is absent from legacy factory stock; reconcile before transferring inventory.", "LEGACY_FACTORY_VARIANT_MISSING", 409);
      const onHand = Number(variant.quantity || 0);
      const reserved = Number(variant.reservedQty || 0);
      if (!Number.isSafeInteger(onHand) || !Number.isSafeInteger(reserved) || onHand < 0 || reserved < 0 || reserved > onHand) {
        throw fail("Legacy factory stock contains an invalid variant balance.", "LEGACY_FACTORY_STOCK_INVALID", 409);
      }
      if (reserve) {
        if (onHand - reserved < quantity) throw fail("The legacy factory inventory has insufficient unreserved stock.", "INSUFFICIENT_LEGACY_STOCK", 409);
        variant.reservedQty = reserved + quantity;
        reservedDelta += quantity;
      } else if (release) {
        if (reserved < quantity) throw fail("The legacy factory shipment reservation is inconsistent.", "LEGACY_RESERVATION_CONFLICT", 409);
        variant.reservedQty = reserved - quantity;
        reservedDelta -= quantity;
      } else {
        if (onHand - reserved < quantity) throw fail("The legacy factory inventory has insufficient unreserved stock.", "INSUFFICIENT_LEGACY_STOCK", 409);
        variant.quantity = onHand - quantity;
        quantityDelta += quantity;
      }
    }
    const previousQuantity = Number(inventory.quantity || 0);
    const previousReserved = Number(inventory.reservedQty || 0);
    const variantQuantity = variants.reduce((sum, variant) => sum + Number(variant.quantity || 0), 0);
    const variantReserved = variants.reduce((sum, variant) => sum + Number(variant.reservedQty || 0), 0);
    const nextQuantity = previousQuantity - quantityDelta;
    const nextReserved = previousReserved + reservedDelta;
    assessLegacyDispatchProjectionConsistency({
      operation: reserve ? "RESERVE" : release ? "RELEASE" : "DISPATCH",
      dispatchedQuantity: projectionQuantity,
      previousQuantity,
      previousReserved,
      nextQuantity,
      nextReserved,
    });
    if (variantQuantity !== nextQuantity || variantReserved !== nextReserved || nextQuantity < nextReserved) {
      throw fail("Legacy factory aggregate quantities do not match their variants; reconcile before transferring inventory.", "LEGACY_FACTORY_STOCK_VARIANCE", 409);
    }
    const updated = await tx.manufacturerInventory.updateMany({
      where: { id: inventory.id, quantity: previousQuantity, reservedQty: previousReserved },
      data: {
        quantity: nextQuantity,
        reservedQty: nextReserved,
        variantsStock: variants,
      },
    });
    if (updated.count !== 1) throw fail("Legacy factory stock changed concurrently; refresh and retry.", "LEGACY_FACTORY_STOCK_CONFLICT", 409);
    if (quantityDelta) {
      const movements = buildManufacturerStockMovements({
        previousVariants: Array.isArray(inventory.variantsStock) ? inventory.variantsStock : JSON.parse(inventory.variantsStock || "[]"),
        nextVariants: variants,
        productId,
        productName: stockLines[0].line.inventorySku.product.name,
        manufacturerId: transfer.manufacturerId,
        actorId,
        reason: "BULK_TRANSFER_DISPATCH",
        note: `Stock transfer ${transfer.id}`,
      });
      if (movements.length) await tx.manufacturerInventoryMovement.createMany({ data: movements });
      await syncProductStock(productId, { client: tx, throwOnError: true });
    }
  }
};

const adjustFactoryLedgerReservations = async (tx, transfer, shipmentLines, { release = false } = {}) => {
  for (const { line, quantity } of [...groupedShipmentLines(transfer, shipmentLines).values()].flat()) {
    const key = { locationId_inventorySkuId: { locationId: transfer.sourceLocationId, inventorySkuId: line.inventorySkuId } };
    await tx.inventoryBalance.upsert({
      where: key,
      create: { locationId: transfer.sourceLocationId, inventorySkuId: line.inventorySkuId, quantityOnHand: 0, reservedQuantity: 0 },
      update: {},
    });
    const balance = await tx.inventoryBalance.findUnique({ where: key });
    const nextReserved = balance.reservedQuantity + (release ? -quantity : quantity);
    if (release ? balance.reservedQuantity < quantity : balance.quantityOnHand - balance.reservedQuantity < quantity) {
      throw fail("The factory ledger has insufficient unreserved stock for the NCM booking.", release ? "LEDGER_RESERVATION_CONFLICT" : "INSUFFICIENT_FACTORY_STOCK", 409);
    }
    const updated = await tx.inventoryBalance.updateMany({
      where: {
        locationId: transfer.sourceLocationId,
        inventorySkuId: line.inventorySkuId,
        quantityOnHand: balance.quantityOnHand,
        reservedQuantity: balance.reservedQuantity,
      },
      data: { reservedQuantity: nextReserved },
    });
    if (updated.count !== 1) throw fail("The factory balance changed concurrently; refresh and retry.", "INVENTORY_CONFLICT", 409);
  }
};

const allocateShipmentCostLayers = async (tx, transfer, shipment, { reserve = false } = {}) => {
  const transferLines = new Map(transfer.lines.map((line) => [line.id, line]));
  let uncostedQuantity = 0;
  for (const shipmentLine of shipment.lines) {
    const transferLine = transferLines.get(shipmentLine.stockTransferLineId);
    if (!transferLine) throw fail("A shipment line no longer belongs to this stock transfer.", "TRANSFER_LINE_NOT_FOUND", 409);
    const layers = await tx.manufacturerInventoryCostLayer.findMany({
      where: {
        manufacturerId: transfer.manufacturerId,
        inventorySkuId: transferLine.inventorySkuId,
        availableQuantity: { gt: 0 },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, availableQuantity: true, reservedQuantity: true },
    });
    const plan = planCostLayerAllocations(layers, shipmentLine.quantity);
    for (const allocation of plan.allocations) {
      const layer = layers.find((item) => item.id === allocation.costLayerId);
      const updated = await tx.manufacturerInventoryCostLayer.updateMany({
        where: {
          id: layer.id,
          availableQuantity: layer.availableQuantity,
          reservedQuantity: layer.reservedQuantity,
        },
        data: {
          availableQuantity: { decrement: allocation.quantity },
          ...(reserve ? { reservedQuantity: { increment: allocation.quantity } } : {}),
        },
      });
      if (updated.count !== 1) throw fail("A production cost layer changed concurrently; refresh and retry.", "COST_LAYER_CONFLICT", 409);
      await tx.stockTransferShipmentLineCostLayer.create({
        data: {
          shipmentLineId: shipmentLine.id,
          costLayerId: layer.id,
          quantity: allocation.quantity,
          status: reserve ? "RESERVED" : "DISPATCHED",
        },
      });
    }
    uncostedQuantity += plan.uncostedQuantity;
    await tx.stockTransferShipmentLine.update({
      where: { id: shipmentLine.id },
      data: { uncostedQuantity: plan.uncostedQuantity },
    });
  }
  return { uncostedQuantity };
};

const finalizeShipmentCostLayers = async (tx, shipment, { release = false } = {}) => {
  const allocations = await tx.stockTransferShipmentLineCostLayer.findMany({
    where: {
      shipmentLine: { shipmentId: shipment.id },
      status: "RESERVED",
    },
  });
  for (const allocation of allocations) {
    const updated = await tx.manufacturerInventoryCostLayer.updateMany({
      where: { id: allocation.costLayerId, reservedQuantity: { gte: allocation.quantity } },
      data: release
        ? {
            reservedQuantity: { decrement: allocation.quantity },
            availableQuantity: { increment: allocation.quantity },
          }
        : { reservedQuantity: { decrement: allocation.quantity } },
    });
    if (updated.count !== 1) throw fail("A production cost-layer reservation is inconsistent.", "COST_LAYER_RESERVATION_CONFLICT", 409);
    await tx.stockTransferShipmentLineCostLayer.update({
      where: { id: allocation.id },
      data: { status: release ? "RELEASED" : "DISPATCHED" },
    });
  }
};

const createTransferShipment = async (tx, transfer, {
  lines,
  bookingMode,
  bookingIdempotencyKey,
  bookingRequestHash,
  deliveryPartner = null,
  deliveryContactPhone = null,
  trackingNumber = null,
  externalReference = null,
  freightCharge = null,
  initialStatus = "PREPARING",
  packageDetails = null,
  originBranch = null,
}) => tx.stockTransferShipment.create({
  data: {
    stockTransferId: transfer.id,
    bookingMode,
    bookingIdempotencyKey,
    bookingRequestHash,
    deliveryPartner,
    deliveryContactPhone,
    trackingNumber,
    externalReference,
    freightCharge,
    originBranch,
    ...(packageDetails ? {
      packageWeight: packageDetails.packageWeight,
      packageType: packageDetails.packageType,
      productType: packageDetails.productType,
      productDescription: packageDetails.productDescription,
      packageDimensions: packageDetails.packageDimensions,
      isFragile: packageDetails.isFragile,
      deliveryInstruction: packageDetails.deliveryInstruction || null,
      packagingNotes: packageDetails.packagingNotes || null,
    } : {}),
    status: initialStatus,
    ...(initialStatus === "BOOKING_PENDING" ? {} : { bookedAt: new Date() }),
    lines: {
      create: lines.map(({ stockTransferLineId, quantity }) => ({ stockTransferLineId, quantity })),
    },
  },
  include: { lines: true },
});

const dispatchShipmentStock = async (tx, transfer, shipment, lines, actor, { releaseReservations = false } = {}) => {
  if (releaseReservations) {
    await adjustFactoryLedgerReservations(tx, transfer, shipment.lines, { release: true });
    await updateLegacyFactoryStock(tx, transfer, shipment.lines, { release: true, actorId: actor.id });
    await finalizeShipmentCostLayers(tx, shipment);
  } else {
    await allocateShipmentCostLayers(tx, transfer, shipment);
  }
  const transitLocation = await ensureInventoryLocation(tx, {
    kind: "IN_TRANSIT",
    referenceId: shipment.id,
    name: `Transfer ${transfer.id.slice(-8)} shipment`,
  });
  const dispatchMovements = planCanonicalTransferDispatch({
    transfer,
    shipment,
    transferLines: lines,
    transitLocationId: transitLocation.id,
    actorId: actor.id,
    actorRole: actor.role,
  });
  for (const dispatchMovement of dispatchMovements) {
    const shipmentLine = shipment.lines.find((line) => line.id === dispatchMovement.shipmentLineId);
    const transferLine = lines.find((line) => line.id === dispatchMovement.transferLineId);
    if (!transferLine) throw fail("A shipment line no longer belongs to this stock transfer.", "TRANSFER_LINE_NOT_FOUND", 409);
    const reservationDecrement = releaseReservations ? dispatchMovement.quantity : 0;
    if (releaseReservations && transferLine.reservedShipmentQuantity < dispatchMovement.quantity) {
      throw fail("The NCM booking reservation no longer matches the shipment.", "TRANSFER_RESERVATION_CONFLICT", 409);
    }
    await applyInventoryMovement(tx, dispatchMovement);
    const updated = await tx.stockTransferLine.updateMany({
      where: {
        id: transferLine.id,
        dispatchedQuantity: transferLine.dispatchedQuantity,
        reservedShipmentQuantity: transferLine.reservedShipmentQuantity,
      },
      data: {
        dispatchedQuantity: { increment: dispatchMovement.quantity },
        ...(reservationDecrement ? { reservedShipmentQuantity: { decrement: reservationDecrement } } : {}),
      },
    });
    if (updated.count !== 1) throw fail("The transfer line changed concurrently; refresh and retry.", "TRANSFER_LINE_CONFLICT", 409);
    transferLine.dispatchedQuantity += dispatchMovement.quantity;
    transferLine.reservedShipmentQuantity -= reservationDecrement;
  }
  await updateLegacyFactoryStock(tx, transfer, shipment.lines, { actorId: actor.id });
  await tx.stockTransfer.update({
    where: { id: transfer.id },
    data: { status: "IN_TRANSIT", dispatchedAt: transfer.dispatchedAt || new Date() },
  });
  return transitLocation;
};

const receiveCostedTransferStock = async (tx, {
  shipmentLine,
  inventorySkuId,
  sourceLocationId,
  destinationLocationId,
  receiptId,
  goodQuantity,
  alreadyReceivedGood = 0,
  actorId,
  actorRole,
  reason,
  idempotencyPrefix,
}) => {
  const layerRows = await tx.stockTransferShipmentLineCostLayer.findMany({
    where: { shipmentLineId: shipmentLine.id, status: "DISPATCHED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { costLayerId: true, quantity: true },
  });
  const plan = planReceivedCostLayerAllocations(layerRows, goodQuantity, alreadyReceivedGood);
  const movements = [
    ...plan.allocations.map((allocation) => ({
      ...allocation,
      productionCostLayerId: allocation.costLayerId,
      suffix: `layer:${allocation.costLayerId}`,
    })),
    ...(plan.uncostedQuantity > 0 ? [{
      quantity: plan.uncostedQuantity,
      productionCostLayerId: null,
      suffix: "uncosted",
    }] : []),
  ];

  let remainingGood = Number(goodQuantity);
  for (const movement of movements) {
    const quantity = Math.min(remainingGood, movement.quantity);
    if (quantity <= 0) continue;
    await applyInventoryMovement(tx, {
      inventorySkuId,
      sourceLocationId,
      destinationLocationId,
      quantity,
      movementType: "TRANSFER_RECEIPT",
      referenceType: "STOCK_TRANSFER_RECEIPT",
      referenceId: receiptId,
      productionCostLayerId: movement.productionCostLayerId,
      idempotencyKey: `${idempotencyPrefix}:${movement.suffix}`,
      actorId,
      actorRole,
      reason,
    });
    remainingGood -= quantity;
  }
  if (remainingGood !== 0) {
    throw fail("Accepted-good receipt quantities could not be matched to the shipment cost layers.", "COST_LAYER_RECEIPT_MISMATCH", 409);
  }
};

const receiveTransferReceiptMovements = async (tx, {
  shipmentLine,
  inventorySkuId,
  sourceLocationId,
  destinationLocations,
  receiptId,
  quantities,
  previouslyAccountedQuantity,
  actorId,
  actorRole,
  computeMissingCost = false,
  fallbackUnitCost = 0,
}) => {
  const layerRows = await tx.stockTransferShipmentLineCostLayer.findMany({
    where: { shipmentLineId: shipmentLine.id, status: "DISPATCHED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      costLayerId: true,
      quantity: true,
      costLayer: { select: { unitCogs: true } },
    },
  });
  const plans = planTransferReceiptCostAllocations(
    layerRows,
    quantities,
    previouslyAccountedQuantity,
  );
  const layerById = new Map(layerRows.map((layer) => [layer.costLayerId, layer]));
  let missingCost = new Prisma.Decimal(0);
  const movementSettings = {
    good: {
      movementType: "TRANSFER_RECEIPT",
      destinationLocationId: destinationLocations.good,
      reason: "Accepted-good units received at distributor location.",
    },
    damaged: {
      movementType: "DAMAGE",
      destinationLocationId: destinationLocations.damaged,
      reason: "Distributor reported damaged units during receipt.",
    },
    missing: {
      movementType: "LOSS",
      destinationLocationId: destinationLocations.missing,
      reason: "Distributor reported missing units during receipt.",
    },
  };
  for (const movementType of ["good", "damaged", "missing"]) {
    const plan = plans[movementType];
    const settings = movementSettings[movementType];
    const movements = [
      ...plan.allocations.map((allocation) => ({
        ...allocation,
        productionCostLayerId: allocation.costLayerId,
        suffix: `layer:${allocation.costLayerId}`,
      })),
      ...(plan.uncostedQuantity > 0 ? [{
        quantity: plan.uncostedQuantity,
        productionCostLayerId: null,
        suffix: "uncosted",
      }] : []),
    ];
    for (const movement of movements) {
      await applyInventoryMovement(tx, {
        inventorySkuId,
        sourceLocationId,
        destinationLocationId: settings.destinationLocationId,
        quantity: movement.quantity,
        movementType: settings.movementType,
        referenceType: "STOCK_TRANSFER_RECEIPT",
        referenceId: receiptId,
        productionCostLayerId: movement.productionCostLayerId,
        idempotencyKey: `stock-transfer:${receiptId}:${shipmentLine.id}:${movementType}:${movement.suffix}`,
        actorId,
        actorRole,
        reason: settings.reason,
      });
      if (computeMissingCost && movementType === "missing") {
        const layer = movement.productionCostLayerId
          ? layerById.get(movement.productionCostLayerId)
          : null;
        const rawUnitCost = movement.productionCostLayerId
          ? layer?.costLayer?.unitCogs
          : fallbackUnitCost;
        if (rawUnitCost === null || rawUnitCost === undefined) {
          throw fail(
            "Missing Admin Hub units need a positive dispatched-layer cost or SKU cost fallback before receipt can be posted.",
            "MISSING_STOCK_COST_UNAVAILABLE",
            409,
          );
        }
        const unitCost = new Prisma.Decimal(String(rawUnitCost));
        if (!unitCost.isFinite() || !unitCost.isPositive()) {
          throw fail(
            "Missing Admin Hub units need a positive dispatched-layer cost or SKU cost fallback before receipt can be posted.",
            "MISSING_STOCK_COST_UNAVAILABLE",
            409,
          );
        }
        missingCost = missingCost.plus(unitCost.mul(movement.quantity));
      }
    }
  }
  return { missingCost: missingCost.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) };
};

const accrueAdminNcmTransferFreight = async (tx, { shipment, amount, actorId }) => {
  const freightAmount = new Prisma.Decimal(String(amount))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const sourceType = "ADMIN_STOCK_TRANSFER_NCM_FREIGHT";
  const [bill, payable] = await Promise.all([
    tx.accountingDocument.findFirst({
      where: { sourceType, sourceId: shipment.id, side: "PAYABLE", documentType: "BILL" },
      select: { id: true, originalAmount: true },
    }),
    tx.accountPayable.findFirst({
      where: { referenceType: sourceType, referenceId: shipment.id },
      select: { id: true, totalAmount: true, paidAmount: true, remainingBalance: true, status: true },
    }),
  ]);
  if (bill || payable) {
    if (!bill || !payable ||
        !new Prisma.Decimal(String(bill.originalAmount)).equals(freightAmount) ||
        !new Prisma.Decimal(String(payable.totalAmount)).equals(freightAmount)) {
      throw fail(
        "The confirmed NCM freight differs from an existing payable; reconcile the carrier charge before changing it.",
        "NCM_FREIGHT_RECONCILIATION_REQUIRED",
        409,
      );
    }
    return tx.stockTransferShipment.update({
      where: { id: shipment.id },
      data: { freightCharge: freightAmount },
    });
  }
  if (freightAmount.isZero()) {
    return tx.stockTransferShipment.update({
      where: { id: shipment.id },
      data: { freightCharge: freightAmount, freightSettlementStatus: "NOT_APPLICABLE" },
    });
  }

  const carrierParty = await ensureAccountingParty({
    partyType: "CARRIER",
    sourceEntityId: "NCM",
    displayName: "Nepal Can Move (NCM)",
    legalName: "Nepal Can Move",
  }, { client: tx });
  const transactionDate = shipment.deliveredAt || new Date();
  const journal = await postDirectExpenseAccounting({
    expenseId: shipment.id,
    category: "DELIVERY",
    title: `Admin Hub NCM freight for stock transfer ${shipment.stockTransferId}`,
    amount: freightAmount,
    paidAmount: 0,
    payableAmount: freightAmount,
    idempotencyKey: `${sourceType}:${shipment.id}`,
    referenceNumber: `ADMIN-NCM-FREIGHT-${shipment.id.slice(-10)}`,
    payeeName: "Nepal Can Move (NCM)",
    accountingPartyId: carrierParty.id,
    transactionDate,
    client: tx,
    throwOnError: true,
  });
  if (!journal?.id) throw fail("Confirmed NCM freight accounting could not be posted.", "NCM_FREIGHT_ACCOUNTING_FAILED", 409);

  await createAccountingDocument({
    documentType: "BILL",
    documentNumber: `ADMIN-NCM-FREIGHT-${shipment.id}`,
    partyId: carrierParty.id,
    side: "PAYABLE",
    sourceType,
    sourceId: shipment.id,
    issueDate: transactionDate,
    amount: freightAmount,
    notes: `Actual NCM freight confirmed after delivery for Admin Hub stock transfer ${shipment.stockTransferId}.`,
    idempotencyKey: `${sourceType}:BILL:${shipment.id}`,
  }, { client: tx });
  await tx.accountPayable.create({
    data: {
      accountingPartyId: carrierParty.id,
      title: `NCM freight for stock transfer ${shipment.stockTransferId.slice(-8)}`,
      payeeName: "Nepal Can Move (NCM)",
      category: "SUPPLIER_INVOICE",
      referenceType: sourceType,
      referenceId: shipment.id,
      totalAmount: freightAmount,
      paidAmount: 0,
      remainingBalance: freightAmount,
      status: "UNPAID",
      priority: "MEDIUM",
      notes: `Actual NCM delivery freight accrued after confirmation; journal ${journal.journalNumber}.`,
    },
  });
  return tx.stockTransferShipment.update({
    where: { id: shipment.id },
    data: {
      freightCharge: freightAmount,
      freightPaidAmount: 0,
      freightSettlementStatus: "PENDING_ADMIN_SETTLEMENT",
    },
  });
};

const releaseNcmReservations = async (tx, transfer, shipment, actorId) => {
  const lines = transfer.lines;
  await adjustFactoryLedgerReservations(tx, transfer, shipment.lines, { release: true });
  await updateLegacyFactoryStock(tx, transfer, shipment.lines, { release: true, actorId });
  await finalizeShipmentCostLayers(tx, shipment, { release: true });
  for (const shipmentLine of shipment.lines) {
    const transferLine = lines.find((line) => line.id === shipmentLine.stockTransferLineId);
    if (!transferLine || transferLine.reservedShipmentQuantity < shipmentLine.quantity) {
      throw fail("The NCM booking reservation no longer matches the shipment.", "TRANSFER_RESERVATION_CONFLICT", 409);
    }
    const updated = await tx.stockTransferLine.updateMany({
      where: { id: transferLine.id, reservedShipmentQuantity: transferLine.reservedShipmentQuantity },
      data: { reservedShipmentQuantity: { decrement: shipmentLine.quantity } },
    });
    if (updated.count !== 1) throw fail("The transfer reservation changed concurrently.", "TRANSFER_LINE_CONFLICT", 409);
    transferLine.reservedShipmentQuantity -= shipmentLine.quantity;
  }
};

const completedLineQuantities = (transfer) => transfer.lines.flatMap((line) =>
  line.shipmentLines.map((shipmentLine) => shipmentLine.receiptLines.reduce((sum, receiptLine) => ({
    goodQuantity: sum.goodQuantity + receiptLine.goodQuantity,
    damagedQuantity: sum.damagedQuantity + receiptLine.damagedQuantity,
    missingQuantity: sum.missingQuantity + receiptLine.missingQuantity,
  }), { goodQuantity: 0, damagedQuantity: 0, missingQuantity: 0 }))
);

export const getStockTransferCatalog = async (req, res) => {
  try {
    await ensureActiveDistributor(prisma, req.distributorId);
    const sourceAccess = await getDistributorStockSourceAccess(prisma, req.distributorId);
    const balances = sourceAccess.manufacturerIds.length
      ? await prisma.inventoryBalance.findMany({
          where: {
            quantityOnHand: { gt: 0 },
            location: {
              kind: "FACTORY",
              isActive: true,
              manufacturerId: { in: sourceAccess.manufacturerIds },
              manufacturer: { isActive: true },
            },
            inventorySku: { isActive: true, product: { published: true, deletedAt: null } },
          },
          select: {
            quantityOnHand: true,
            reservedQuantity: true,
            location: { select: { manufacturerId: true, manufacturer: { select: { id: true, name: true, city: true } } } },
            inventorySku: { select: { id: true, size: true, color: true, product: { select: { id: true, name: true, image: true } } } },
          },
          orderBy: [{ location: { manufacturer: { name: "asc" } } }, { inventorySku: { product: { name: "asc" } } }],
          take: 5000,
        })
      : [];
    const manufacturers = new Map();
    const adminHubStock = [];
    for (const balance of balances) {
      const manufacturer = balance.location.manufacturer;
      const availableQuantity = balance.quantityOnHand - balance.reservedQuantity;
      if (availableQuantity <= 0) continue;
      if (!manufacturer) continue;
      if (!manufacturers.has(manufacturer.id)) manufacturers.set(manufacturer.id, { ...manufacturer, stock: [] });
      manufacturers.get(manufacturer.id).stock.push({
        inventorySkuId: balance.inventorySku.id,
        productId: balance.inventorySku.product.id,
        productName: balance.inventorySku.product.name,
        productImage: balance.inventorySku.product.image,
        size: balance.inventorySku.size,
        color: balance.inventorySku.color,
        availableQuantity,
      });
    }
    const adminHubLocation = sourceAccess.allowAdminHubStockRequests
      ? await prisma.inventoryLocation.findFirst({
          where: { kind: "ADMIN_HUB", inventoryOwner: "PLATFORM", isActive: true },
          select: { id: true },
        })
      : null;
    if (adminHubLocation) {
      const adminBalances = await prisma.inventoryBalance.findMany({
        where: {
          locationId: adminHubLocation.id,
          quantityOnHand: { gt: 0 },
          inventorySku: { isActive: true, product: { published: true, deletedAt: null } },
        },
        select: {
          quantityOnHand: true,
          reservedQuantity: true,
          inventorySku: {
            select: {
              id: true,
              size: true,
              color: true,
              product: { select: { id: true, name: true, image: true } },
            },
          },
        },
        orderBy: [{ inventorySku: { product: { name: "asc" } } }, { inventorySku: { size: "asc" } }, { inventorySku: { color: "asc" } }],
        take: 5000,
      });
      for (const balance of adminBalances) {
        const availableQuantity = balance.quantityOnHand - balance.reservedQuantity;
        if (availableQuantity <= 0) continue;
        adminHubStock.push({
          inventorySkuId: balance.inventorySku.id,
          productId: balance.inventorySku.product.id,
          productName: balance.inventorySku.product.name,
          productImage: balance.inventorySku.product.image,
          size: balance.inventorySku.size,
          color: balance.inventorySku.color,
          availableQuantity,
        });
      }
    }
    const sources = [...manufacturers.values()];
    if (adminHubStock.length) {
      sources.unshift({ id: "ADMIN_HUB", name: "Admin Hub", city: "Central inventory", stock: adminHubStock });
    }
    return res.json({ success: true, manufacturers: sources });
  } catch (error) {
    return respondError(res, error, "getStockTransferCatalog");
  }
};

export const getStockTransferEditCatalog = async (req, res) => {
  try {
    const isAdmin = String(req.auth?.role || "").toUpperCase() === "ADMIN" ||
      req.auth?.roles?.includes("ADMIN");
    const manufacturerId = req.manufacturerId || clean(req.query?.manufacturerId);
    if (!manufacturerId || (!req.manufacturerId && !isAdmin)) {
      throw fail("A valid manufacturer is required.", "MANUFACTURER_NOT_FOUND", 400);
    }
    if (isAdmin && manufacturerId === "ADMIN_HUB") {
      const location = await prisma.inventoryLocation.findFirst({
        where: { kind: "ADMIN_HUB", inventoryOwner: "PLATFORM", isActive: true },
        select: { id: true },
      });
      if (!location) return res.json({ success: true, skus: [] });
      const balances = await prisma.inventoryBalance.findMany({
        where: {
          locationId: location.id,
          quantityOnHand: { gt: 0 },
          inventorySku: { isActive: true, product: { published: true, deletedAt: null } },
        },
        select: {
          quantityOnHand: true,
          reservedQuantity: true,
          inventorySku: {
            select: { id: true, productId: true, size: true, color: true, product: { select: { name: true } } },
          },
        },
        orderBy: [{ inventorySku: { product: { name: "asc" } } }, { inventorySku: { size: "asc" } }, { inventorySku: { color: "asc" } }],
        take: 5000,
      });
      const skus = balances.map(({ quantityOnHand, reservedQuantity, inventorySku }) => ({
        inventorySkuId: inventorySku.id,
        productId: inventorySku.productId,
        productName: inventorySku.product.name,
        size: inventorySku.size,
        color: inventorySku.color,
        availableQuantity: Math.max(0, quantityOnHand - reservedQuantity),
      })).filter((sku) => sku.availableQuantity > 0);
      return res.json({ success: true, skus });
    }
    const manufacturer = await prisma.manufacturer.findFirst({
      where: { id: manufacturerId, isActive: true },
      select: { id: true },
    });
    if (!manufacturer) throw fail("The selected manufacturer is not active.", "MANUFACTURER_NOT_ACTIVE", 404);
    const location = await prisma.inventoryLocation.findFirst({
      where: {
        kind: "FACTORY",
        manufacturerId,
        inventoryOwner: "PLATFORM",
        isActive: true,
      },
      select: { id: true },
    });
    if (!location) return res.json({ success: true, skus: [] });
    const balances = await prisma.inventoryBalance.findMany({
      where: {
        locationId: location.id,
        quantityOnHand: { gt: 0 },
        inventorySku: { isActive: true, product: { published: true, deletedAt: null } },
      },
      select: {
        quantityOnHand: true,
        reservedQuantity: true,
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
      orderBy: [{ inventorySku: { product: { name: "asc" } } }, { inventorySku: { size: "asc" } }, { inventorySku: { color: "asc" } }],
      take: 5000,
    });
    const skus = balances
      .map(({ quantityOnHand, reservedQuantity, inventorySku }) => ({
        inventorySkuId: inventorySku.id,
        productId: inventorySku.productId,
        productName: inventorySku.product.name,
        size: inventorySku.size,
        color: inventorySku.color,
        availableQuantity: Math.max(0, quantityOnHand - reservedQuantity),
      }))
      .filter((sku) => sku.availableQuantity > 0);
    return res.json({ success: true, skus });
  } catch (error) {
    return respondError(res, error, "getStockTransferEditCatalog");
  }
};

export const createStockTransferRequest = async (req, res) => {
  try {
    const manufacturerId = clean(req.body?.manufacturerId);
    if (!manufacturerId || manufacturerId.length > 191) throw fail("Select a valid manufacturer.");
    const fromAdminHub = manufacturerId === "ADMIN_HUB";
    const transfer = await prisma.$transaction(async (tx) => {
      await assertStockTransferRequestSchema(tx);
      await ensureActiveDistributor(tx, req.distributorId);
      await assertDistributorStockSourceAccess(tx, req.distributorId, manufacturerId);
      const requestedLines = await resolveStockRequestLines(tx, req.body?.lines);
      const manufacturer = fromAdminHub ? null : await tx.manufacturer.findFirst({
        where: { id: manufacturerId, isActive: true },
        select: { id: true },
      });
      if (!fromAdminHub && !manufacturer) throw fail("The selected manufacturer is not active.", "MANUFACTURER_NOT_ACTIVE", 404);
      const skus = await tx.inventorySku.findMany({
        where: { id: { in: requestedLines.map((line) => line.inventorySkuId) }, isActive: true, product: { published: true, deletedAt: null } },
        select: { id: true },
      });
      if (skus.length !== requestedLines.length) throw fail("Every requested product variant must be active.", "SKU_INACTIVE", 409);
      const sourceLocation = await tx.inventoryLocation.findFirst({
        where: fromAdminHub
          ? { kind: "ADMIN_HUB", inventoryOwner: "PLATFORM", isActive: true }
          : { kind: "FACTORY", manufacturerId, inventoryOwner: "PLATFORM", isActive: true },
        select: { id: true },
      });
      if (!sourceLocation) throw fail(fromAdminHub ? "Admin Hub has no available stock yet." : "The selected manufacturer has no factory stock location yet.", fromAdminHub ? "ADMIN_HUB_LOCATION_NOT_FOUND" : "FACTORY_LOCATION_NOT_FOUND", 409);
      const sourceBalances = await tx.inventoryBalance.findMany({
        where: {
          locationId: sourceLocation.id,
          inventorySkuId: { in: requestedLines.map((line) => line.inventorySkuId) },
        },
        select: { inventorySkuId: true, quantityOnHand: true, reservedQuantity: true },
      });
      validateTransferRequestAvailability(requestedLines, sourceBalances, fromAdminHub ? "Admin Hub" : "manufacturer");
      const destinationLocation = await ensureInventoryLocation(tx, {
        kind: "DISTRIBUTOR",
        distributorId: req.distributorId,
        name: `Distributor ${req.distributorId.slice(-8)}`,
      });
      await validateDistributorStockLimit(tx, {
        distributorId: req.distributorId,
        destinationLocationId: destinationLocation.id,
        additionalQuantity: requestedLines.reduce((total, line) => total + line.requestedQuantity, 0),
      });
      const autoApproval = fromAdminHub
        ? { shouldAutoApprove: false, reason: null }
        : await (async () => {
            const { evaluateStockTransferAutoApproval } = await import("../services/autoApprovalPolicyService.js");
            return evaluateStockTransferAutoApproval({
              distributorId: req.distributorId,
              manufacturerId,
              requestedLines,
              factoryBalances: sourceBalances,
              client: tx,
            });
          })();

      const initialStatus = autoApproval.shouldAutoApprove ? "APPROVED" : "PENDING_ADMIN_APPROVAL";
      const initialLines = requestedLines.map((line) => ({
        ...line,
        approvedQuantity: autoApproval.shouldAutoApprove ? line.requestedQuantity : 0,
      }));

      const created = await tx.stockTransfer.create({
        data: {
          manufacturerId: fromAdminHub ? null : manufacturerId,
          transferKind: fromAdminHub ? "ADMIN_TO_DISTRIBUTOR" : "FACTORY_TO_DISTRIBUTOR",
          distributorId: req.distributorId,
          sourceLocationId: sourceLocation.id,
          destinationLocationId: destinationLocation.id,
          requestedByAccountId: req.auth.accountId,
          status: initialStatus,
          reviewedByAccountId: autoApproval.shouldAutoApprove ? "SYSTEM_AUTO_POLICY" : null,
          reviewedAt: autoApproval.shouldAutoApprove ? new Date() : null,
          adminNote: autoApproval.shouldAutoApprove ? autoApproval.reason : null,
          lines: { create: initialLines },
        },
        include: transferInclude,
      });
      if (initialStatus === "PENDING_ADMIN_APPROVAL") {
        await createAdminPortalNotifications(tx, {
          category: "STOCK_TRANSFER",
          title: fromAdminHub ? "New Admin Hub stock request" : "New bulk stock request",
          message: fromAdminHub
            ? `${created.distributor.name} requested goods from Admin Hub.`
            : `${created.distributor.name} requested stock from ${created.manufacturer.name}.`,
          href: `/stock-transfers/${encodeURIComponent(created.id)}`,
          entityType: "StockTransfer",
          entityId: created.id,
          dedupeKey: `STOCK_TRANSFER_REQUESTED:${created.id}`,
        });
      } else {
        await createPortalNotificationForProfile(tx, {
          profileType: "manufacturer",
          profileId: created.manufacturerId,
          recipientRole: "MANUFACTURER",
          category: "STOCK_TRANSFER",
          title: "New approved distributor stock request",
          message: `${created.distributor.name} submitted an approved stock request.`,
          href: `/bulk-transfers/${encodeURIComponent(created.id)}`,
          entityType: "StockTransfer",
          entityId: created.id,
          dedupeKey: `STOCK_TRANSFER_APPROVED:${created.id}`,
        });
      }
      return created;
    }, { isolationLevel: "Serializable" });
    return res.status(201).json({ success: true, transfer });
  } catch (error) {
    return respondError(res, error, "createStockTransferRequest");
  }
};

export const editStockTransferRequest = async (req, res) => {
  try {
    const isAdmin = String(req.auth?.role || "").toUpperCase() === "ADMIN" ||
      req.auth?.roles?.includes("ADMIN");
    const lines = await prisma.$transaction(async (tx) => {
      const current = await loadTransfer(tx, req.params.id);
      if (!current) throw fail("Stock transfer request not found.", "TRANSFER_NOT_FOUND", 404);
      const isDistributor = req.distributorId === current.distributorId;
      const isManufacturer = req.manufacturerId === current.manufacturerId;
      if (!isAdmin && !isDistributor && !isManufacturer) {
        throw fail("Stock transfer request not found.", "TRANSFER_NOT_FOUND", 404);
      }
      if (isDistributor && ["FACTORY_TO_DISTRIBUTOR", "ADMIN_TO_DISTRIBUTOR"].includes(current.transferKind)) {
        await assertDistributorStockSourceAccess(
          tx,
          req.distributorId,
          current.transferKind === "ADMIN_TO_DISTRIBUTOR"
            ? ADMIN_HUB_STOCK_SOURCE_ID
            : current.manufacturerId,
        );
      }
      if (!isStockTransferEditable(current)) {
        throw fail("This request can no longer be edited after preparation checks pass or shipment preparation begins.", "TRANSFER_STATE_CONFLICT", 409);
      }

      const requestedLines = await resolveStockRequestLines(tx, req.body?.lines);
      const skus = await tx.inventorySku.findMany({
        where: {
          id: { in: requestedLines.map((line) => line.inventorySkuId) },
          isActive: true,
          product: { published: true, deletedAt: null },
        },
        select: { id: true },
      });
      if (skus.length !== requestedLines.length) {
        throw fail("Every requested product variant must be active.", "SKU_INACTIVE", 409);
      }
      const balances = await tx.inventoryBalance.findMany({
        where: {
          locationId: current.sourceLocationId,
          inventorySkuId: { in: requestedLines.map((line) => line.inventorySkuId) },
        },
        select: { inventorySkuId: true, quantityOnHand: true, reservedQuantity: true },
      });
      validateTransferRequestAvailability(requestedLines, balances);

      const adminNote = clean(req.body?.adminNote);
      if (adminNote.length > 2000) throw fail("Admin note cannot exceed 2000 characters.");
      const claimed = await tx.stockTransfer.updateMany({
        where: {
          id: current.id,
          status: current.status,
          preparedAt: current.preparedAt,
          availabilityPassed: current.availabilityPassed,
          qualityPassed: current.qualityPassed,
          colorPassed: current.colorPassed,
          sizePassed: current.sizePassed,
          packagingPassed: current.packagingPassed,
        },
        data: {
          status: "PENDING_ADMIN_APPROVAL",
          reviewedByAccountId: null,
          reviewedAt: null,
          adminNote: isAdmin ? adminNote || null : null,
          availabilityPassed: false,
          qualityPassed: false,
          colorPassed: false,
          sizePassed: false,
          packagingPassed: false,
          preparedByAccountId: null,
          preparedAt: null,
        },
      });
      if (claimed.count !== 1) {
        throw fail("The request or checklist changed while editing. Refresh and retry.", "TRANSFER_STATE_CONFLICT", 409);
      }

      await tx.stockTransferLine.deleteMany({ where: { stockTransferId: current.id } });
      await tx.stockTransferLine.createMany({
        data: requestedLines.map((line) => ({
          stockTransferId: current.id,
          inventorySkuId: line.inventorySkuId,
          requestedQuantity: line.requestedQuantity,
          approvedQuantity: 0,
        })),
      });

      await recordSystemAudit({
        actorId: req.auth?.accountId || req.auth?.profileId || null,
        actorRole: String(req.auth?.role || "SYSTEM").toUpperCase(),
        portalSource: String(req.auth?.role || "SYSTEM").toUpperCase(),
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      }, {
        action: "STOCK_TRANSFER_REQUEST_EDITED",
        entityType: "StockTransfer",
        entityId: current.id,
        beforeState: {
          status: current.status,
          lines: current.lines.map(({ inventorySkuId, requestedQuantity }) => ({ inventorySkuId, requestedQuantity })),
        },
        afterState: {
          status: "PENDING_ADMIN_APPROVAL",
          lines: requestedLines,
        },
      }, { client: tx });

      return loadTransfer(tx, current.id);
    }, { isolationLevel: "Serializable" });
    return res.json({
      success: true,
      message: "Request updated and returned for Admin review. Product preparation checks must be completed again after approval.",
      transfer: lines,
    });
  } catch (error) {
    return respondError(res, error, "editStockTransferRequest");
  }
};

export const updateStockTransferPreparation = async (req, res) => {
  try {
    const checklist = normalizeTransferPreparationChecklist(req.body?.checklist);
    const transfer = await prisma.$transaction(async (tx) => {
      const current = await loadTransfer(tx, req.params.id);
      if (!current || current.manufacturerId !== req.manufacturerId) {
        throw fail("Stock transfer request not found.", "TRANSFER_NOT_FOUND", 404);
      }
      if (current.status !== "APPROVED" || current.lines.some((line) =>
        line.dispatchedQuantity > 0 || line.reservedShipmentQuantity > 0
      ) || current.shipments.length > 0) {
        throw fail("Preparation checks can only be updated before any shipment is created.", "TRANSFER_STATE_CONFLICT", 409);
      }
      return tx.stockTransfer.update({
        where: { id: current.id },
        data: {
          ...checklist,
          preparedByAccountId: req.auth.accountId,
          preparedAt: new Date(),
        },
        include: transferInclude,
      });
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, transfer });
  } catch (error) {
    return respondError(res, error, "updateStockTransferPreparation");
  }
};

export const listDistributorStockTransfers = async (req, res) => {
  try {
    await ensureActiveDistributor(prisma, req.distributorId);
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const where = { distributorId: req.distributorId, ...(req.query.transferId ? { id: String(req.query.transferId) } : {}) };
    const [transfers, total] = await prisma.$transaction([
      prisma.stockTransfer.findMany({ where, include: transferInclude, orderBy: [{ updatedAt: "desc" }, { requestedAt: "desc" }], skip: (page - 1) * limit, take: limit }),
      prisma.stockTransfer.count({ where }),
    ]);
    const totalPages = Math.ceil(total / limit);
    return res.json({ success: true, transfers, page, limit, total, pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 && total > 0 } });
  } catch (error) {
    return respondError(res, error, "listDistributorStockTransfers");
  }
};

export const listManufacturerStockTransfers = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const where = {
      manufacturerId: req.manufacturerId,
      status: { not: "PENDING_ADMIN_APPROVAL" },
      ...(req.query.transferId ? { id: String(req.query.transferId) } : {}),
    };
    const [transfers, total, pendingPreparationCount] = await prisma.$transaction([
      prisma.stockTransfer.findMany({
        where,
        include: {
          ...transferInclude,
          distributor: { select: { id: true, name: true, phone: true, address: true, city: true, accountId: true } },
        },
        orderBy: [{ updatedAt: "desc" }, { requestedAt: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.stockTransfer.count({ where }),
      prisma.stockTransfer.count({ where: { manufacturerId: req.manufacturerId, status: "APPROVED" } }),
    ]);
    const visibleTransfers = transfers.map(({ distributor, ...transfer }) => ({
      ...transfer,
      isOwnStore: Boolean(req.auth.accountId && distributor.accountId === req.auth.accountId),
      distributor: {
        id: distributor.id,
        name: distributor.name,
        phone: distributor.phone,
        address: distributor.address,
        city: distributor.city,
      },
    }));
    const totalPages = Math.ceil(total / limit);
    return res.json({ success: true, transfers: visibleTransfers, page, limit, total, pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 && total > 0 }, pendingPreparationCount });
  } catch (error) {
    return respondError(res, error, "listManufacturerStockTransfers");
  }
};

export const listAdminStockTransfers = async (req, res) => {
  try {
    const status = clean(req.query.status).toUpperCase();
    const bookingMode = clean(req.query.bookingMode).toUpperCase();
    if (bookingMode && bookingMode !== "NCM") throw fail("Booking mode filter is invalid.");
    const where = {
      ...(status ? { status } : {}),
      ...(bookingMode ? { shipments: { some: { bookingMode } } } : {}),
      ...(req.query.transferId ? { id: String(req.query.transferId) } : {}),
      ...(req.query.distributorId ? { distributorId: String(req.query.distributorId) } : {}),
      ...(req.query.manufacturerId ? { manufacturerId: String(req.query.manufacturerId) } : {}),
    };
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const [transfers, total] = await prisma.$transaction([
      prisma.stockTransfer.findMany({ where, include: transferInclude, orderBy: [{ updatedAt: "desc" }, { requestedAt: "desc" }], skip: (page - 1) * limit, take: limit }),
      prisma.stockTransfer.count({ where }),
    ]);
    const totalPages = Math.ceil(total / limit);
    return res.json({ success: true, transfers, page, limit, total, pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 && total > 0 } });
  } catch (error) {
    return respondError(res, error, "listAdminStockTransfers");
  }
};

export const listAdminInventoryDiscrepancies = async (req, res) => {
  try {
    const status = clean(req.query.status).toUpperCase();
    if (status && !["OPEN", "UNDER_REVIEW", "RESOLVED", "REJECTED"].includes(status)) {
      throw fail("Discrepancy status filter is invalid.");
    }
    const distributorId = clean(req.query.distributorId);
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const where = {
      ...(status ? { status } : {}),
      ...(distributorId ? { distributorId } : {}),
    };

    const [discrepancies, total] = await prisma.$transaction([
      prisma.inventoryDiscrepancy.findMany({
        where,
        include: {
          distributor: { select: { id: true, name: true } },
          inventoryLocation: { select: { id: true, name: true, kind: true } },
          inventorySku: {
            include: {
              product: { select: { id: true, name: true } },
            },
          },
          stockTransfer: { select: { id: true, status: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.inventoryDiscrepancy.count({ where }),
    ]);
    return res.json({ success: true, discrepancies, page, limit, total });
  } catch (error) {
    return respondError(res, error, "listAdminInventoryDiscrepancies");
  }
};

export const listActiveAdminNcmBranches = async (_req, res) => {
  try {
    const branches = await prisma.ncmBranch.findMany({
      where: { isActive: true },
      select: { id: true, name: true, provinceName: true, districtName: true },
      orderBy: [{ provinceName: "asc" }, { districtName: "asc" }, { name: "asc" }],
    });
    return res.json({ success: true, branches });
  } catch (error) {
    return respondError(res, error, "listActiveAdminNcmBranches");
  }
};

export const reviewStockTransferRequest = async (req, res) => {
  const targetStatus = clean(req.body?.status).toUpperCase();
  if (!["APPROVED", "REJECTED"].includes(targetStatus)) {
    return res.status(400).json({ success: false, message: "Status must be APPROVED or REJECTED." });
  }
  try {
    const transfer = await prisma.$transaction(async (tx) => {
      const current = await loadTransfer(tx, req.params.id);
      if (!current) throw fail("Stock transfer request not found.", "TRANSFER_NOT_FOUND", 404);
      if (current.status !== "PENDING_ADMIN_APPROVAL") throw fail("Only pending transfer requests can be reviewed.", "TRANSFER_STATE_CONFLICT", 409);
      if (targetStatus === "REJECTED") {
        await tx.stockTransferLine.updateMany({
          where: { stockTransferId: current.id },
          data: { approvedQuantity: 0 },
        });
        const rejected = await tx.stockTransfer.update({
          where: { id: current.id },
          data: {
            status: "REJECTED",
            reviewedByAccountId: req.auth.accountId,
            reviewedAt: new Date(),
            adminNote: clean(req.body?.adminNote) || null,
          },
          include: transferInclude,
        });
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: rejected.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "STOCK_TRANSFER",
          title: "Stock request declined",
          message: `Your bulk stock request ${rejected.id} was declined by Admin.`,
          href: `/distributor/demand/${encodeURIComponent(rejected.id)}`,
          entityType: "StockTransfer",
          entityId: rejected.id,
          dedupeKey: `STOCK_TRANSFER_REVIEWED:${rejected.id}:REJECTED`,
        });
        return rejected;
      }
      const approvalLines = normalizeApprovalLines(req.body?.lines, current.lines);
      const balanceBySku = await tx.inventoryBalance.findMany({
        where: { locationId: current.sourceLocationId, inventorySkuId: { in: current.lines.map((line) => line.inventorySkuId) } },
        select: { inventorySkuId: true, quantityOnHand: true, reservedQuantity: true },
      });
      const balances = new Map(balanceBySku.map((balance) => [balance.inventorySkuId, balance]));
      for (const approval of approvalLines) {
        const line = current.lines.find((item) => item.id === approval.id);
        const balance = balances.get(line.inventorySkuId);
        const available = balance ? balance.quantityOnHand - balance.reservedQuantity : 0;
        if (approval.approvedQuantity > available) {
          const sourceLabel = current.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "Admin Hub stock" : "factory stock";
          throw fail(`Approved quantity for ${line.inventorySku.product.name} (${line.inventorySku.size}/${line.inventorySku.color}) exceeds available ${sourceLabel}.`, current.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "INSUFFICIENT_ADMIN_HUB_STOCK" : "INSUFFICIENT_FACTORY_STOCK", 409);
        }
      }
      await validateDistributorStockLimit(tx, {
        distributorId: current.distributorId,
        destinationLocationId: current.destinationLocationId,
        additionalQuantity: approvalLines.reduce((total, line) => total + line.approvedQuantity, 0),
      });
      if (approvalLines.every((line) => line.approvedQuantity === 0)) {
        throw fail("Approve at least one unit or reject the transfer request.");
      }
      for (const line of approvalLines) {
        await tx.stockTransferLine.update({
          where: { id: line.id },
          data: { approvedQuantity: line.approvedQuantity },
        });
      }
      const approved = await tx.stockTransfer.update({
        where: { id: current.id },
        data: {
          status: "APPROVED",
          reviewedByAccountId: req.auth.accountId,
          reviewedAt: new Date(),
          adminNote: clean(req.body?.adminNote) || null,
        },
        include: transferInclude,
      });
      const approvalNotifications = [
        createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: approved.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "STOCK_TRANSFER",
          title: "Stock request approved",
          message: `Your bulk stock request ${approved.id} was approved by Admin.`,
          href: `/distributor/demand/${encodeURIComponent(approved.id)}`,
          entityType: "StockTransfer",
          entityId: approved.id,
          dedupeKey: `STOCK_TRANSFER_REVIEWED:${approved.id}:APPROVED`,
        }),
      ];
      if (approved.transferKind !== "ADMIN_TO_DISTRIBUTOR") {
        approvalNotifications.push(createPortalNotificationForProfile(tx, {
          profileType: "manufacturer",
          profileId: approved.manufacturerId,
          recipientRole: "MANUFACTURER",
          category: "STOCK_TRANSFER",
          title: "New approved distributor stock request",
          message: `${approved.distributor.name} has an approved stock request ready for preparation.`,
          href: `/bulk-transfers/${encodeURIComponent(approved.id)}`,
          entityType: "StockTransfer",
          entityId: approved.id,
          dedupeKey: `STOCK_TRANSFER_APPROVED:${approved.id}`,
        }));
      }
      await Promise.all(approvalNotifications);
      return approved;
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, transfer });
  } catch (error) {
    return respondError(res, error, "reviewStockTransferRequest");
  }
};

export const dispatchManualStockTransfer = async (req, res) => {
  try {
    const idempotencyKey = requestKeyFor(req);
    if (!idempotencyKey || idempotencyKey.length > 140) throw fail("Provide a valid Idempotency-Key for this shipment.");
    const deliveryPartner = clean(req.body?.deliveryPartner);
    const submittedContactPhone = clean(req.body?.deliveryContactPhone);
    const deliveryContactPhone = submittedContactPhone
      ? normalizeLocalFreightContactPhone(submittedContactPhone)
      : null;
    const trackingNumber = clean(req.body?.trackingNumber) || null;
    const externalReference = clean(req.body?.externalReference) || null;
    if (!deliveryPartner || deliveryPartner.length > 191) throw fail("A manual shipment carrier name is required.");
    if (trackingNumber?.length > 191 || externalReference?.length > 191) throw fail("Shipment tracking details are too long.");
    const freightCharge = normalizeFreightCharge(req.body?.freightCharge);
    if (!isPositiveLocalFreightCharge(freightCharge)) {
      throw fail("Local logistics requires a positive freight charge.", "LOCAL_FREIGHT_REQUIRED", 400);
    }
    const outcome = await prisma.$transaction(async (tx) => {
      const transfer = await loadTransfer(tx, req.params.id);
      const isAdminHubTransfer = transfer?.transferKind === "ADMIN_TO_DISTRIBUTOR";
      const isAdmin = String(req.auth?.role || "").toUpperCase() === "ADMIN";
      if (!transfer || (isAdminHubTransfer ? !isAdmin : transfer.manufacturerId !== req.manufacturerId)) {
        throw fail("Stock transfer not found.", "TRANSFER_NOT_FOUND", 404);
      }
      if (!isAdminHubTransfer) assertPreparationComplete(transfer);
      if (!isAdminHubTransfer && await isOwnStoreTransfer(tx, transfer)) {
        throw fail("This distributor is your own store. Use own-store delivery with zero freight instead.", "OWN_STORE_DELIVERY_REQUIRED", 409);
      }
      const actor = actorFor(req);
      const requestedLines = normalizeDispatchRequestLines(req.body?.lines, transfer.lines);
      const requestHash = buildShipmentRequestHash(shipmentHashPayload({
        bookingMode: "MANUAL",
        deliveryPartner,
        deliveryContactPhone,
        trackingNumber,
        externalReference,
        freightCharge,
        weight: null,
        lines: requestedLines,
      }));
      const fullIdempotencyKey = `${transfer.id}:manual:${idempotencyKey}`;
      const existing = await tx.stockTransferShipment.findUnique({ where: { bookingIdempotencyKey: fullIdempotencyKey } });
      if (existing) {
        if (existing.bookingRequestHash !== requestHash) throw fail("The shipment idempotency key was used for different shipment details.", "IDEMPOTENCY_CONFLICT", 409);
        return { shipment: existing, replayed: true };
      }
      const requiredContactPhone = normalizeLocalFreightContactPhone(deliveryContactPhone);
      if (!["APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(transfer.status)) {
        throw fail("This transfer is not available for dispatch.", "TRANSFER_STATE_CONFLICT", 409);
      }
      assertDispatchAvailability(requestedLines);
      const shipment = await createTransferShipment(tx, transfer, {
        lines: requestedLines,
        bookingMode: "MANUAL",
        bookingIdempotencyKey: fullIdempotencyKey,
        bookingRequestHash: requestHash,
        deliveryPartner,
        deliveryContactPhone: requiredContactPhone,
        trackingNumber,
        externalReference,
        freightCharge,
        initialStatus: "DISPATCHED",
      });
      await dispatchShipmentStock(tx, transfer, shipment, transfer.lines, actor);
      const updatedShipment = await tx.stockTransferShipment.update({
        where: { id: shipment.id },
        data: { status: "DISPATCHED", dispatchedAt: new Date() },
        include: { lines: true },
      });
      if (freightCharge?.greaterThan(0)) {
        if (isAdminHubTransfer) {
          const carrierParty = await tx.accountingParty.upsert({
            where: {
              partyType_sourceEntityId: {
                partyType: "CARRIER",
                sourceEntityId: `ADMIN-LOCAL-CARRIER:${crypto.createHash("sha256").update(deliveryPartner.toLowerCase()).digest("hex")}`,
              },
            },
            create: {
              partyType: "CARRIER",
              sourceEntityId: `ADMIN-LOCAL-CARRIER:${crypto.createHash("sha256").update(deliveryPartner.toLowerCase()).digest("hex")}`,
              displayName: deliveryPartner,
              legalName: deliveryPartner,
              currency: "NPR",
              status: "ACTIVE",
            },
            update: { displayName: deliveryPartner, legalName: deliveryPartner },
          });
          const expenseJournal = await postDirectExpenseAccounting({
            expenseId: updatedShipment.id,
            category: "DELIVERY",
            title: `Admin Hub local freight for stock transfer ${transfer.id}`,
            amount: freightCharge.toString(),
            paidAmount: "0",
            payableAmount: freightCharge.toString(),
            idempotencyKey: `ADMIN_STOCK_TRANSFER_FREIGHT:${updatedShipment.id}`,
            referenceNumber: `ADMIN-FREIGHT-${updatedShipment.id.slice(-10)}`,
            payeeName: deliveryPartner,
            accountingPartyId: carrierParty.id,
            transactionDate: updatedShipment.dispatchedAt || new Date(),
            client: tx,
            throwOnError: true,
          });
          if (!expenseJournal) throw fail("Local freight accounting could not be posted.", "FREIGHT_ACCOUNTING_FAILED", 409);
          await createAccountingDocument({
            documentType: "BILL",
            documentNumber: `ADMIN-FREIGHT-${updatedShipment.id}`,
            partyId: carrierParty.id,
            side: "PAYABLE",
            sourceType: "ADMIN_STOCK_TRANSFER_FREIGHT",
            sourceId: updatedShipment.id,
            issueDate: updatedShipment.dispatchedAt || new Date(),
            amount: freightCharge,
            notes: `Local freight for Admin Hub stock transfer ${transfer.id}.`,
            idempotencyKey: `ADMIN_STOCK_TRANSFER_FREIGHT_BILL:${updatedShipment.id}`,
          }, { client: tx });
          await tx.accountPayable.create({
            data: {
              accountingPartyId: carrierParty.id,
              title: `Local freight for stock transfer ${transfer.id.slice(-8)}`,
              payeeName: deliveryPartner,
              category: "SUPPLIER_INVOICE",
              referenceType: "ADMIN_STOCK_TRANSFER_FREIGHT",
              referenceId: updatedShipment.id,
              totalAmount: freightCharge,
              paidAmount: 0,
              remainingBalance: freightCharge,
              status: "UNPAID",
              priority: "MEDIUM",
              notes: `Admin-paid local delivery freight; accounting journal ${expenseJournal.journalNumber}.`,
            },
          });
        } else {
          await postManufacturerLogisticsAccounting({
            shipment: updatedShipment,
            transfer,
            freightCharge,
            transactionDate: updatedShipment.dispatchedAt || new Date(),
            createdBy: req.auth?.accountId || "system",
            client: tx,
          });
        }
      }
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: transfer.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "STOCK_TRANSFER",
        title: "Stock transfer dispatched",
        message: `Stock transfer ${transfer.id} has been dispatched by ${deliveryPartner}.`,
        href: `/distributor/demand/${encodeURIComponent(transfer.id)}`,
        entityType: "StockTransferShipment",
        entityId: updatedShipment.id,
        dedupeKey: `STOCK_TRANSFER_DISPATCHED:${updatedShipment.id}`,
      });
      return { shipment: updatedShipment, replayed: false };
    }, { isolationLevel: "Serializable" });
    return res.status(outcome.replayed ? 200 : 201).json({ success: true, ...outcome });
  } catch (error) {
    return respondError(res, error, "dispatchManualStockTransfer");
  }
};

export const bookNcmStockTransfer = async (req, res) => {
  try {
    const transfer = await loadTransfer(prisma, req.params.id);
    const isAdminHubTransfer = transfer?.transferKind === "ADMIN_TO_DISTRIBUTOR";
    const isAdmin = String(req.auth?.role || "").toUpperCase() === "ADMIN";
    if (!transfer || (isAdminHubTransfer ? !isAdmin : transfer.manufacturerId !== req.manufacturerId)) {
      throw fail("Stock transfer not found.", "TRANSFER_NOT_FOUND", 404);
    }
    if (!isAdminHubTransfer) assertPreparationComplete(transfer);
    if (!isAdminHubTransfer && await isOwnStoreTransfer(prisma, transfer)) {
      throw fail("This distributor is your own store. Use own-store delivery with zero freight instead.", "OWN_STORE_DELIVERY_REQUIRED", 409);
    }
    const idempotencyKey = requestKeyFor(req);
    if (!idempotencyKey || idempotencyKey.length > 140) throw fail("Provide a valid Idempotency-Key for this NCM booking.");
    const packageDetails = normalizeNcmStockTransferPackageDetails(req.body?.packageDetails || req.body);
    const originBranch = isAdminHubTransfer
      ? clean(req.body?.originBranch || req.body?.packageDetails?.originBranch)
      : transfer.manufacturer.ncmPickupBranch;
    if (!originBranch || originBranch.length > 191) {
      throw fail("Select an active NCM origin branch for the Admin Hub shipment.", "NCM_ORIGIN_BRANCH_REQUIRED", 400);
    }
    const requestedLines = normalizeDispatchRequestLines(req.body?.lines, transfer.lines);
    const fullIdempotencyKey = `${transfer.id}:ncm:${idempotencyKey}`;
    const requestHash = buildShipmentRequestHash(shipmentHashPayload({
      bookingMode: "NCM",
      deliveryPartner: "NCM",
      trackingNumber: null,
      externalReference: null,
      freightCharge: null,
      weight: packageDetails.packageWeight,
      packageDetails,
      originBranch,
      destinationBranch: transfer.distributor.ncmPickupBranch,
      lines: requestedLines,
    }));
    const existingShipment = await prisma.stockTransferShipment.findUnique({
      where: { bookingIdempotencyKey: fullIdempotencyKey },
    });
    if (existingShipment) {
      if (existingShipment.bookingRequestHash !== requestHash) throw fail("The NCM idempotency key was used for different shipment details.", "IDEMPOTENCY_CONFLICT", 409);
      return res.json({
        success: true,
        shipment: existingShipment,
        replayed: true,
        bookingPending: ["BOOKING_PENDING", "BOOKING_UNKNOWN"].includes(existingShipment.status),
      });
    }
    const branchNames = [
      clean(originBranch).toUpperCase(),
      clean(transfer.distributor.ncmPickupBranch).toUpperCase(),
    ];
    const activeBranches = await prisma.ncmBranch.findMany({
      where: { name: { in: branchNames }, isActive: true },
      select: { name: true },
    });
    const activeBranchNames = activeBranches.map(({ name }) => name);
    const originBranchStatus = isAdminHubTransfer ? null : transfer.manufacturer.pickupBranchStatus;
    if (!isNcmBranchEligible({
      branchName: originBranch,
      status: originBranchStatus,
      activeBranchNames,
    })) {
      const rejected = String(originBranchStatus || "").toUpperCase() === "REJECTED";
      throw fail(
        rejected
          ? "The manufacturer's NCM pickup branch was rejected. Ask an administrator to assign a valid branch."
          : isAdminHubTransfer
            ? "The selected Admin Hub origin branch is not in the active NCM branch catalog."
            : "The manufacturer's NCM pickup branch is missing from the active NCM branch catalog. Sync the NCM branches or choose manual booking.",
        rejected ? "NCM_PICKUP_BRANCH_REJECTED" : "NCM_PICKUP_BRANCH_UNAVAILABLE",
        409,
      );
    }
    if (!isNcmBranchEligible({
      branchName: transfer.distributor.ncmPickupBranch,
      status: transfer.distributor.pickupBranchStatus,
      activeBranchNames,
    })) {
      const rejected = String(transfer.distributor.pickupBranchStatus || "").toUpperCase() === "REJECTED";
      throw fail(
        rejected
          ? "The distributor's NCM destination branch was rejected. Ask an administrator to assign a valid branch."
          : "The distributor's NCM destination branch is missing from the active NCM branch catalog. Sync the NCM branches or choose manual booking.",
        rejected ? "NCM_DESTINATION_BRANCH_REJECTED" : "NCM_DESTINATION_BRANCH_UNAVAILABLE",
        409,
      );
    }
    const branchVerifiedAt = new Date();
    const branchVerificationUpdates = [
      ...(!isAdminHubTransfer && transfer.manufacturer.pickupBranchStatus !== "VERIFIED" ? [
        prisma.manufacturer.update({
          where: { id: transfer.manufacturer.id },
          data: { pickupBranchStatus: "VERIFIED", pickupBranchVerifiedAt: branchVerifiedAt },
        }),
      ] : []),
      ...(transfer.distributor.pickupBranchStatus !== "VERIFIED" ? [
        prisma.distributor.update({
          where: { id: transfer.distributor.id },
          data: { pickupBranchStatus: "VERIFIED", pickupBranchVerifiedAt: branchVerifiedAt },
        }),
      ] : []),
    ];
    if (branchVerificationUpdates.length) await prisma.$transaction(branchVerificationUpdates);
    if (!transfer.distributor.address || !transfer.distributor.phone) {
      throw fail("The distributor profile needs an address and phone number for NCM delivery.", "NCM_DESTINATION_INCOMPLETE", 409);
    }
    let rateResponse;
    try {
      rateResponse = await getShippingRate({
        creation: originBranch,
        destination: transfer.distributor.ncmPickupBranch,
        type: "Door2Door",
      });
    } catch (error) {
      throw Object.assign(new Error("NCM could not quote this route. Check the pickup and destination branches or choose manual booking."), {
        code: error.code || "NCM_RATE_UNAVAILABLE",
        statusCode: 502,
      });
    }
    const rate = Number(rateResponse.data?.delivery_charge ?? rateResponse.data?.charge ?? rateResponse.data?.shipping_charge);
    if (!Number.isFinite(rate) || rate < 0) throw fail("NCM returned an invalid freight quote.", "NCM_INVALID_RATE", 502);
    const freightCharge = new Prisma.Decimal(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const prepared = await prisma.$transaction(async (tx) => {
      const current = await loadTransfer(tx, transfer.id);
      if (!current || (isAdminHubTransfer ? !isAdmin : current.manufacturerId !== req.manufacturerId)) {
        throw fail("Stock transfer not found.", "TRANSFER_NOT_FOUND", 404);
      }
      if (!["APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(current.status)) {
        throw fail("This transfer is not available for dispatch.", "TRANSFER_STATE_CONFLICT", 409);
      }
      const existing = await tx.stockTransferShipment.findUnique({ where: { bookingIdempotencyKey: fullIdempotencyKey } });
      if (existing) {
        if (existing.bookingRequestHash !== requestHash) throw fail("The NCM idempotency key was used for different shipment details.", "IDEMPOTENCY_CONFLICT", 409);
        return { shipment: existing, replayed: true };
      }
      const lockedLines = normalizeDispatchRequestLines(req.body?.lines, current.lines);
      assertDispatchAvailability(lockedLines);
      const reservationLines = lockedLines.map(({ stockTransferLineId, quantity }) => ({ stockTransferLineId, quantity }));
      await adjustFactoryLedgerReservations(tx, current, reservationLines);
      await updateLegacyFactoryStock(tx, current, reservationLines, { reserve: true, actorId: actorFor(req).id });
      for (const { line, quantity } of lockedLines) {
        const updated = await tx.stockTransferLine.updateMany({
          where: { id: line.id, reservedShipmentQuantity: line.reservedShipmentQuantity, dispatchedQuantity: line.dispatchedQuantity },
          data: { reservedShipmentQuantity: { increment: quantity } },
        });
        if (updated.count !== 1) throw fail("The transfer line changed concurrently; refresh and retry.", "TRANSFER_LINE_CONFLICT", 409);
        line.reservedShipmentQuantity += quantity;
      }
      const shipment = await createTransferShipment(tx, current, {
        lines: lockedLines,
        bookingMode: "NCM",
        bookingIdempotencyKey: fullIdempotencyKey,
        bookingRequestHash: requestHash,
        deliveryPartner: "NCM",
        freightCharge,
        packageDetails,
        originBranch,
        initialStatus: "BOOKING_PENDING",
      });
      await allocateShipmentCostLayers(tx, current, shipment, { reserve: true });
      return { shipment, replayed: false };
    }, { isolationLevel: "Serializable" });

    if (prepared.replayed) {
      return res.json({ success: true, ...prepared, bookingPending: ["BOOKING_PENDING", "BOOKING_UNKNOWN"].includes(prepared.shipment.status) });
    }

    const ncmPayload = buildNcmStockTransferPayload({ transfer, packageDetails, originBranch });

    let ncmResponse;
    try {
      ncmResponse = await createOrderOnce(ncmPayload);
      const rejection = getNcmResponseRejection(ncmResponse.data);
      if (rejection) {
        throw Object.assign(new Error(`NCM rejected the booking: ${rejection}`), {
          code: "NCM_BOOKING_REJECTED",
          httpStatus: 400,
          response: ncmResponse.data,
        });
      }
    } catch (error) {
      const isDefinitiveRejection = [400, 401, 403, 404, 422].includes(Number(error.httpStatus));
      await prisma.$transaction(async (tx) => {
        const currentShipment = await tx.stockTransferShipment.findUnique({
          where: { id: prepared.shipment.id },
          include: { lines: true },
        });
        if (!currentShipment || currentShipment.status !== "BOOKING_PENDING") return;
        if (isDefinitiveRejection) {
          const currentTransfer = await loadTransfer(tx, transfer.id);
          await releaseNcmReservations(tx, currentTransfer, currentShipment, req.auth.accountId);
        }
        await tx.stockTransferShipment.update({
          where: { id: currentShipment.id },
          data: { status: isDefinitiveRejection ? "BOOKING_FAILED" : "BOOKING_UNKNOWN" },
        });
      }, { isolationLevel: "Serializable" });
      throw Object.assign(new Error(isDefinitiveRejection
        ? "NCM rejected the booking; no stock was dispatched. Correct the details or use manual booking."
        : "NCM booking outcome is uncertain. Dispatch is locked until an administrator reconciles the carrier booking."),
      {
        code: isDefinitiveRejection ? "NCM_BOOKING_REJECTED" : "NCM_BOOKING_UNKNOWN",
        statusCode: isDefinitiveRejection ? 502 : 202,
      });
    }

    const ncmOrderId = extractNcmOrderId(ncmResponse.data);
    if (!ncmOrderId) {
      await prisma.stockTransferShipment.update({
        where: { id: prepared.shipment.id, status: "BOOKING_PENDING" },
        data: { status: "BOOKING_UNKNOWN" },
      });
      throw fail("NCM returned no booking reference. An administrator must reconcile this booking before retrying.", "NCM_BOOKING_UNKNOWN", 202);
    }

    const finalized = await prisma.$transaction(async (tx) => {
      const shipment = await tx.stockTransferShipment.findUnique({
        where: { id: prepared.shipment.id },
        include: { lines: true },
      });
      const current = await loadTransfer(tx, transfer.id);
      if (!shipment || shipment.status !== "BOOKING_PENDING") {
        throw fail("NCM booking is recorded but needs administrator reconciliation.", "NCM_BOOKING_FINALIZATION_REQUIRED", 202);
      }
      const booked = await tx.stockTransferShipment.update({
        where: { id: shipment.id },
        data: {
          status: "BOOKED",
          ncmOrderId,
          externalReference: ncmOrderId,
          trackingNumber: clean(ncmResponse.data?.tracking_number || ncmResponse.data?.trackingNumber) || null,
          bookedAt: new Date(),
          freightCharge,
        },
        include: { lines: true },
      });
      await tx.stockTransferShipmentEvent.create({
        data: {
          shipmentId: shipment.id,
          eventKey: ncmShipmentEventKey(shipment.id, "BOOKING_CONFIRMED", ncmOrderId, ""),
          source: "NCM_BOOKING",
          eventType: "BOOKING_CONFIRMED",
          status: "BOOKED",
          payload: { orderId: ncmOrderId },
          occurredAt: booked.bookedAt,
        },
      });
      return booked;
    }, { isolationLevel: "Serializable" });
    return res.status(201).json({ success: true, shipment: finalized, replayed: false, codCharge: "0.00" });
  } catch (error) {
    return respondError(res, error, "bookNcmStockTransfer");
  }
};

const loadNcmShipmentForAction = async (req, { adminOnly = false } = {}) => {
  const shipment = await prisma.stockTransferShipment.findUnique({
    where: { id: req.params.shipmentId },
    include: { stockTransfer: { select: { manufacturerId: true, distributorId: true } } },
  });
  const isAdmin = req.adminId ||
    String(req.auth?.role || "").toUpperCase() === "ADMIN" ||
    req.auth?.roles?.includes("ADMIN");
  const isParticipant =
    (req.manufacturerId && shipment?.stockTransfer.manufacturerId === req.manufacturerId) ||
    (req.distributorId && shipment?.stockTransfer.distributorId === req.distributorId);
  if (
    !shipment ||
    shipment.bookingMode !== "NCM" ||
    (adminOnly ? !isAdmin : !isAdmin && !isParticipant)
  ) {
    throw fail("NCM shipment not found.", "SHIPMENT_NOT_FOUND", 404);
  }
  const ncmOrderId = normalizeNcmOrderId(shipment.ncmOrderId || shipment.externalReference);
  if (!ncmOrderId) {
    throw fail("This shipment has no confirmed NCM order ID to query.", "NCM_ORDER_ID_MISSING", 409);
  }
  return { shipment, ncmOrderId: Number(ncmOrderId) };
};

const parseNcmEventDate = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const ncmShipmentEventKey = (shipmentId, event, status, timestamp) => crypto
  .createHash("sha256")
  .update([shipmentId, event || "", status || "", timestamp || ""].join("|"))
  .digest("hex");

export const applyNcmStockTransferWebhook = async ({ payload, ncmId, source = "NCM_WEBHOOK" }) => {
  const orderId = String(ncmId || "").trim();
  if (!orderId) return false;
  const shipment = await prisma.stockTransferShipment.findFirst({
    where: {
      bookingMode: "NCM",
      OR: [{ ncmOrderId: orderId }, { externalReference: orderId }],
    },
    select: { id: true },
  });
  if (!shipment) return false;

  const event = String(payload.event || "NCM_STATUS_CHANGED").trim().slice(0, 191);
  const normalized = normalizeNcmStockTransferEvent(payload.status, payload.event);
  const status = normalized.status || null;
  const occurredAt = parseNcmEventDate(payload.timestamp);
  const eventKey = ncmShipmentEventKey(shipment.id, event, status, payload.timestamp || "");
  const occurredAtKey = eventKey;

  const webhookResult = await prisma.$transaction(async (tx) => {
    const current = await tx.stockTransferShipment.findUnique({
      where: { id: shipment.id },
      include: { lines: true },
    });
    if (!current || current.bookingMode !== "NCM") return null;

    const latestTimedEvent = await tx.stockTransferShipmentEvent.findFirst({
      where: {
        shipmentId: current.id,
        source: { in: ["NCM_WEBHOOK", "ADMIN_RECONCILIATION"] },
        occurredAt: { not: null },
      },
      orderBy: [{ occurredAt: "desc" }, { receivedAt: "desc" }],
      select: { occurredAt: true },
    });
    const isStaleEvent = isStaleNcmStockTransferEvent(latestTimedEvent?.occurredAt, occurredAt);

    const insertedEvent = await tx.stockTransferShipmentEvent.createMany({
      data: [{
        shipmentId: current.id,
        eventKey: occurredAtKey,
        source,
        eventType: event,
        status,
        payload: {
          orderId,
          status: payload.status || null,
          event: payload.event || null,
          timestamp: payload.timestamp || null,
        },
        occurredAt,
      }],
      skipDuplicates: true,
    });
    if (!insertedEvent.count) {
      return {
        shipmentId: current.id,
        shipmentStatus: current.status,
        ncmStatus: current.ncmStatus,
        duplicate: true,
        stockMovementApplied: false,
      };
    }

    let dispatchedAt = current.dispatchedAt;
    let shipmentStatus = current.status;
    let stockMovementApplied = false;
    if (!isStaleEvent && normalized.custodyConfirmed && ["BOOKED", "BOOKING_UNKNOWN"].includes(current.status)) {
      const transfer = await loadTransfer(tx, current.stockTransferId);
      if (!transfer) throw fail("Stock transfer not found for NCM pickup event.", "TRANSFER_NOT_FOUND", 404);
      const sourceLocation = await tx.inventoryLocation.findUnique({
        where: { id: transfer.sourceLocationId },
        select: {
          id: true,
          kind: true,
          inventoryOwner: true,
          manufacturerId: true,
          isActive: true,
        },
      });
      validateWebhookDispatchAuthorization({
        transfer,
        shipment: current,
        sourceLocation,
        custodyConfirmed: normalized.custodyConfirmed,
      });
      await dispatchShipmentStock(
        tx,
        transfer,
        current,
        transfer.lines,
        { id: "SYSTEM:NCM_WEBHOOK", role: "SYSTEM" },
        { releaseReservations: true },
      );
      dispatchedAt = new Date();
      shipmentStatus = "DISPATCHED";
      stockMovementApplied = true;
    }

    const shouldAdvanceStatus = !isStaleEvent &&
      shouldAdvanceNcmStockTransferStatus(current.ncmStatus || "", status || "");
    const latestEventAt = occurredAt && (
      !latestTimedEvent?.occurredAt || occurredAt > latestTimedEvent.occurredAt
    )
      ? occurredAt
      : latestTimedEvent?.occurredAt || current.ncmLastEventAt;
    const history = Array.isArray(current.ncmStatusHistory) ? current.ncmStatusHistory : [];
    const nextHistory = status
      ? [{
        status,
        addedAt: (occurredAt || new Date()).toISOString(),
      }, ...history]
        .sort((left, right) => {
          const leftTimestamp = Date.parse(left.addedAt || "");
          const rightTimestamp = Date.parse(right.addedAt || "");
          return (Number.isFinite(rightTimestamp) ? rightTimestamp : 0) -
            (Number.isFinite(leftTimestamp) ? leftTimestamp : 0);
        })
        .slice(0, 50)
      : history;

    const updated = await tx.stockTransferShipment.update({
      where: { id: current.id },
      data: {
        ...(shouldAdvanceStatus && status ? { ncmStatus: status } : {}),
        ...(status ? { ncmStatusHistory: nextHistory } : {}),
        ncmLastSyncedAt: new Date(),
        ncmLastEventAt: latestEventAt,
        ...(shipmentStatus !== current.status ? { status: shipmentStatus, dispatchedAt } : {}),
      },
      select: { id: true, status: true, ncmStatus: true },
    });
    if (!isStaleEvent && String(status || "").toLowerCase() === "delivered") {
      const transfer = await tx.stockTransfer.findUnique({
        where: { id: current.stockTransferId },
        select: { id: true, transferKind: true, manufacturerId: true, distributorId: true },
      });
      if (transfer) {
        const notifications = [
          createPortalNotificationForProfile(tx, {
            profileType: "distributor",
            profileId: transfer.distributorId,
            recipientRole: "DISTRIBUTOR",
            category: "STOCK_TRANSFER",
            title: "Stock transfer delivered",
            message: `NCM confirmed delivery for stock transfer ${transfer.id}. Record the receipt checklist.`,
            href: `/distributor/demand/${encodeURIComponent(transfer.id)}`,
            entityType: "StockTransferShipment",
            entityId: current.id,
            dedupeKey: `STOCK_TRANSFER_NCM_DELIVERED:${current.id}`,
          }),
        ];
        if (transfer.transferKind !== "ADMIN_TO_DISTRIBUTOR") {
          notifications.push(createPortalNotificationForProfile(tx, {
            profileType: "manufacturer",
            profileId: transfer.manufacturerId,
            recipientRole: "MANUFACTURER",
            category: "STOCK_TRANSFER",
            title: "Stock transfer delivered",
            message: `NCM confirmed delivery of stock transfer ${transfer.id} to the distributor.`,
            href: `/bulk-transfers/${encodeURIComponent(transfer.id)}`,
            entityType: "StockTransferShipment",
            entityId: current.id,
            dedupeKey: `STOCK_TRANSFER_NCM_DELIVERED:${current.id}:MANUFACTURER`,
          }));
        }
        await Promise.all(notifications);
      }
    }
    return {
      shipmentId: updated.id,
      shipmentStatus: updated.status,
      ncmStatus: updated.ncmStatus,
      duplicate: false,
      stale: isStaleEvent,
      stockMovementApplied,
    };
  }, { isolationLevel: "Serializable" });
  return webhookResult || false;
};

export const syncNcmStockTransferShipment = async (req, res) => {
  try {
    const { shipment, ncmOrderId } = await loadNcmShipmentForAction(req, { adminOnly: true });
    const [detailResult, statusResult] = await Promise.allSettled([
      getOrder(ncmOrderId),
      getOrderStatus(ncmOrderId),
    ]);
    const detailResponse = detailResult.status === "fulfilled" ? detailResult.value : null;
    const statusResponse = statusResult.status === "fulfilled" ? statusResult.value : null;
    if (!detailResponse && !statusResponse) {
      const detailError = detailResult.reason;
      throw Object.assign(new Error(getNcmErrorMessage(detailError || statusResult.reason)), {
        code: detailError?.code || statusResult.reason?.code || "NCM_STATUS_SYNC_FAILED",
        statusCode: 502,
      });
    }
    const ncmStatus = latestNcmStockTransferStatus(statusResponse, detailResponse);
    const ncmStatusHistory = normalizeNcmStockTransferStatusHistory(statusResponse);
    const detail = detailResponse?.data && !Array.isArray(detailResponse.data)
      ? detailResponse.data
      : {};
    const deliveryCharge = detail.delivery_charge === undefined || detail.delivery_charge === null
      ? null
      : Number(detail.delivery_charge);
    if (deliveryCharge !== null && (!Number.isFinite(deliveryCharge) || deliveryCharge < 0)) {
      throw fail("NCM returned an invalid delivery charge.", "NCM_INVALID_RATE", 502);
    }
    if (ncmStatus) {
      await applyNcmStockTransferWebhook({
        payload: {
          order_id: String(ncmOrderId),
          status: ncmStatus,
          event: ncmStatus,
          timestamp: ncmStatusHistory[0]?.addedAt || null,
        },
        ncmId: String(ncmOrderId),
        source: "ADMIN_RECONCILIATION",
      });
    }
    const current = await prisma.stockTransferShipment.findUnique({ where: { id: shipment.id } });
    if (!current) throw fail("NCM shipment not found.", "SHIPMENT_NOT_FOUND", 404);
    if (ncmStatusHistory.length) {
      const orderedHistory = [...ncmStatusHistory].reverse();
      for (const entry of orderedHistory) {
        await applyNcmStockTransferWebhook({
          payload: {
            order_id: String(ncmOrderId),
            status: entry.status,
            event: entry.status,
            timestamp: entry.addedAt,
          },
          ncmId: String(ncmOrderId),
          source: "ADMIN_RECONCILIATION",
        });
      }
    } else if (ncmStatus) {
      await applyNcmStockTransferWebhook({
        payload: {
          order_id: String(ncmOrderId),
          status: ncmStatus,
          event: ncmStatus,
          timestamp: null,
        },
        ncmId: String(ncmOrderId),
        source: "ADMIN_RECONCILIATION",
      });
    }
    const updated = await prisma.$transaction(async (tx) => {
      const currentShipment = await tx.stockTransferShipment.findUnique({
        where: { id: shipment.id },
        include: { stockTransfer: { select: { transferKind: true } } },
      });
      if (!currentShipment) throw fail("NCM shipment not found.", "SHIPMENT_NOT_FOUND", 404);
      const isAdminHubTransfer = currentShipment.stockTransfer?.transferKind === "ADMIN_TO_DISTRIBUTOR";
      const accrueConfirmedFreight = shouldAccrueAdminNcmTransferFreight({
        transferKind: currentShipment.stockTransfer?.transferKind,
        ncmStatus: currentShipment.ncmStatus,
        deliveryCharge,
      });
      const updateData = {
        ...(detail.payment_status ? { ncmPaymentStatus: String(detail.payment_status).slice(0, 64) } : {}),
        ...(detail.vendor_return === true && ["PENDING", "UNKNOWN"].includes(current.ncmReturnStatus)
          ? { ncmReturnStatus: "REQUESTED" }
          : {}),
        ncmLastSyncedAt: new Date(),
      };
      if (accrueConfirmedFreight) {
        await accrueAdminNcmTransferFreight(tx, {
          shipment: currentShipment,
          amount: deliveryCharge,
          actorId: req.auth?.accountId || "ADMIN",
        });
      } else if (!isAdminHubTransfer && deliveryCharge !== null) {
        updateData.freightCharge = new Prisma.Decimal(deliveryCharge)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      }
      return tx.stockTransferShipment.update({
        where: { id: shipment.id },
        data: updateData,
      });
    }, { isolationLevel: "Serializable" });
    const warnings = [];
    if (!detailResponse) warnings.push("NCM order detail could not be refreshed; status reconciliation continued.");
    if (!statusResponse) warnings.push("NCM status history could not be refreshed; saved order data was retained.");
    return res.json({
      success: true,
      shipment: updated,
      ...(warnings.length ? { warnings } : {}),
      carrierSync: {
        detailRefreshed: Boolean(detailResponse),
        statusRefreshed: Boolean(statusResponse),
      },
    });
  } catch (error) {
    if ([
      "NCM_ORDER_ID_MISSING",
      "SHIPMENT_NOT_FOUND",
      "NCM_INVALID_RATE",
      "NCM_FREIGHT_RECONCILIATION_REQUIRED",
      "NCM_FREIGHT_ACCOUNTING_FAILED",
    ].includes(error.code)) {
      return respondError(res, error, "syncNcmStockTransferShipment");
    }
    console.error("syncNcmStockTransferShipment error:", error);
    return res.status(502).json({
      success: false,
      message: "NCM tracking could not be refreshed. The last saved carrier status has been kept.",
      code: error.code || "NCM_STATUS_SYNC_FAILED",
    });
  }
};

export const requestNcmStockTransferReturn = async (req, res) => {
  let shipment;
  try {
    const loaded = await loadNcmShipmentForAction(req);
    shipment = loaded.shipment;
    if (!req.manufacturerId || shipment.stockTransfer.manufacturerId !== req.manufacturerId) {
      throw fail("Only the manufacturer that booked this shipment can request an NCM return.", "NCM_RETURN_FORBIDDEN", 403);
    }
    const reason = clean(req.body?.reason);
    if (!reason || reason.length > 2000) throw fail("Provide an NCM return reason no longer than 2000 characters.");
    if (["REQUESTED", "PENDING", "UNKNOWN"].includes(shipment.ncmReturnStatus)) {
      if (shipment.ncmReturnStatus === "REQUESTED") return res.json({ success: true, shipment, replayed: true });
      throw fail("The NCM return request is unresolved. Refresh tracking before trying again.", "NCM_RETURN_UNRESOLVED", 409);
    }
    const claim = await prisma.stockTransferShipment.updateMany({
      where: { id: shipment.id, ncmReturnStatus: shipment.ncmReturnStatus },
      data: {
        ncmReturnStatus: "PENDING",
        ncmReturnReason: reason,
        ncmReturnRequestedAt: new Date(),
      },
    });
    if (claim.count !== 1) throw fail("The NCM return state changed; refresh the shipment and retry.", "NCM_RETURN_CONFLICT", 409);

    let response;
    try {
      response = await requestOrderReturnOnce({
        pk: loaded.ncmOrderId,
        comment: reason,
      });
    } catch (error) {
      const isDefinitiveRejection = [400, 401, 403, 404, 422].includes(Number(error.httpStatus));
      await prisma.stockTransferShipment.update({
        where: { id: shipment.id, ncmReturnStatus: "PENDING" },
        data: { ncmReturnStatus: isDefinitiveRejection ? "FAILED" : "UNKNOWN" },
      });
      throw Object.assign(
        new Error(isDefinitiveRejection
          ? "NCM rejected the return request. Correct the details or contact the carrier."
          : "NCM return outcome is uncertain. Refresh tracking before retrying."),
        { code: isDefinitiveRejection ? "NCM_RETURN_REJECTED" : "NCM_RETURN_UNKNOWN", statusCode: 502 },
      );
    }

    const rejection = getNcmResponseRejection(response.data);
    if (rejection) {
      await prisma.stockTransferShipment.update({
        where: { id: shipment.id, ncmReturnStatus: "PENDING" },
        data: { ncmReturnStatus: "FAILED" },
      });
      throw fail(`NCM rejected the return request: ${rejection}`, "NCM_RETURN_REJECTED", 502);
    }
    if (response.data?.vendor_return !== true) {
      await prisma.stockTransferShipment.update({
        where: { id: shipment.id, ncmReturnStatus: "PENDING" },
        data: { ncmReturnStatus: "UNKNOWN" },
      });
      throw fail("NCM did not confirm the return request. Refresh carrier status before retrying.", "NCM_RETURN_UNKNOWN", 202);
    }
    const updated = await prisma.stockTransferShipment.update({
      where: { id: shipment.id, ncmReturnStatus: "PENDING" },
      data: { ncmReturnStatus: "REQUESTED" },
    });
    return res.status(201).json({ success: true, shipment: updated, replayed: false });
  } catch (error) {
    return respondError(res, error, "requestNcmStockTransferReturn");
  }
};

export const deliverStockTransferToOwnStore = async (req, res) => {
  try {
    const idempotencyKey = requestKeyFor(req);
    if (!idempotencyKey || idempotencyKey.length > 140) {
      throw fail("Provide a valid Idempotency-Key for own-store delivery.");
    }
    const outcome = await prisma.$transaction(async (tx) => {
      const transfer = await loadTransfer(tx, req.params.id);
      if (!transfer || transfer.manufacturerId !== req.manufacturerId) {
        throw fail("Stock transfer not found.", "TRANSFER_NOT_FOUND", 404);
      }
      if (!(await isOwnStoreTransfer(tx, transfer))) {
        throw fail("Own-store delivery is available only when the manufacturer and distributor profiles belong to the same account.", "NOT_OWN_STORE_TRANSFER", 409);
      }
      await ensureActiveDistributor(tx, transfer.distributorId);
      assertPreparationComplete(transfer);
      const requestedLines = normalizeDispatchRequestLines(req.body?.lines, transfer.lines);
      const bookingIdempotencyKey = `${transfer.id}:self-store:${idempotencyKey}`;
      const requestHash = buildShipmentRequestHash(shipmentHashPayload({
        bookingMode: "SELF_STORE",
        deliveryPartner: "Own distributor store",
        trackingNumber: null,
        externalReference: null,
        freightCharge: new Prisma.Decimal(0),
        weight: null,
        lines: requestedLines,
      }));
      const existing = await tx.stockTransferShipment.findUnique({
        where: { bookingIdempotencyKey },
      });
      if (existing) {
        if (existing.bookingRequestHash !== requestHash) {
          throw fail("The own-store idempotency key was used for different shipment details.", "IDEMPOTENCY_CONFLICT", 409);
        }
        return { shipment: existing, replayed: true };
      }
      if (!["APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(transfer.status)) {
        throw fail("This transfer is not available for own-store delivery.", "TRANSFER_STATE_CONFLICT", 409);
      }
      assertDispatchAvailability(requestedLines);
      const shipment = await createTransferShipment(tx, transfer, {
        lines: requestedLines,
        bookingMode: "SELF_STORE",
        bookingIdempotencyKey,
        bookingRequestHash: requestHash,
        deliveryPartner: "Own distributor store",
        freightCharge: new Prisma.Decimal(0),
        initialStatus: "DELIVERED",
      });
      const actor = actorFor(req);
      const transitLocation = await dispatchShipmentStock(tx, transfer, shipment, transfer.lines, actor);
      const receiptNotes = "Delivered directly to the manufacturer's own distributor store.";
      const receiptLines = shipment.lines.map((line) => ({
        shipmentLineId: line.id,
        goodQuantity: line.quantity,
        damagedQuantity: 0,
        missingQuantity: 0,
        damageType: null,
        evidence: null,
        note: null,
      }));
      const receiptRequestHash = buildReceiptRequestHash({ notes: receiptNotes, lines: receiptLines });
      const receipt = await tx.stockTransferReceipt.create({
        data: {
          shipmentId: shipment.id,
          idempotencyKey: `${shipment.id}:self-store-receipt`,
          requestHash: receiptRequestHash,
          status: "CONFIRMED",
          receivedBy: req.auth.accountId,
          notes: receiptNotes,
          lines: {
            create: receiptLines.map(({ shipmentLineId, goodQuantity }) => ({ shipmentLineId, goodQuantity })),
          },
        },
      });
      for (const line of shipment.lines) {
        const transferLine = transfer.lines.find((item) => item.id === line.stockTransferLineId);
        if (!transferLine) throw fail("A shipment line no longer belongs to this stock transfer.", "TRANSFER_LINE_NOT_FOUND", 409);
        await receiveCostedTransferStock(tx, {
          shipmentLine: line,
          inventorySkuId: transferLine.inventorySkuId,
          sourceLocationId: transitLocation.id,
          destinationLocationId: transfer.destinationLocationId,
          goodQuantity: line.quantity,
          receiptId: receipt.id,
          idempotencyPrefix: `stock-transfer:${receipt.id}:${line.id}:own-store`,
          actorId: actor.id,
          actorRole: actor.role,
          reason: "Accepted-good units delivered directly to the manufacturer's own distributor store.",
        });
      }
      const productIds = [...new Set(transfer.lines
        .filter((line) => requestedLines.some((requested) => requested.stockTransferLineId === line.id))
        .map((line) => line.inventorySku.productId))];
      await Promise.all(productIds.map((productId) =>
        syncProductStock(productId, { client: tx, throwOnError: true })
      ));
      await tx.stockTransferShipment.update({
        where: { id: shipment.id },
        data: {
          status: "DELIVERED",
          freightCharge: new Prisma.Decimal(0),
          freightSettlementStatus: "NOT_APPLICABLE",
          dispatchedAt: new Date(),
          deliveredAt: new Date(),
        },
      });
      const updatedTransfer = await tx.stockTransfer.findUnique({
        where: { id: transfer.id },
        include: {
          lines: { include: { shipmentLines: { include: { receiptLines: true } } } },
        },
      });
      const status = deriveTransferStatus({
        lines: updatedTransfer.lines,
        shipmentLines: completedLineQuantities(updatedTransfer),
      });
      await tx.stockTransfer.update({
        where: { id: transfer.id },
        data: {
          status,
          ...(["RECEIVED", "DISCREPANCY"].includes(status) ? { completedAt: new Date() } : {}),
        },
      });
      return {
        shipment: await tx.stockTransferShipment.findUnique({
          where: { id: shipment.id },
          include: { lines: true, receipts: { include: { lines: true } } },
        }),
        replayed: false,
        transferStatus: status,
      };
    }, { isolationLevel: "Serializable" });
    return res.status(outcome.replayed ? 200 : 201).json({ success: true, ...outcome, freightCharge: "0.00" });
  } catch (error) {
    return respondError(res, error, "deliverStockTransferToOwnStore");
  }
};

export const dispatchStockTransferRequest = async (req, res) => {
  try {
    const method = clean(req.body?.deliveryMethod || req.body?.method).toUpperCase().replace(/[\s-]+/g, "_");
    if (method === "SELF_STORE") {
      return deliverStockTransferToOwnStore(req, res);
    }
    if (["NCM", "NEPAL_CAN_MOVE"].includes(method)) {
      return bookNcmStockTransfer(req, res);
    }
    if (!["LOCAL", "LOCAL_LOGISTICS"].includes(method)) {
      throw fail("Delivery method must be NCM or LOCAL_LOGISTICS.");
    }
    const freightCharge = normalizeFreightCharge(req.body?.freightCharge);
    if (!freightCharge?.greaterThan(0)) {
      throw fail("Local logistics requires a positive manufacturer-paid freight charge.");
    }
    req.body = {
      ...req.body,
      deliveryPartner: clean(req.body?.deliveryPartner) || "Local Logistics",
      freightCharge: freightCharge.toFixed(2),
    };
    return dispatchManualStockTransfer(req, res);
  } catch (error) {
    return respondError(res, error, "dispatchStockTransferRequest");
  }
};

export const resolveNcmShipmentBooking = async (req, res) => {
  const outcome = clean(req.body?.outcome).toUpperCase();
  if (!["BOOKED", "NOT_BOOKED"].includes(outcome)) {
    return res.status(400).json({ success: false, message: "Outcome must be BOOKED or NOT_BOOKED." });
  }
  try {
    const shipment = await prisma.$transaction(async (tx) => {
      const currentShipment = await tx.stockTransferShipment.findUnique({
        where: { id: req.params.shipmentId },
        include: { lines: true },
      });
      const isUnresolvedBooking = ["BOOKING_PENDING", "BOOKING_UNKNOWN"].includes(currentShipment?.status);
      const canRepairMissingReference = ["BOOKED", "DISPATCHED", "PARTIALLY_RECEIVED", "DELIVERED", "DISCREPANCY"].includes(currentShipment?.status)
        && !normalizeNcmOrderId(currentShipment.ncmOrderId || currentShipment.externalReference);
      const pendingTooRecently = currentShipment?.status === "BOOKING_PENDING"
        && Date.now() - currentShipment.createdAt.getTime() < 5 * 60 * 1000;
      if (
        !currentShipment ||
        currentShipment.bookingMode !== "NCM" ||
        (!isUnresolvedBooking && !(outcome === "BOOKED" && canRepairMissingReference)) ||
        pendingTooRecently
      ) {
        throw fail("Only an unresolved NCM booking or a dispatched/received NCM shipment missing its carrier ID can be reconciled.", "SHIPMENT_STATE_CONFLICT", 409);
      }
      const transfer = await loadTransfer(tx, currentShipment.stockTransferId);
      if (!transfer) throw fail("Stock transfer not found.", "TRANSFER_NOT_FOUND", 404);
      if (outcome === "NOT_BOOKED" && !isUnresolvedBooking) {
        throw fail("A dispatched shipment cannot be marked as not booked.", "SHIPMENT_STATE_CONFLICT", 409);
      }
      if (outcome === "NOT_BOOKED") {
        await releaseNcmReservations(tx, transfer, currentShipment, req.auth.accountId);
        return tx.stockTransferShipment.update({
          where: { id: currentShipment.id },
          data: { status: "BOOKING_FAILED" },
          include: { lines: true },
        });
      }
      const ncmOrderId = normalizeNcmOrderId(req.body?.externalReference);
      if (!ncmOrderId) throw fail("Provide the numeric NCM order ID confirmed in the carrier portal.");
      const conflictingShipment = await tx.stockTransferShipment.findFirst({
        where: { ncmOrderId, id: { not: currentShipment.id } },
        select: { id: true },
      });
      if (conflictingShipment) {
        throw fail("That NCM order ID is already linked to another shipment.", "NCM_ORDER_ID_CONFLICT", 409);
      }
      const booked = await tx.stockTransferShipment.update({
        where: { id: currentShipment.id },
        data: {
          ...(isUnresolvedBooking ? { status: "BOOKED" } : {}),
          ncmOrderId,
          externalReference: ncmOrderId,
          trackingNumber: clean(req.body?.trackingNumber) || currentShipment.trackingNumber,
          freightCharge: normalizeFreightCharge(req.body?.freightCharge) ?? currentShipment.freightCharge,
          bookedAt: currentShipment.bookedAt || new Date(),
        },
        include: { lines: true },
      });
      if (isUnresolvedBooking) {
        await tx.stockTransferShipmentEvent.create({
          data: {
            shipmentId: currentShipment.id,
            eventKey: ncmShipmentEventKey(currentShipment.id, "BOOKING_CONFIRMED", ncmOrderId, ""),
            source: "ADMIN_RECONCILIATION",
            eventType: "BOOKING_CONFIRMED",
            status: "BOOKED",
            payload: { orderId: ncmOrderId },
            occurredAt: booked.bookedAt,
          },
        });
      }
      return booked;
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, shipment });
  } catch (error) {
    return respondError(res, error, "resolveNcmShipmentBooking");
  }
};

export const receiveStockTransferForRequest = async (req, res) => {
  try {
    const transfer = await prisma.stockTransfer.findUnique({
      where: { id: req.params.id },
      include: {
        shipments: {
          where: { status: { in: ["DISPATCHED", "PARTIALLY_RECEIVED"] } },
          include: {
            lines: {
              include: {
                stockTransferLine: { include: { inventorySku: true } },
                receiptLines: true,
              },
            },
          },
        },
      },
    });
    if (!transfer || transfer.distributorId !== req.distributorId) {
      throw fail("Stock request not found for this distributor.", "TRANSFER_NOT_FOUND", 404);
    }
    const pendingShipments = transfer.shipments.map((shipment) => ({
      ...shipment,
      lines: shipment.lines.map((line) => ({
        ...line,
        remainingQuantity: line.quantity - line.receiptLines.reduce(
          (total, receiptLine) => total + receiptLine.goodQuantity + receiptLine.damagedQuantity + receiptLine.missingQuantity,
          0,
        ),
      })).filter((line) => line.remainingQuantity > 0),
    })).filter((shipment) => shipment.lines.length > 0);
    const shipment = req.body?.shipmentId
      ? pendingShipments.find((candidate) => candidate.id === String(req.body.shipmentId))
      : pendingShipments.length === 1 ? pendingShipments[0] : null;
    if (!shipment) {
      if (pendingShipments.length > 1 && !req.body?.shipmentId) {
        throw fail("This stock request has multiple dispatched shipments; provide shipmentId from the transfer details.", "SHIPMENT_ID_REQUIRED", 409);
      }
      throw fail("No dispatched shipment awaiting receipt was found for this stock request.", "SHIPMENT_NOT_FOUND", 404);
    }
    const checklist = normalizeDistributorInboundChecklist(
      req.body?.checklist || req.body,
      shipment.lines,
    );
    req.params.shipmentId = shipment.id;
    req.body = {
      ...req.body,
      lines: checklist.lines,
      notes: [
        String(req.body?.notes || "").trim(),
        `Overall quality check passed.${checklist.qualityNotes ? ` ${checklist.qualityNotes}` : ""}`,
      ].filter(Boolean).join("\n"),
    };
    return receiveStockTransferShipment(req, res);
  } catch (error) {
    return respondError(res, error, "receiveStockTransferForRequest");
  }
};

export const receiveStockTransferShipment = async (req, res) => {
  try {
    const idempotencyKey = requestKeyFor(req);
    if (!idempotencyKey || idempotencyKey.length > 140) throw fail("Provide a valid Idempotency-Key for this receipt.");
    const notes = clean(req.body?.notes);
    if (notes.length > 4000) throw fail("Receipt notes cannot exceed 4000 characters.");
    const outcome = await prisma.$transaction(async (tx) => {
      const shipment = await tx.stockTransferShipment.findUnique({
        where: { id: req.params.shipmentId },
        include: {
          stockTransfer: {
            include: {
              manufacturer: { select: { id: true, name: true } },
              distributor: { select: { id: true, name: true } },
              lines: true,
            },
          },
          lines: {
            include: {
              stockTransferLine: {
                include: {
                  inventorySku: {
                    include: { product: { select: { costPrice: true } } },
                  },
                },
              },
              receiptLines: true,
            },
          },
        },
      });
      if (!shipment || shipment.stockTransfer.distributorId !== req.distributorId) {
        throw fail("Shipment not found for this distributor.", "SHIPMENT_NOT_FOUND", 404);
      }
      await ensureActiveDistributor(tx, req.distributorId);
      const idempotencyKeyFull = `${shipment.id}:receipt:${idempotencyKey}`;
      const normalizedForHash = normalizeShipmentReceiptLines(req.body?.lines, shipment.lines.map((line) => ({
        id: line.id,
        remainingQuantity: line.quantity,
      })));
      const requestHash = buildReceiptRequestHash({ notes, lines: normalizedForHash });
      const existing = await tx.stockTransferReceipt.findUnique({ where: { idempotencyKey: idempotencyKeyFull } });
      if (existing) {
        evaluateStockTransferReceiptReplay({
          existingReceiptIdentity: existing.idempotencyKey,
          existingRequestHash: existing.requestHash,
          receiptIdentity: idempotencyKeyFull,
          requestHash,
        });
        return { receipt: existing, replayed: true };
      }
      if (!["DISPATCHED", "PARTIALLY_RECEIVED"].includes(shipment.status)) {
        throw fail("Only dispatched shipments awaiting receipt can be received.", "SHIPMENT_STATE_CONFLICT", 409);
      }
      const receiptLines = normalizeShipmentReceiptLines(req.body?.lines, shipment.lines.map((line) => {
        const previouslyAccounted = line.receiptLines.reduce(
          (sum, receiptLine) => sum + receiptLine.goodQuantity + receiptLine.damagedQuantity + receiptLine.missingQuantity,
          0,
        );
        return { id: line.id, remainingQuantity: line.quantity - previouslyAccounted };
      }));
      evaluateStockTransferReceiptReplay({
        existingReceiptIdentity: null,
        existingRequestHash: null,
        receiptIdentity: idempotencyKeyFull,
        requestHash,
      });

      const destinationLocation = await tx.inventoryLocation.findUnique({
        where: { id: shipment.stockTransfer.destinationLocationId },
      });
      const transitLocation = await ensureInventoryLocation(tx, {
        kind: "IN_TRANSIT",
        referenceId: shipment.id,
        name: `Transfer ${shipment.stockTransferId.slice(-8)} shipment`,
      });
      for (const receiptLine of receiptLines) {
        const shipmentLine = shipment.lines.find((line) => line.id === receiptLine.shipmentLineId);
        if (!shipmentLine) throw fail("Receipt line lost its shipment reference.", "SHIPMENT_LINE_NOT_FOUND", 409);
        const transferLine = shipmentLine.stockTransferLine;
        const previouslyAccounted = shipmentLine.receiptLines.reduce(
          (sum, priorReceiptLine) => sum + priorReceiptLine.goodQuantity + priorReceiptLine.damagedQuantity + priorReceiptLine.missingQuantity,
          0,
        );
        const dispatchEntry = await tx.inventoryLedgerEntry.findFirst({
          where: {
            movementType: "TRANSFER_DISPATCH",
            inventoryOwner: "PLATFORM",
            referenceType: "STOCK_TRANSFER",
            referenceId: shipment.stockTransferId,
            inventorySkuId: transferLine.inventorySkuId,
            idempotencyKey: `stock-transfer:${shipment.id}:dispatch:${transferLine.inventorySkuId}`,
          },
          select: {
            inventoryOwner: true,
            referenceType: true,
            referenceId: true,
            idempotencyKey: true,
            inventorySkuId: true,
            quantity: true,
            sourceLocationId: true,
            destinationLocationId: true,
          },
        });
        evaluateTransferReceiptEligibility({
          transfer: shipment.stockTransfer,
          shipment,
          shipmentLine,
          transferLine,
          dispatchEvidence: dispatchEntry ? {
            exists: true,
            shipmentId: shipment.id,
            shipmentLineId: shipmentLine.id,
            inventorySkuId: transferLine.inventorySkuId,
            movementType: "TRANSFER_DISPATCH",
            inventoryOwner: dispatchEntry.inventoryOwner,
            referenceType: dispatchEntry.referenceType,
            referenceId: dispatchEntry.referenceId,
            idempotencyKey: dispatchEntry.idempotencyKey,
            quantity: dispatchEntry.quantity,
            sourceLocationId: dispatchEntry.sourceLocationId,
            destinationLocationId: dispatchEntry.destinationLocationId,
          } : null,
          transitLocationId: transitLocation.id,
          previouslyReceivedQuantity: previouslyAccounted,
          proposedReceipt: {
            acceptedQuantity: receiptLine.goodQuantity,
            damagedQuantity: receiptLine.damagedQuantity,
            missingQuantity: receiptLine.missingQuantity,
            rejectedQuantity: 0,
            excessQuantity: 0,
            putAwayQuantity: receiptLine.putAwayQuantity,
          },
          destinationLocation,
          destinationLocationAuthorized: Boolean(
            destinationLocation
            && destinationLocation.kind === "DISTRIBUTOR"
            && destinationLocation.inventoryOwner === "PLATFORM"
            && destinationLocation.distributorId === req.distributorId
            && destinationLocation.id === shipment.stockTransfer.destinationLocationId
          ),
        });
      }
      const hasDiscrepancy = receiptLines.some((line) => line.damagedQuantity || line.missingQuantity);
      const receivedAt = new Date();
      const receipt = await tx.stockTransferReceipt.create({
        data: {
          shipmentId: shipment.id,
          idempotencyKey: idempotencyKeyFull,
          requestHash,
          status: hasDiscrepancy ? "DISPUTED" : "CONFIRMED",
          receivedBy: req.auth.accountId,
          receivedAt,
          notes: notes || null,
          lines: {
            create: receiptLines.map((line) => ({
              ...line,
              putAwayConfirmedAt: line.putAwayQuantity > 0 ? receivedAt : null,
              evidence: line.evidence === null ? Prisma.DbNull : line.evidence,
            })),
          },
        },
        include: { lines: true },
      });
      const damageLocation = await ensureInventoryLocation(tx, {
        kind: "DAMAGED",
        distributorId: req.distributorId,
        name: `Damaged stock ${shipment.stockTransfer.distributor.name}`,
      });
      const lostLocation = await ensureInventoryLocation(tx, {
        kind: "LOST",
        distributorId: req.distributorId,
        name: `Lost stock ${shipment.stockTransfer.distributor.name}`,
      });
      let adminHubMissingLoss = new Prisma.Decimal(0);
      for (const receiptLine of receipt.lines) {
        const shipmentLine = shipment.lines.find((line) => line.id === receiptLine.shipmentLineId);
        if (!shipmentLine) throw fail("Receipt line lost its shipment reference.", "SHIPMENT_LINE_NOT_FOUND", 409);
        const inventorySkuId = shipmentLine.stockTransferLine.inventorySkuId;
        const previouslyAccountedQuantity = shipmentLine.receiptLines.reduce((sum, priorReceiptLine) =>
          sum + priorReceiptLine.goodQuantity + priorReceiptLine.damagedQuantity + priorReceiptLine.missingQuantity, 0);
        const isAdminHubTransfer = shipment.stockTransfer.transferKind === "ADMIN_TO_DISTRIBUTOR";
        const receiptCost = await receiveTransferReceiptMovements(tx, {
          shipmentLine,
          inventorySkuId,
          sourceLocationId: transitLocation.id,
          destinationLocations: {
            good: shipment.stockTransfer.destinationLocationId,
            damaged: damageLocation.id,
            missing: lostLocation.id,
          },
          receiptId: receipt.id,
          quantities: {
            good: receiptLine.goodQuantity,
            damaged: receiptLine.damagedQuantity,
            missing: receiptLine.missingQuantity,
          },
          previouslyAccountedQuantity,
          actorId: req.auth.accountId,
          actorRole: "DISTRIBUTOR",
          computeMissingCost: isAdminHubTransfer && receiptLine.missingQuantity > 0,
          fallbackUnitCost: shipmentLine.stockTransferLine.inventorySku.product?.costPrice || 0,
        });
        if (isAdminHubTransfer && receiptLine.missingQuantity > 0) {
          adminHubMissingLoss = adminHubMissingLoss.plus(receiptCost.missingCost);
        }
        const transferLine = shipmentLine.stockTransferLine;
        if (receiptLine.damagedQuantity) {
          await tx.inventoryDiscrepancy.create({
            data: {
              stockTransferId: shipment.stockTransferId,
              shipmentId: shipment.id,
              receiptId: receipt.id,
              distributorId: req.distributorId,
              inventoryLocationId: damageLocation.id,
              inventorySkuId,
              discrepancyType: receiptLine.damageType,
              custodyStage: "DISTRIBUTOR_RECEIPT",
              quantity: receiptLine.damagedQuantity,
              reportedBy: req.auth.accountId,
              reportedByRole: "DISTRIBUTOR",
              evidence: receiptLine.evidence === null ? Prisma.DbNull : receiptLine.evidence,
              details: receiptLine.note,
            },
          });
        }
        if (receiptLine.missingQuantity) {
          await tx.inventoryDiscrepancy.create({
            data: {
              stockTransferId: shipment.stockTransferId,
              shipmentId: shipment.id,
              receiptId: receipt.id,
              distributorId: req.distributorId,
              inventoryLocationId: lostLocation.id,
              inventorySkuId,
              discrepancyType: "MISSING",
              custodyStage: "IN_TRANSIT",
              quantity: receiptLine.missingQuantity,
              reportedBy: req.auth.accountId,
              reportedByRole: "DISTRIBUTOR",
              evidence: receiptLine.evidence === null ? Prisma.DbNull : receiptLine.evidence,
              ...(shipment.stockTransfer.transferKind === "ADMIN_TO_DISTRIBUTOR"
                ? { platformLossAmount: receiptCost.missingCost }
                : {}),
              details: receiptLine.note,
            },
          });
        }
        if (!transferLine) throw fail("Receipt line lost its transfer reference.", "TRANSFER_LINE_NOT_FOUND", 409);
      }
      if (adminHubMissingLoss.greaterThan(0)) {
        await postJournalEntry({
          transactionDate: receipt.receivedAt,
          sourceType: "ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS",
          sourceId: receipt.id,
          idempotencyKey: `ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS:${receipt.id}`,
          referenceNumber: receipt.id.slice(-12),
          description: `Write off Admin Hub stock reported missing on transfer ${shipment.stockTransferId}.`,
          createdBy: req.auth.accountId,
          lines: [
            {
              accountCode: "5500",
              debit: adminHubMissingLoss,
              credit: 0,
              description: "Admin Hub stock loss reported at distributor receipt.",
            },
            {
              mappingKey: "INVENTORY",
              debit: 0,
              credit: adminHubMissingLoss,
              description: "Remove missing goods from Admin Hub inventory asset.",
            },
          ],
          client: tx,
        });
      }
      const receivedProductIds = new Set(shipment.lines.map((line) =>
        line.stockTransferLine.inventorySku.productId
      ));
      await Promise.all([...receivedProductIds].map((productId) =>
        syncProductStock(productId, { client: tx, throwOnError: true })
      ));
      const updatedShipmentLines = await tx.stockTransferShipmentLine.findMany({
        where: { shipmentId: shipment.id },
        include: { receiptLines: true },
      });
      const shipmentComplete = updatedShipmentLines.every((line) =>
        line.receiptLines.reduce((sum, receiptLine) =>
          sum + receiptLine.goodQuantity + receiptLine.damagedQuantity + receiptLine.missingQuantity, 0
        ) === line.quantity
      );
      const shipmentHasDiscrepancy = updatedShipmentLines.some((line) =>
        line.receiptLines.some((receiptLine) => receiptLine.damagedQuantity || receiptLine.missingQuantity)
      );
      await tx.stockTransferShipment.update({
        where: { id: shipment.id },
        data: {
          status: shipmentComplete ? (shipmentHasDiscrepancy ? "DISCREPANCY" : "DELIVERED") : "PARTIALLY_RECEIVED",
          ...(shipmentComplete ? { deliveredAt: new Date() } : {}),
        },
      });
      const currentTransfer = await tx.stockTransfer.findUnique({
        where: { id: shipment.stockTransferId },
        include: {
          lines: { include: { shipmentLines: { include: { receiptLines: true } } } },
        },
      });
      const transferStatus = deriveTransferStatus({
        lines: currentTransfer.lines,
        shipmentLines: completedLineQuantities(currentTransfer),
      });
      await tx.stockTransfer.update({
        where: { id: currentTransfer.id },
        data: {
          status: transferStatus,
          ...(["RECEIVED", "DISCREPANCY"].includes(transferStatus) ? { completedAt: new Date() } : {}),
        },
      });
      if (transferStatus === "RECEIVED") {
        await tx.manufacturerDamageClaim.updateMany({
          where: {
            replacementStockTransferId: currentTransfer.id,
            status: "REPLACEMENT_APPROVED",
          },
          data: {
            status: "CLOSED",
            closedAt: new Date(),
          },
        });
      }
      if (shipment.stockTransfer.manufacturerId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "manufacturer",
          profileId: shipment.stockTransfer.manufacturerId,
          recipientRole: "MANUFACTURER",
          category: hasDiscrepancy ? "INVENTORY_DISCREPANCY" : "STOCK_TRANSFER",
          title: hasDiscrepancy ? "Distributor reported a stock discrepancy" : "Distributor confirmed stock receipt",
          message: hasDiscrepancy
            ? `The receipt for stock transfer ${shipment.stockTransferId} includes damaged or missing units.`
            : `The distributor recorded receipt of stock transfer ${shipment.stockTransferId}.`,
          href: `/bulk-transfers/${encodeURIComponent(shipment.stockTransferId)}`,
          entityType: hasDiscrepancy ? "InventoryDiscrepancy" : "StockTransferReceipt",
          entityId: receipt.id,
          dedupeKey: `STOCK_TRANSFER_RECEIPT:${receipt.id}:MANUFACTURER`,
        });
      }
      if (hasDiscrepancy) {
        await createAdminPortalNotifications(tx, {
          category: "INVENTORY_DISCREPANCY",
          title: "Stock transfer receipt needs review",
          message: `The distributor reported damaged or missing units on stock transfer ${shipment.stockTransferId}.`,
          href: `/stock-transfers/${encodeURIComponent(shipment.stockTransferId)}`,
          entityType: "InventoryDiscrepancy",
          entityId: receipt.id,
          dedupeKey: `STOCK_TRANSFER_DISCREPANCY:${receipt.id}`,
        });
      }
      return { receipt, replayed: false, shipmentStatus: shipmentComplete ? (shipmentHasDiscrepancy ? "DISCREPANCY" : "DELIVERED") : "PARTIALLY_RECEIVED", transferStatus };
    }, { isolationLevel: "Serializable" });
    return res.status(outcome.replayed ? 200 : 201).json({ success: true, ...outcome });
  } catch (error) {
    return respondError(res, error, "receiveStockTransferShipment");
  }
};

export const correctStockTransferReceipt = async (req, res) => {
  try {
    const clientKey = requestKeyFor(req);
    if (!clientKey || clientKey.length > 140) {
      throw fail("Provide a valid Idempotency-Key for this receipt correction.");
    }
    const reason = clean(req.body?.reason);
    if (reason.length < 3 || reason.length > 2000) {
      throw fail("Correction reason must be between 3 and 2000 characters.");
    }
    if (!Array.isArray(req.body?.lines) || req.body.lines.length < 1) {
      throw fail("At least one corrected receipt line is required.");
    }
    const evidenceInput = req.body?.evidence;
    if (evidenceInput !== undefined && evidenceInput !== null && !Array.isArray(evidenceInput)) {
      throw fail("Correction evidence must be an array of HTTP(S) URLs.");
    }
    const evidence = (evidenceInput || []).map((value) => String(value || "").trim());
    if (evidence.length > 10 || evidence.some((value) => value.length > 2048 || !/^https?:\/\/\S+$/i.test(value))) {
      throw fail("Correction evidence must contain up to 10 valid HTTP(S) URLs.");
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const original = await tx.stockTransferReceipt.findUnique({
        where: { id: req.params.receiptId },
        include: {
          lines: {
            include: {
              shipmentLine: {
                include: {
                  stockTransferLine: { include: { inventorySku: { include: { product: { select: { id: true, costPrice: true } } } } } },
                  receiptLines: true,
                },
              },
            },
          },
          shipment: {
            include: {
              stockTransfer: {
                include: {
                  distributor: { select: { id: true, name: true } },
                  lines: true,
                },
              },
              lines: {
                include: {
                  stockTransferLine: true,
                  receiptLines: true,
                },
              },
            },
          },
        },
      });
      if (!original || original.shipmentId !== req.params.shipmentId || original.id !== req.params.receiptId) {
        throw fail("Stock-transfer receipt not found.", "STOCK_TRANSFER_RECEIPT_NOT_FOUND", 404);
      }
      const correctionKey = `${req.params.shipmentId}:receipt-correction:${original.id}:${clientKey}`;
      const submittedLines = req.body.lines.map((line) => ({
        shipmentLineId: String(line?.shipmentLineId || "").trim(),
        goodQuantity: normalizeReceiptWholeNumber(line?.goodQuantity ?? 0, "Corrected accepted quantity"),
        damagedQuantity: normalizeReceiptWholeNumber(line?.damagedQuantity ?? 0, "Corrected damaged quantity"),
        missingQuantity: normalizeReceiptWholeNumber(line?.missingQuantity ?? 0, "Corrected missing quantity"),
        putAwayQuantity: normalizeReceiptWholeNumber(
          line?.putAwayQuantity ?? line?.goodQuantity ?? 0,
          "Corrected put-away quantity",
        ),
        damageType: String(line?.damageType || "").trim().toUpperCase() || null,
        evidence: line?.evidence === undefined ? evidence : line.evidence,
        note: clean(line?.note),
      }));
      const requestHash = buildReceiptRequestHash({
        notes: reason,
        lines: submittedLines.map((line) => ({
          shipmentLineId: line.shipmentLineId,
          goodQuantity: line.goodQuantity,
          damagedQuantity: line.damagedQuantity,
          missingQuantity: line.missingQuantity,
          putAwayQuantity: line.putAwayQuantity,
          damageType: line.damageType,
          evidence: line.evidence,
          note: line.note,
        })),
      });
      const existing = await tx.stockTransferReceipt.findUnique({ where: { idempotencyKey: correctionKey } });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw fail("Receipt correction key was reused for different details.", "RECEIPT_CORRECTION_IDEMPOTENCY_CONFLICT", 409);
        }
        return { receipt: existing, replayed: true };
      }
      if (original.status === "CORRECTED" || original.correctionOfId) {
        throw fail("This receipt already has a correction and cannot be corrected again.", "RECEIPT_CORRECTION_EXISTS", 409);
      }

      const originalLineByShipmentLineId = new Map(original.lines.map((line) => [line.shipmentLineId, line]));
      if (submittedLines.length !== originalLineByShipmentLineId.size) {
        throw fail("A corrected line is required for every original receipt line.", "RECEIPT_CORRECTION_LINE_COUNT", 409);
      }
      const seen = new Set();
      for (const line of submittedLines) {
        if (!Array.isArray(line.evidence) || line.evidence.length > 10 ||
            line.evidence.some((value) => !/^https?:\/\/\S{1,2048}$/i.test(String(value || "").trim()))) {
          throw fail("Each corrected receipt line evidence must contain up to 10 valid HTTP(S) URLs.", "RECEIPT_CORRECTION_EVIDENCE_INVALID", 400);
        }
        if (!originalLineByShipmentLineId.has(line.shipmentLineId) || seen.has(line.shipmentLineId)) {
          throw fail("Corrected lines must match original receipt shipment lines exactly.", "RECEIPT_CORRECTION_LINE_CONFLICT", 409);
        }
        seen.add(line.shipmentLineId);
        if (line.putAwayQuantity > line.goodQuantity) {
          throw fail("Corrected put-away cannot exceed corrected accepted quantity.", "RECEIPT_CORRECTION_PUT_AWAY_EXCEEDED", 409);
        }
        if (line.damagedQuantity > 0 && !["STITCH_DAMAGE", "DELIVERY_DAMAGE", "OTHER_DAMAGE"].includes(line.damageType)) {
          throw fail("A corrected damaged quantity requires a valid damage type.", "RECEIPT_CORRECTION_DAMAGE_TYPE_REQUIRED", 409);
        }
        if (line.damagedQuantity === 0 && line.damageType) {
          throw fail("A damage type cannot be supplied for zero corrected damaged quantity.", "RECEIPT_CORRECTION_DAMAGE_TYPE_CONFLICT", 409);
        }
      }

      const transfer = original.shipment.stockTransfer;
      const destinationLocation = await tx.inventoryLocation.findUnique({
        where: { id: transfer.destinationLocationId },
      });
      const transitLocation = await ensureInventoryLocation(tx, {
        kind: "IN_TRANSIT",
        referenceId: original.shipmentId,
        name: `Transfer ${transfer.id.slice(-8)} shipment`,
      });
      const damagedLocation = await ensureInventoryLocation(tx, {
        kind: "DAMAGED",
        distributorId: transfer.distributorId,
        name: `Damaged stock ${transfer.distributor.name}`,
      });
      const lostLocation = await ensureInventoryLocation(tx, {
        kind: "LOST",
        distributorId: transfer.distributorId,
        name: `Lost stock ${transfer.distributor.name}`,
      });

      const correctedAt = new Date();
      const correction = await tx.stockTransferReceipt.create({
        data: {
          shipmentId: original.shipmentId,
          idempotencyKey: correctionKey,
          requestHash,
          status: submittedLines.some((line) => line.damagedQuantity || line.missingQuantity) ? "DISPUTED" : "CONFIRMED",
          correctionOfId: original.id,
          correctionReason: reason,
          correctionEvidence: evidence,
          correctedBy: req.auth.accountId,
          correctedAt,
          receivedBy: req.auth.accountId,
          receivedAt: correctedAt,
          notes: `Correction of receipt ${original.id}: ${reason}`,
        },
      });
      let correctedMissingLoss = new Prisma.Decimal(0);

      for (const submitted of submittedLines) {
        const originalLine = originalLineByShipmentLineId.get(submitted.shipmentLineId);
        const shipmentLine = original.shipment.lines.find((line) => line.id === submitted.shipmentLineId);
        if (!shipmentLine) throw fail("Receipt correction shipment line not found.", "RECEIPT_CORRECTION_LINE_NOT_FOUND", 409);
        const transferLine = originalLine.shipmentLine?.stockTransferLine
          ? originalLine.shipmentLine.stockTransferLine
          : shipmentLine.stockTransferLine;
        const plan = buildStockTransferReceiptCorrectionPlan({
          transfer,
          shipment: original.shipment,
          shipmentLine,
          transferLine,
          originalReceipt: {
            id: original.id,
            shipmentLineId: submitted.shipmentLineId,
            goodQuantity: originalLine.goodQuantity,
            damagedQuantity: originalLine.damagedQuantity,
            missingQuantity: originalLine.missingQuantity,
          },
          correctedReceipt: {
            correctionId: correction.id,
            goodQuantity: submitted.goodQuantity,
            damagedQuantity: submitted.damagedQuantity,
            missingQuantity: submitted.missingQuantity,
            putAwayQuantity: submitted.putAwayQuantity,
          },
          transitLocationId: transitLocation.id,
          destinationLocation,
          damagedLocationId: damagedLocation.id,
          lostLocationId: lostLocation.id,
          actorId: req.auth.accountId,
          actorRole: "ADMIN",
        });

        for (const movement of plan.reversalMovements) {
          await applyInventoryMovement(tx, movement);
        }

        if (submitted.goodQuantity > 0) {
          await applyInventoryMovement(tx, {
            inventorySkuId: transferLine.inventorySkuId,
            sourceLocationId: transitLocation.id,
            destinationLocationId: destinationLocation.id,
            quantity: submitted.goodQuantity,
            movementType: "TRANSFER_RECEIPT",
            referenceType: "STOCK_TRANSFER_RECEIPT_CORRECTION",
            referenceId: correction.id,
            idempotencyKey: `stock-transfer-receipt-correction:${correction.id}:${shipmentLine.id}:repost-good`,
            actorId: req.auth.accountId,
            actorRole: "ADMIN",
            reason: `Corrected accepted stock for stock-transfer receipt ${original.id}.`,
          });
          await syncProductStock(transferLine.inventorySku.productId, { client: tx, throwOnError: true });
        }
        if (submitted.damagedQuantity > 0) {
          await applyInventoryMovement(tx, {
            inventorySkuId: transferLine.inventorySkuId,
            sourceLocationId: transitLocation.id,
            destinationLocationId: damagedLocation.id,
            quantity: submitted.damagedQuantity,
            movementType: "DAMAGE",
            referenceType: "STOCK_TRANSFER_RECEIPT_CORRECTION",
            referenceId: correction.id,
            idempotencyKey: `stock-transfer-receipt-correction:${correction.id}:${shipmentLine.id}:repost-damaged`,
            actorId: req.auth.accountId,
            actorRole: "ADMIN",
            reason: `Corrected damaged stock for stock-transfer receipt ${original.id}.`,
          });
        }
        if (submitted.missingQuantity > 0) {
          await applyInventoryMovement(tx, {
            inventorySkuId: transferLine.inventorySkuId,
            sourceLocationId: transitLocation.id,
            destinationLocationId: lostLocation.id,
            quantity: submitted.missingQuantity,
            movementType: "LOSS",
            referenceType: "STOCK_TRANSFER_RECEIPT_CORRECTION",
            referenceId: correction.id,
            idempotencyKey: `stock-transfer-receipt-correction:${correction.id}:${shipmentLine.id}:repost-missing`,
            actorId: req.auth.accountId,
            actorRole: "ADMIN",
            reason: `Corrected missing stock for stock-transfer receipt ${original.id}.`,
          });
        }
        if (transfer.transferKind === "ADMIN_TO_DISTRIBUTOR") {
          let lineMissingLoss = new Prisma.Decimal(0);
          const layerRows = await tx.stockTransferShipmentLineCostLayer.findMany({
            where: { shipmentLineId: shipmentLine.id, status: "DISPATCHED" },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
              costLayerId: true,
              quantity: true,
              costLayer: { select: { unitCogs: true } },
            },
          });
          const costPlans = planTransferReceiptCostAllocations(
            layerRows,
            {
              good: submitted.goodQuantity,
              damaged: submitted.damagedQuantity,
              missing: submitted.missingQuantity,
            },
            0,
          );
          const layerById = new Map(layerRows.map((layer) => [layer.costLayerId, layer]));
          for (const allocation of costPlans.missing.allocations) {
            const layer = layerById.get(allocation.costLayerId);
            const unitCost = layer?.costLayer?.unitCogs;
            if (!unitCost) {
              throw fail("Corrected missing units have no authoritative cost-layer evidence.", "RECEIPT_CORRECTION_MISSING_COST_UNAVAILABLE", 409);
            }
            correctedMissingLoss = correctedMissingLoss.plus(
              new Prisma.Decimal(String(unitCost)).mul(allocation.quantity),
            );
            lineMissingLoss = lineMissingLoss.plus(
              new Prisma.Decimal(String(unitCost)).mul(allocation.quantity),
            );
          }
          if (costPlans.missing.uncostedQuantity > 0) {
            const fallbackCost = transferLine.inventorySku.product?.costPrice;
            if (!fallbackCost) {
              throw fail("Corrected missing units need a positive SKU cost fallback or cost-layer evidence.", "RECEIPT_CORRECTION_MISSING_COST_UNAVAILABLE", 409);
            }
            correctedMissingLoss = correctedMissingLoss.plus(
              new Prisma.Decimal(String(fallbackCost)).mul(costPlans.missing.uncostedQuantity),
            );
            lineMissingLoss = lineMissingLoss.plus(
              new Prisma.Decimal(String(fallbackCost)).mul(costPlans.missing.uncostedQuantity),
            );
          }
          if (submitted.missingQuantity > 0) {
            submitted._lineMissingLoss = lineMissingLoss;
          }
        }

        await tx.inventoryDiscrepancy.updateMany({
          where: {
            receiptId: original.id,
            inventorySkuId: transferLine.inventorySkuId,
          },
          data: {
            status: "UNDER_REVIEW",
            reviewedBy: req.auth.accountId,
            resolution: `Original discrepancy superseded by receipt correction ${correction.id}: ${reason}`,
            resolvedAt: null,
          },
        });

        if (submitted.damagedQuantity > 0) {
          await tx.inventoryDiscrepancy.create({
            data: {
              stockTransferId: transfer.id,
              shipmentId: original.shipmentId,
              receiptId: correction.id,
              distributorId: transfer.distributorId,
              inventoryLocationId: damagedLocation.id,
              inventorySkuId: transferLine.inventorySkuId,
              discrepancyType: submitted.damageType,
              custodyStage: "DISTRIBUTOR_RECEIPT",
              quantity: submitted.damagedQuantity,
              reportedBy: req.auth.accountId,
              reportedByRole: "ADMIN",
              evidence: submitted.evidence,
              details: `Corrected damaged quantity: ${reason}`,
              idempotencyKey: `stock-transfer-receipt-correction:${correction.id}:${shipmentLine.id}:damaged-discrepancy`,
            },
          });
        }
        if (submitted.missingQuantity > 0) {
          await tx.inventoryDiscrepancy.create({
            data: {
              stockTransferId: transfer.id,
              shipmentId: original.shipmentId,
              receiptId: correction.id,
              distributorId: transfer.distributorId,
              inventoryLocationId: lostLocation.id,
              inventorySkuId: transferLine.inventorySkuId,
              discrepancyType: "MISSING",
              custodyStage: "IN_TRANSIT",
              quantity: submitted.missingQuantity,
              reportedBy: req.auth.accountId,
              reportedByRole: "ADMIN",
              evidence: submitted.evidence,
              details: `Corrected missing quantity: ${reason}`,
              ...(transfer.transferKind === "ADMIN_TO_DISTRIBUTOR"
                ? { platformLossAmount: submitted._lineMissingLoss }
                : {}),
              idempotencyKey: `stock-transfer-receipt-correction:${correction.id}:${shipmentLine.id}:missing-discrepancy`,
            },
          });
        }
        await tx.stockTransferReceiptLine.create({
          data: {
            receiptId: correction.id,
            shipmentLineId: submitted.shipmentLineId,
            goodQuantity: submitted.goodQuantity,
            damagedQuantity: submitted.damagedQuantity,
            missingQuantity: submitted.missingQuantity,
            putAwayQuantity: submitted.putAwayQuantity,
            putAwayConfirmedAt: submitted.putAwayQuantity > 0 ? correctedAt : null,
            damageType: submitted.damageType,
            evidence: submitted.evidence === null ? Prisma.DbNull : submitted.evidence,
            note: submitted.note || null,
          },
        });
      }

      if (transfer.transferKind === "ADMIN_TO_DISTRIBUTOR") {
        const originalMissingLossJournal = await tx.journalEntry.findFirst({
          where: {
            sourceType: "ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS",
            sourceId: original.id,
            status: "POSTED",
          },
          include: { lines: true },
        });
        if (originalMissingLossJournal) {
          const reversal = await postJournalEntry({
            transactionDate: correctedAt,
            sourceType: "ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS_REVERSAL",
            sourceId: correction.id,
            idempotencyKey: `ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS_REVERSAL:${correction.id}:${originalMissingLossJournal.id}`,
            referenceNumber: `REV-${originalMissingLossJournal.journalNumber}`,
            description: `Reversal of original missing-stock loss for corrected stock-transfer receipt ${original.id}.`,
            createdBy: req.auth.accountId,
            lines: originalMissingLossJournal.lines.map((line) => ({
              accountId: line.accountId,
              debit: line.credit,
              credit: line.debit,
              description: `Reversal of ${originalMissingLossJournal.journalNumber}: ${line.description || ""}`,
              customerId: line.customerId,
              customerName: line.customerName,
              supplierId: line.supplierId,
              supplierName: line.supplierName,
              productId: line.productId,
              assetId: line.assetId,
            })),
            allowClosedPeriod: true,
            client: tx,
          });
          const marked = await tx.journalEntry.updateMany({
            where: { id: originalMissingLossJournal.id, status: "POSTED" },
            data: {
              status: "REVERSED",
              reversedEntryId: reversal.id,
              reversalReason: `Stock-transfer receipt ${original.id} was corrected: ${reason}`,
            },
          });
          if (marked.count !== 1) {
            throw fail("The original missing-loss journal changed concurrently; refresh and retry.", "RECEIPT_CORRECTION_ACCOUNTING_CONFLICT", 409);
          }
        }
        if (correctedMissingLoss.greaterThan(0)) {
          await postJournalEntry({
            transactionDate: correctedAt,
            sourceType: "ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS_CORRECTION",
            sourceId: correction.id,
            idempotencyKey: `ADMIN_STOCK_TRANSFER_MISSING_RECEIPT_LOSS_CORRECTION:${correction.id}`,
            referenceNumber: correction.id.slice(-12),
            description: `Corrected Admin Hub missing-stock loss for stock transfer ${transfer.id}.`,
            createdBy: req.auth.accountId,
            lines: [
              {
                accountCode: "5500",
                debit: correctedMissingLoss,
                credit: 0,
                description: "Corrected Admin Hub stock loss reported at distributor receipt.",
              },
              {
                mappingKey: "INVENTORY",
                debit: 0,
                credit: correctedMissingLoss,
                description: "Remove corrected missing goods from Admin Hub inventory asset.",
              },
            ],
            client: tx,
          });
        }
      }

      const effectiveShipmentLines = original.shipment.lines.map((line) => {
        const otherReceiptLines = (line.receiptLines || [])
          .filter((receiptLine) => receiptLine.receiptId !== original.id)
          .reduce((sum, receiptLine) => ({
            goodQuantity: sum.goodQuantity + receiptLine.goodQuantity,
            damagedQuantity: sum.damagedQuantity + receiptLine.damagedQuantity,
            missingQuantity: sum.missingQuantity + receiptLine.missingQuantity,
          }), { goodQuantity: 0, damagedQuantity: 0, missingQuantity: 0 });
        const correctedLine = submittedLines.find((lineInput) => lineInput.shipmentLineId === line.id);
        if (!correctedLine) {
          return {
            ...otherReceiptLines,
            quantity: line.quantity,
          };
        }
        return {
          goodQuantity: otherReceiptLines.goodQuantity + correctedLine.goodQuantity,
          damagedQuantity: otherReceiptLines.damagedQuantity + correctedLine.damagedQuantity,
          missingQuantity: otherReceiptLines.missingQuantity + correctedLine.missingQuantity,
          quantity: line.quantity,
        };
      });
      const shipmentComplete = effectiveShipmentLines.every((line) =>
        line.goodQuantity + line.damagedQuantity + line.missingQuantity === line.quantity);
      const shipmentHasDiscrepancy = effectiveShipmentLines.some((line) =>
        line.damagedQuantity || line.missingQuantity);
      await tx.stockTransferShipment.update({
        where: { id: original.shipmentId },
        data: {
          status: shipmentComplete
            ? (shipmentHasDiscrepancy ? "DISCREPANCY" : "DELIVERED")
            : "PARTIALLY_RECEIVED",
        },
      });
      const transferStatus = deriveTransferStatus({
        lines: transfer.lines,
        shipmentLines: effectiveShipmentLines,
      });
      await tx.stockTransfer.update({
        where: { id: transfer.id },
        data: { status: transferStatus },
      });

      await tx.stockTransferReceipt.update({
        where: { id: original.id },
        data: {
          status: "CORRECTED",
          correctedBy: req.auth.accountId,
          correctedAt,
          correctionReason: reason,
          correctionEvidence: evidence,
        },
      });
      await recordSystemAudit(actorContext(req), {
        action: "STOCK_TRANSFER_RECEIPT_CORRECTED",
        entityType: "StockTransferReceipt",
        entityId: original.id,
        beforeState: { status: original.status, lines: original.lines },
        afterState: { status: "CORRECTED", correctionId: correction.id, lines: submittedLines },
      }, { client: tx });
      return { receipt: correction, replayed: false };
    }, { isolationLevel: "Serializable" });
    return res.status(outcome.replayed ? 200 : 201).json({ success: true, ...outcome });
  } catch (error) {
    return respondError(res, error, "correctStockTransferReceipt");
  }
};
