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

  if (Array.isArray(item?.inventoryUnitIds)) {
    const salesByUnitId = new Map(matchingSales.map((sale) => [
      String(sale.inventoryUnit?.id || ""),
      sale.inventoryUnit?.unitCode,
    ]));
    return [...new Set(item.inventoryUnitIds.map(String))]
      .map((unitId) => salesByUnitId.get(unitId))
      .filter(Boolean);
  }

  const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 1) || 0));
  return matchingSales
    .slice(0, quantity)
    .map((sale) => sale.inventoryUnit?.unitCode)
    .filter(Boolean);
};
