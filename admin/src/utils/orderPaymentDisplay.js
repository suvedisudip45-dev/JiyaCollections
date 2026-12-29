export const isDeliveredNcmCodOrder = (order) => {
  const delivery = order?.deliveryOrder;
  const syncedAt = Date.parse(delivery?.ncmPaymentStatusSyncedAt || "");
  const paymentStatus = String(delivery?.ncmPaymentStatus || "").trim().toUpperCase();
  return String(order?.paymentMethod || "COD").trim().toUpperCase() === "COD" &&
    delivery?.ncmOrderId !== null &&
    delivery?.ncmOrderId !== undefined &&
    String(delivery?.state || "").trim().toUpperCase() === "DELIVERED" &&
    ["COD TRANSFER PENDING", "COMPLETED"].includes(paymentStatus) &&
    Number.isFinite(syncedAt) &&
    syncedAt <= Date.now();
};
