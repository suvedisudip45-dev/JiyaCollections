export const getSerializedUnitCodesByItems = (serializedUnitSales, items) => {
  const orderItems = Array.isArray(items) ? items : [];
  const originalSales = (Array.isArray(serializedUnitSales) ? serializedUnitSales : [])
    .filter((sale) => !sale.exchangeRequestId && sale.inventoryUnit?.unitCode);
  const salesByUnitId = new Map();

  for (const sale of originalSales) {
    const unit = sale.inventoryUnit;
    if (unit.id) salesByUnitId.set(String(unit.id), unit.unitCode);
  }

  return orderItems.map((item) => {
    if (Array.isArray(item.inventoryUnitCodes) && item.inventoryUnitCodes.length > 0) {
      return [...new Set(item.inventoryUnitCodes
        .filter((unitCode) => typeof unitCode === "string" && unitCode.trim())
        .map((unitCode) => unitCode.trim()))];
    }
    if (!Array.isArray(item.inventoryUnitIds)) return [];
    return [...new Set(item.inventoryUnitIds.map(String))]
      .map((unitId) => salesByUnitId.get(unitId))
      .filter(Boolean);
  });
};
