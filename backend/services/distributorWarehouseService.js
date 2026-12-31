import crypto from "node:crypto";
import { resolveDistributorDirectSalePrice } from "./distributorDirectOrderPricingService.js";

const SERIALIZED_UNIT_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/i;

export const fail = (message, code = "INVALID_WAREHOUSE_REQUEST", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const clean = (value, maxLength = 191) => {
  const text = String(value || "").trim();
  if (text.length > maxLength) throw fail(`Value cannot exceed ${maxLength} characters.`);
  return text;
};

const positiveQuantity = (value) => {
  const quantity = Number(value);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647) {
    throw fail("Quantity must be a positive whole number.");
  }
  return quantity;
};

const operationKey = (value) => {
  const operation = String(value || "").trim().toUpperCase();
  if (!["RECEIVE", "PICK", "PACK", "CYCLE_COUNT"].includes(operation)) {
    throw fail("Scan operation must be RECEIVE, PICK, PACK, or CYCLE_COUNT.");
  }
  return operation;
};

export const normalizePrePackInput = (body = {}) => {
  const name = clean(body.name, 191);
  if (!name) throw fail("Pre-pack name is required.");
  const description = clean(body.description || "", 4000);
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100) {
    throw fail("A pre-pack must contain between 1 and 100 SKU lines.");
  }
  const seen = new Set();
  const lines = body.lines.map((line) => {
    const inventorySkuId = clean(line?.inventorySkuId);
    if (!inventorySkuId || seen.has(inventorySkuId)) {
      throw fail("Each pre-pack line must use a unique valid inventory SKU.");
    }
    seen.add(inventorySkuId);
    return { inventorySkuId, quantity: positiveQuantity(line.quantity) };
  });
  return { name, description: description || null, lines };
};

export const normalizeWarehouseScanInput = (body = {}) => {
  const scanCode = clean(body.scanCode);
  if (!scanCode) throw fail("Scan code is required.");
  const operation = operationKey(body.operation);
  const quantity = positiveQuantity(body.quantity ?? 1);
  const referenceType = clean(body.referenceType || "", 64);
  const referenceId = clean(body.referenceId || "", 191);
  const expectedInventorySkuId = clean(body.expectedInventorySkuId || "");
  return {
    scanCode,
    operation,
    quantity,
    referenceType: referenceType || null,
    referenceId: referenceId || null,
    expectedInventorySkuId: expectedInventorySkuId || null,
  };
};

export const normalizeCycleCountInput = (body = {}) => {
  const countCode = clean(body.countCode || `CC-${crypto.randomUUID().slice(0, 12).toUpperCase()}`, 64);
  const notes = clean(body.notes || "", 4000);
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 500) {
    throw fail("A cycle count must contain between 1 and 500 SKU lines.");
  }
  const seen = new Set();
  const lines = body.lines.map((line) => {
    const inventorySkuId = clean(line?.inventorySkuId);
    if (!inventorySkuId || seen.has(inventorySkuId)) {
      throw fail("Each cycle-count line must use a unique valid inventory SKU.");
    }
    seen.add(inventorySkuId);
    const countedQuantity = Number(line.countedQuantity);
    if (!Number.isSafeInteger(countedQuantity) || countedQuantity < 0 || countedQuantity > 2147483647) {
      throw fail("Counted quantity must be a non-negative whole number.");
    }
    return {
      inventorySkuId,
      countedQuantity,
      note: clean(line.note || "", 1000) || null,
    };
  });
  return { countCode, notes: notes || null, lines };
};

export const cycleCountSubmissionMatches = (existing, distributorId, input) => {
  if (
    !existing ||
    existing.distributorId !== distributorId ||
    existing.countCode !== input.countCode ||
    (existing.notes || null) !== input.notes ||
    existing.lines?.length !== input.lines.length
  ) return false;

  const existingLines = new Map(existing.lines.map((line) => [line.inventorySkuId, line]));
  return input.lines.every((line) => {
    const existingLine = existingLines.get(line.inventorySkuId);
    return existingLine &&
      existingLine.countedQuantity === line.countedQuantity &&
      (existingLine.note || null) === line.note;
  });
};

