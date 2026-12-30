const SEARCHABLE_ADDRESS_FIELDS = ["firstName", "lastName", "phone", "city"];

export const matchesAdminOrderSearch = (order, rawSearch) => {
  const search = String(rawSearch || "").trim().toLowerCase();
  if (!search) return true;
  const id = String(order?.id || "").toLowerCase();
  const orderReference = String(order?.orderReference || "").toLowerCase();
  const addressMatches = SEARCHABLE_ADDRESS_FIELDS.some((field) => {
    const value = order?.address && typeof order.address === "object"
      ? order.address[field]
      : null;
    return typeof value === "string" && value.toLowerCase().includes(search);
  });
  return id.includes(search) || orderReference.includes(search) || addressMatches;
};

export const matchesAdminSelfDeliverySearch = (record, rawSearch) => {
  const search = String(rawSearch || "").trim().toLowerCase();
  if (!search) return true;
  const searchableValues = [
    record?.orderId,
    record?.customerName,
    record?.distributorName,
    JSON.stringify(record?.address ?? {}),
  ];
  return searchableValues.some((value) =>
    String(value || "").toLowerCase().includes(search),
  );
};

export const matchesPiiSearch = (values, rawSearch) => {
  const search = String(rawSearch || "").trim().toLowerCase();
  if (!search) return true;
  return values.some((value) =>
    typeof value === "string" && value.toLowerCase().includes(search),
  );
};
