export const isDeliveredNcmCodOrder = (order) => {
  const delivery = order?.deliveryOrder;
  return String(order?.paymentMethod || "COD").trim().toUpperCase() === "COD" &&
    delivery?.ncmOrderId !== null &&
    delivery?.ncmOrderId !== undefined &&
    String(delivery?.state || "").trim().toUpperCase() === "DELIVERED";
};
