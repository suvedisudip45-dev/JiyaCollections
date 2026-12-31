const normalize = (value) => String(value || "").trim().toLowerCase();

export const getSerializedUnitCodesForItem = (serializedUnitSales, item, exchangeRequestId = null) => {
  const productId = String(item?.productId || item?._id || item?.id || "");
  const inventorySkuId = String(item?.inventorySkuId || "");
  const matchingSales = (Array.isArray(serializedUnitSales) ? serializedUnitSales : [])
    .filter((sale) => (sale.exchangeRequestId || null) === exchangeRequestId)
    .filter((sale) => {
      const sku = sale.inventoryUnit?.inventorySku;
      if (!sku) return false;
      const productMatches = productId
        ? String(sku.productId || "") === productId
        : inventorySkuId && String(sku.id || "") === inventorySkuId;
      return productMatches &&
        normalize(sku.size) === normalize(item?.size) &&
        normalize(sku.color) === normalize(item?.color);
    });

  if (Array.isArray(item?.inventoryUnitIds) && item.inventoryUnitIds.length > 0) {
    const salesByUnitId = new Map(matchingSales.map((sale) => [
      String(sale.inventoryUnit?.id || ""),
      sale.inventoryUnit?.unitCode,
    ]));
    const matched = [...new Set(item.inventoryUnitIds.map(String))]
      .map((unitId) => salesByUnitId.get(unitId))
      .filter(Boolean);
    if (matched.length > 0) return matched;
  }

  if (Array.isArray(item?.inventoryUnitCodes) && item.inventoryUnitCodes.length > 0) {
    return [...new Set(item.inventoryUnitCodes.map((code) => String(code || "").trim()).filter(Boolean))];
  }

  const quantity = Math.max(1, Number(item?.quantity || 1));
  return matchingSales
    .map((sale) => sale.inventoryUnit?.unitCode)
    .filter(Boolean)
    .slice(0, quantity);
};
