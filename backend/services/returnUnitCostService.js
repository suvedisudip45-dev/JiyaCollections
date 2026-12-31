const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const parseValidNonNegativeCost = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { present: false, valid: false, value: undefined };
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return { present: true, valid: false, value: undefined };
  }
  return { present: true, valid: true, value: numeric };
};

const lineMatchesSku = (item, { productId, sizeKey, colorKey }) => {
  const itemProductId = String(item?.productId || item?._id || item?.id || "");
  if (!productId || itemProductId !== String(productId)) return false;
  return normalizeSkuKey(item?.size) === sizeKey && normalizeSkuKey(item?.color) === colorKey;
};

/**
 * Resolves a returned order line's unit cost from its stored snapshot fields
 * and production cost allocations, flagging explicit invalid values separately
 * from missing legacy costs that can be resolved asynchronously.
 */
export const resolveOrderLineUnitCost = (orderLine, { fallbackLegacyUnitCost } = {}) => {
  if (!orderLine || typeof orderLine !== "object") {
    const fallback = parseValidNonNegativeCost(fallbackLegacyUnitCost);
    if (fallback.present) {
      return { valid: fallback.valid, value: fallback.value, explicitInvalid: !fallback.valid, missingLegacyUnitCost: false };
    }
    return { valid: false, value: undefined, explicitInvalid: false, missingLegacyUnitCost: true };
  }

  const savedUnitCost = parseValidNonNegativeCost(
    orderLine.agreedUnitCogsVatInclusiveAtAcceptance ?? orderLine.unitCostPrice ?? orderLine.costPrice,
  );
  if (savedUnitCost.present) {
    return {
      valid: savedUnitCost.valid,
      value: savedUnitCost.value,
      explicitInvalid: !savedUnitCost.valid,
      missingLegacyUnitCost: false,
    };
  }

  const allocations = Array.isArray(orderLine.productionCostAllocations)
    ? orderLine.productionCostAllocations
    : [];
  if (!allocations.length) {
    const legacyDirect = parseValidNonNegativeCost(orderLine.legacyUnitCogsVatInclusiveAtAcceptance);
    if (legacyDirect.present) {
      return {
        valid: legacyDirect.valid,
        value: legacyDirect.value,
        explicitInvalid: !legacyDirect.valid,
        missingLegacyUnitCost: false,
      };
    }
    const fallback = parseValidNonNegativeCost(fallbackLegacyUnitCost);
    if (fallback.present) {
      return {
        valid: fallback.valid,
        value: fallback.value,
        explicitInvalid: !fallback.valid,
        missingLegacyUnitCost: false,
      };
    }
    const lineQuantity = Number(orderLine.quantity ?? 1);
    return {
      valid: false,
      value: undefined,
      explicitInvalid: false,
      missingLegacyUnitCost: true,
      allocatedCost: 0,
      allocatedQuantity: 0,
      legacyQuantity: Number.isSafeInteger(lineQuantity) && lineQuantity > 0 ? lineQuantity : 1,
      totalQuantity: Number.isSafeInteger(lineQuantity) && lineQuantity > 0 ? lineQuantity : 1,
    };
  }

  const lineQuantity = Number(orderLine.quantity ?? 1);
  if (!Number.isSafeInteger(lineQuantity) || lineQuantity <= 0) {
    return { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false };
  }

  let allocatedQuantity = 0;
  let totalCost = 0;
  for (const allocation of allocations) {
    const quantity = Number(allocation?.quantity);
    const unitCogs = Number(allocation?.unitCogs);
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isFinite(unitCogs) || unitCogs < 0) {
      return { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false };
    }
    allocatedQuantity += quantity;
    totalCost += quantity * unitCogs;
  }

  const legacyQuantity = Number(
    orderLine.legacyCostQuantity ?? Math.max(0, lineQuantity - allocatedQuantity),
  );
  if (!Number.isSafeInteger(legacyQuantity) || legacyQuantity < 0) {
    return { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false };
  }

  const totalQuantity = allocatedQuantity + legacyQuantity;
  if (totalQuantity !== lineQuantity) {
    return { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false };
  }

  if (legacyQuantity > 0) {
    const legacyUnitCost = parseValidNonNegativeCost(
      orderLine.legacyUnitCogsVatInclusiveAtAcceptance
        ?? orderLine.agreedUnitCogsVatInclusiveAtAcceptance
        ?? orderLine.unitCostPrice
        ?? orderLine.costPrice
        ?? fallbackLegacyUnitCost,
    );
    if (!legacyUnitCost.present) {
      return {
        valid: false,
        value: undefined,
        explicitInvalid: false,
        missingLegacyUnitCost: true,
        allocatedCost: totalCost,
        allocatedQuantity,
        legacyQuantity,
        totalQuantity,
      };
    }
    if (!legacyUnitCost.valid) {
      return { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false };
    }
    totalCost += legacyQuantity * legacyUnitCost.value;
  }

  // unitCogs is the inventory cost; recoverable VAT is recorded separately.
  return {
    valid: true,
    value: totalCost / totalQuantity,
    explicitInvalid: false,
    missingLegacyUnitCost: false,
  };
};

