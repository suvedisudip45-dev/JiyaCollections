const normalize = (value) => String(value || "").trim().toLowerCase();

const getProductId = (item) => String(item?.productId || item?._id || item?.id || "");

const getVariantKey = ({ productId, inventorySkuId, size, color }) => JSON.stringify([
  productId || `sku:${inventorySkuId}`,
  normalize(size),
  normalize(color),
]);

export const getSerializedUnitCodesByItems = (serializedUnitSales, items) => {
  const orderItems = Array.isArray(items) ? items : [];
  const originalSales = (Array.isArray(serializedUnitSales) ? serializedUnitSales : [])
    .filter((sale) => !sale.exchangeRequestId && sale.inventoryUnit?.unitCode);
  const salesByUnitId = new Map();
  const salesByVariant = new Map();
  const explicitlyAssignedUnitIds = new Set(
    orderItems.flatMap((item) => (
      Array.isArray(item.inventoryUnitIds) ? item.inventoryUnitIds.map(String) : []
    )),
  );

  for (const sale of originalSales) {
    const unit = sale.inventoryUnit;
    if (unit.id) salesByUnitId.set(String(unit.id), unit.unitCode);

    const sku = unit.inventorySku;
    if (!sku) continue;
    const key = getVariantKey({
      productId: String(sku.productId || ""),
      inventorySkuId: String(sku.id || ""),
      size: sku.size,
      color: sku.color,
    });
    const remainingSales = salesByVariant.get(key) || [];
    if (!unit.id || !explicitlyAssignedUnitIds.has(String(unit.id))) remainingSales.push(unit.unitCode);
    salesByVariant.set(key, remainingSales);
  }

  return orderItems.map((item) => {
    if (Array.isArray(item.inventoryUnitIds)) {
      return [...new Set(item.inventoryUnitIds.map(String))]
        .map((unitId) => salesByUnitId.get(unitId))
        .filter(Boolean);
    }

    const key = getVariantKey({
      productId: getProductId(item),
      inventorySkuId: String(item.inventorySkuId || ""),
      size: item.size,
      color: item.color,
    });
    const quantity = Math.max(0, Math.floor(Number(item.quantity ?? 1) || 0));
    return (salesByVariant.get(key) || []).splice(0, quantity);
  });
};
