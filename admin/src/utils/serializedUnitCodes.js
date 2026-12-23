const normalize = (value) => String(value || "").trim().toLowerCase();

export const getSerializedUnitCodesForItem = (serializedUnitSales, item, exchangeRequestId = null) => {
  const productId = String(item?.productId || item?._id || item?.id || "");
  const inventorySkuId = String(item?.inventorySkuId || "");
  return (Array.isArray(serializedUnitSales) ? serializedUnitSales : [])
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
    })
    .map((sale) => sale.inventoryUnit?.unitCode)
    .filter(Boolean);
};