const resolveCostFromFulfillmentAttempts = async ({ tx, orderId, productId, sizeKey, colorKey }) => {
  if (!orderId || !productId || typeof tx?.distributorDeliveryFulfillmentAttempt?.findMany !== "function") {
    return undefined;
  }
  const attempts = await tx.distributorDeliveryFulfillmentAttempt.findMany({
    where: { orderId },
    select: { accountingItems: true },
  });
  let totalQuantity = 0;
  let totalCost = 0;
  for (const attempt of attempts || []) {
    for (const item of parseArray(attempt?.accountingItems)) {
      if (!lineMatchesSku(item, { productId, sizeKey, colorKey })) continue;
      const resolved = resolveOrderLineUnitCost(item);
      if (!resolved.valid) continue;
      const quantity = Number(item.quantity ?? 1);
      if (!Number.isFinite(quantity) || quantity <= 0) continue;
      totalQuantity += quantity;
      totalCost += quantity * resolved.value;
    }
  }
  return totalQuantity > 0 ? totalCost / totalQuantity : undefined;
};

const resolveInventorySkuId = async ({ tx, inventorySkuId, productId, sizeKey, colorKey }) => {
  if (inventorySkuId) return inventorySkuId;
  if (!productId || typeof tx?.inventorySku?.findFirst !== "function") return null;
  const sku = await tx.inventorySku.findFirst({
    where: { productId, sizeKey, colorKey, isActive: true },
    select: { id: true },
  });
  return sku?.id || null;
};

const resolveCostFromInventoryUnits = async ({
  tx,
  orderId,
  resolvedSkuId,
  returnItem,
  orderLine,
}) => {
  let candidateUnitIds = [...new Set([
    ...(Array.isArray(returnItem?.inventoryUnitIds) ? returnItem.inventoryUnitIds : []),
    ...(Array.isArray(orderLine?.inventoryUnitIds) ? orderLine.inventoryUnitIds : []),
  ].map(String).filter(Boolean))];

  if (!candidateUnitIds.length && orderId && resolvedSkuId && typeof tx?.inventoryUnitSale?.findMany === "function") {
    const sales = await tx.inventoryUnitSale.findMany({
      where: { orderId, inventoryUnit: { inventorySkuId: resolvedSkuId } },
      select: { inventoryUnitId: true },
    });
    candidateUnitIds = [...new Set((sales || []).map((sale) => String(sale.inventoryUnitId || "")).filter(Boolean))];
  }

  if (!candidateUnitIds.length || typeof tx?.inventoryUnit?.findMany !== "function") {
    return undefined;
  }

  const units = await tx.inventoryUnit.findMany({
    where: { id: { in: candidateUnitIds } },
    select: { id: true, costLayer: { select: { unitCogs: true } } },
  });
  const costed = (units || [])
    .map((unit) => parseValidNonNegativeCost(unit?.costLayer?.unitCogs))
    .filter((entry) => entry.valid);
  if (!costed.length || costed.length !== candidateUnitIds.length) {
    return undefined;
  }
  const sum = costed.reduce((acc, entry) => acc + entry.value, 0);
  return sum / costed.length;
};

