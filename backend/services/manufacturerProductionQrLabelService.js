const normalizeVariantValue = (value) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const variantKey = (productId, size, color) =>
  JSON.stringify([productId, normalizeVariantValue(size), normalizeVariantValue(color)]);

export const buildManufacturerProductionQrLabels = ({
  productId,
  productName,
  actualCounts,
  inventorySkus,
} = {}) => {
  if (!productId || !Array.isArray(actualCounts) || !Array.isArray(inventorySkus)) {
    throw Object.assign(new Error("Completed production counts and SKU records are required."), {
      statusCode: 409,
      code: "PRODUCTION_QR_LABEL_DATA_MISSING",
    });
  }

  const skusByVariant = new Map(inventorySkus.map((sku) => [
    variantKey(sku.productId, sku.size, sku.color),
    sku,
  ]));

  return actualCounts.flatMap((line) => {
    const quantity = Number(line?.quantity);
    const damagedQuantity = Number(line?.damagedQuantity ?? 0);
    if (
      !Number.isSafeInteger(quantity) ||
      quantity < 0 ||
      !Number.isSafeInteger(damagedQuantity) ||
      damagedQuantity < 0 ||
      damagedQuantity > quantity
    ) {
      throw Object.assign(new Error("Production QR labels require valid accepted good-unit counts."), {
        statusCode: 409,
        code: "PRODUCTION_QR_LABEL_COUNTS_INVALID",
      });
    }

    const goodQuantity = quantity - damagedQuantity;
    if (goodQuantity === 0) return [];
    const sku = skusByVariant.get(variantKey(productId, line.size, line.color));
    if (!sku) {
      throw Object.assign(new Error(`Inventory SKU is missing for ${line.size} / ${line.color}.`), {
        statusCode: 409,
        code: "PRODUCTION_QR_SKU_MISSING",
      });
    }
    const baseLabel = {
      inventorySkuId: sku.id,
      skuCode: sku.skuCode || null,
      productId,
      productName,
      size: line.size,
      color: line.color,
    };
    const unitCodes = Array.isArray(sku.unitCodes) ? sku.unitCodes : [];
    if (unitCodes.length && unitCodes.length !== goodQuantity) {
      throw Object.assign(new Error(`Serialized unit labels do not match accepted stock for ${line.size} / ${line.color}.`), {
        statusCode: 409,
        code: "PRODUCTION_QR_UNIT_COUNT_MISMATCH",
      });
    }
    return unitCodes.length
      ? unitCodes.map((unitCode) => ({ ...baseLabel, unitCode, quantity: 1 }))
      : [{ ...baseLabel, quantity: goodQuantity }];
  });
};