export const normalizeCycleCountReview = (body = {}) => {
  const decision = clean(body.decision, 16).toUpperCase();
  const notes = clean(body.notes || "", 2000);
  const idempotencyKey = clean(body.idempotencyKey || "", 191);
  if (!["APPROVE", "REJECT"].includes(decision)) {
    throw fail("Cycle-count decision must be APPROVE or REJECT.");
  }
  if (notes.length < 5) throw fail("A review reason of at least five characters is required.");
  if (!idempotencyKey) throw fail("An idempotency key is required for cycle-count review.");
  const evidence = body.evidence === undefined || body.evidence === null
    ? []
    : body.evidence;
  if (!Array.isArray(evidence) || evidence.length > 10) {
    throw fail("Review evidence must contain up to ten references.");
  }
  const normalizedEvidence = evidence.map((entry) => clean(entry, 2048)).filter(Boolean);
  if (normalizedEvidence.some((entry) => !/^https:\/\//i.test(entry))) {
    throw fail("Review evidence references must use HTTPS.");
  }
  const request = { decision, notes, evidence: normalizedEvidence, idempotencyKey };
  return {
    ...request,
    requestHash: crypto.createHash("sha256").update(JSON.stringify({
      decision,
      notes,
      evidence: normalizedEvidence,
    })).digest("hex"),
  };
};

export const resolveDistributorBarcode = async ({ tx, distributorId, code }) => {
  const scanCode = clean(code);
  if (!scanCode) throw fail("Barcode or QR code is required.");
  const directSalePricing = (product) => resolveDistributorDirectSalePrice({
    price: product.price,
    productDiscount: product.discount,
  });
  const unitInclude = {
    inventorySku: {
      include: {
        product: { select: { id: true, name: true, image: true, price: true, discount: true } },
      },
    },
    currentLocation: { select: { id: true, distributorId: true, kind: true, inventoryOwner: true, isActive: true } },
  };
  const unit = await tx.inventoryUnit.findUnique({
    where: { unitCode: scanCode },
    include: unitInclude,
  }) || (scanCode !== scanCode.toUpperCase()
    ? await tx.inventoryUnit.findUnique({
        where: { unitCode: scanCode.toUpperCase() },
        include: unitInclude,
      })
    : null);
  if (unit) {
    const sku = unit.inventorySku;
    const location = unit.currentLocation;
    const unitStatus = String(unit.status || "").toUpperCase();
    const locationKind = String(location?.kind || "").toUpperCase();
    const isAvailable = unitStatus === "IN_STOCK"
      && location?.distributorId === distributorId
      && locationKind === "DISTRIBUTOR"
      && location.inventoryOwner === "PLATFORM"
      && location.isActive;
    const unavailableReason = unitStatus === "DAMAGED" || locationKind === "DAMAGED"
      ? "DAMAGED"
      : null;
    let availableQuantity = 0;
    if (isAvailable) {
      const balances = await tx.inventoryBalance.findMany({
        where: {
          inventorySkuId: sku.id,
          location: { kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", distributorId, isActive: true },
        },
        select: { quantityOnHand: true, reservedQuantity: true },
      });
      availableQuantity = balances.reduce(
        (total, balance) => total + Math.max(0, Number(balance.quantityOnHand) - Number(balance.reservedQuantity)),
        0,
      );
    }
    const pricing = directSalePricing(sku.product);
    return {
      inventoryUnitId: unit.id,
      unitCode: unit.unitCode,
      unitStatus,
      unitAtDistributorLocation: location
        ? (
          location.distributorId === distributorId &&
          locationKind === "DISTRIBUTOR" &&
          location.inventoryOwner === "PLATFORM" &&
          location.isActive
        )
        : null,
      inventorySkuId: sku.id,
      skuCode: sku.skuCode,
      productId: sku.productId,
      productName: sku.product.name,
      image: sku.product.image,
      price: sku.product.price,
      productDiscountPercentage: Number(pricing.productDiscountPercentage),
      productDiscountedPrice: Number(pricing.productDiscountedUnitPrice),
      size: sku.size,
      color: sku.color,
      availableQuantity,
      unavailableReason,
    };
  }
  if (SERIALIZED_UNIT_CODE_PATTERN.test(scanCode)) {
    throw fail(
      "Serialized unit code does not match an inventory unit; it cannot be treated as a SKU.",
      "UNIT_CODE_NOT_FOUND",
      404,
    );
  }
  const skuInclude = {
    product: { select: { id: true, name: true, image: true, price: true, discount: true } },
    balances: {
      where: {
        location: {
          kind: "DISTRIBUTOR",
          inventoryOwner: "PLATFORM",
          distributorId,
          isActive: true,
        },
      },
      select: { quantityOnHand: true, reservedQuantity: true },
    },
  };
  let sku = await tx.inventorySku.findFirst({
    where: {
      isActive: true,
      OR: [{ id: scanCode }, { skuCode: scanCode }],
    },
    include: skuInclude,
  });
  if (!sku && /^[a-f\d]{8}$/i.test(scanCode)) {
    const matches = await tx.inventorySku.findMany({
      where: { isActive: true, id: { endsWith: scanCode } },
      take: 2,
      include: skuInclude,
    });
    if (matches.length > 1) {
      throw fail(
        "This short product code matches multiple SKUs. Scan the QR code or enter the full SKU code.",
        "BARCODE_AMBIGUOUS",
        409,
      );
    }
    sku = matches[0] || null;
  }
  if (!sku) throw fail("Barcode or QR code does not match an active SKU.", "BARCODE_NOT_FOUND", 404);
  const quantity = sku.balances.reduce(
    (total, balance) => total + Math.max(0, Number(balance.quantityOnHand) - Number(balance.reservedQuantity)),
    0,
  );
  const pricing = directSalePricing(sku.product);
  return {
    inventorySkuId: sku.id,
    skuCode: sku.skuCode,
    productId: sku.productId,
    productName: sku.product.name,
    image: sku.product.image,
    price: sku.product.price,
    productDiscountPercentage: Number(pricing.productDiscountPercentage),
    productDiscountedPrice: Number(pricing.productDiscountedUnitPrice),
    size: sku.size,
    color: sku.color,
    availableQuantity: quantity,
  };
};

export const barcodeScanIdempotencyKey = ({ distributorId, operation, scanCode, referenceId, actorId }) =>
  crypto.createHash("sha256").update(JSON.stringify({
    distributorId,
    operation,
    scanCode,
    referenceId: referenceId || "",
    actorId: actorId || "",
  })).digest("hex");
