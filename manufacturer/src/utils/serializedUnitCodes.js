const normalize = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();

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

export const resolveOrderItemQrCodes = (serializedUnitSales, items, orderScanProgress = null) => {
  const orderItems = Array.isArray(items) ? items : [];
  const persistedByItem = getSerializedUnitCodesByItems(serializedUnitSales, orderItems);
  const scans = Array.isArray(orderScanProgress?.scans) ? orderScanProgress.scans : [];
  const lines = Array.isArray(orderScanProgress?.lines) ? orderScanProgress.lines : [];
  if (!scans.length || !lines.length) return persistedByItem;

  const scannedCodesBySku = new Map();
  for (const scan of scans) {
    if (!scan?.inventoryUnitId || !scan?.inventorySkuId) continue;
    const code = String(scan.unitCode || scan.scanCode || "").trim();
    if (!code) continue;
    const skuId = String(scan.inventorySkuId);
    const list = scannedCodesBySku.get(skuId) || [];
    if (!list.includes(code)) list.push(code);
    scannedCodesBySku.set(skuId, list);
  }

  return orderItems.map((item, idx) => {
    if (persistedByItem[idx]?.length) return persistedByItem[idx];
    const productId = String(item.productId || item._id || item.id || "").trim();
    const line = lines.find((candidate) =>
      String(candidate.productId || "").trim() === productId &&
      normalize(candidate.size) === normalize(item.size) &&
      normalize(candidate.color) === normalize(item.color)
    );
    if (!line) return [];
    const available = scannedCodesBySku.get(String(line.inventorySkuId)) || [];
    const qty = Math.max(1, Number(item.quantity || 1));
    return available.splice(0, qty);
  });
};