const resolveCostFromFulfillmentLedger = async ({ tx, orderId, resolvedSkuId }) => {
  if (!orderId || !resolvedSkuId || typeof tx?.inventoryLedgerEntry?.findMany !== "function") {
    return undefined;
  }
  const entries = await tx.inventoryLedgerEntry.findMany({
    where: {
      inventorySkuId: resolvedSkuId,
      referenceType: { in: ["ORDER", "DIRECT_DISTRIBUTOR_ORDER"] },
      referenceId: orderId,
      movementType: "FULFILLMENT",
      productionCostLayerId: { not: null },
    },
    include: {
      productionCostLayer: { select: { unitCogs: true } },
    },
  });
  let totalQuantity = 0;
  let totalCost = 0;
  for (const entry of entries || []) {
    const qty = Number(entry?.quantity ?? 0);
    const parsed = parseValidNonNegativeCost(entry?.productionCostLayer?.unitCogs);
    if (!parsed.valid || !Number.isFinite(qty) || qty <= 0) continue;
    totalQuantity += qty;
    totalCost += qty * parsed.value;
  }
  return totalQuantity > 0 ? totalCost / totalQuantity : undefined;
};

/**
 * Resolves the authoritative unit cost for a returned item from the order line,
 * delivery-attempt accounting snapshot, serialized unit cost layers, fulfillment
 * ledger movements, approved return snapshot, or Product catalog cost fallback.
 */
export const resolveReturnItemUnitCost = async ({
  tx,
  orderId = null,
  orderLine = null,
  returnItem = null,
  approvedReturnLine = null,
  inventorySkuId = null,
  productId = null,
  size = "Standard",
  color = "Standard",
} = {}) => {
  const sync = resolveOrderLineUnitCost(orderLine);
  if (sync.valid) return sync.value;
  if (sync.explicitInvalid) return undefined;

  const targetProductId = productId || orderLine?.productId || orderLine?._id || orderLine?.id || null;
  const sizeKey = normalizeSkuKey(size || orderLine?.size);
  const colorKey = normalizeSkuKey(color || orderLine?.color);

  const attemptCost = await resolveCostFromFulfillmentAttempts({
    tx,
    orderId,
    productId: targetProductId,
    sizeKey,
    colorKey,
  });
  if (attemptCost !== undefined && !sync.allocatedQuantity) {
    return attemptCost;
  }

  let fallbackCost = attemptCost;
  if (fallbackCost === undefined) {
    const resolvedSkuId = await resolveInventorySkuId({
      tx,
      inventorySkuId,
      productId: targetProductId,
      sizeKey,
      colorKey,
    });
    fallbackCost = await resolveCostFromInventoryUnits({
      tx,
      orderId,
      resolvedSkuId,
      returnItem,
      orderLine,
    });
    if (fallbackCost === undefined) {
      fallbackCost = await resolveCostFromFulfillmentLedger({
        tx,
        orderId,
        resolvedSkuId,
      });
    }
  }

  if (fallbackCost === undefined) {
    const approvedCost = parseValidNonNegativeCost(approvedReturnLine?.unitCostPrice);
    if (approvedCost.valid && approvedCost.value > 0) {
      fallbackCost = approvedCost.value;
    }
  }

  if (fallbackCost === undefined && targetProductId && typeof tx?.product?.findUnique === "function") {
    const product = await tx.product.findUnique({
      where: { id: targetProductId },
      select: { costPrice: true },
    });
    if (product) {
      const productCost = parseValidNonNegativeCost(product.costPrice);
      if (productCost.valid) {
        fallbackCost = productCost.value;
      } else if (productCost.present) {
        return undefined;
      }
    }
  }

  if (fallbackCost === undefined) return undefined;
  const blended = resolveOrderLineUnitCost(orderLine, { fallbackLegacyUnitCost: fallbackCost });
  return blended.valid ? blended.value : undefined;
};
