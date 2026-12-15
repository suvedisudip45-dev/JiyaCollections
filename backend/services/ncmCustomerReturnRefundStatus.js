const successfulPickupStatuses = new Set([
  "pickup complete",
  "pickup completed",
  "returned",
  "returned to vendor",
  "sent to vendor",
  "delivered",
  "delivery complete",
  "delivery completed",
]);

export const isSuccessfulNcmCustomerReturnPickupStatus = (status, event) => {
  const normalized = String(status || event || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ");
  return successfulPickupStatuses.has(normalized);
};
