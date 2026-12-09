const fail = (message, code, statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

export const getNcmCustomerRecipient = (order) => {
  let address = order?.address;
  if (typeof address === "string") {
    try {
      address = JSON.parse(address);
    } catch {
      address = null;
    }
  }
  const name = String(address?.name || `${address?.firstName || ""} ${address?.lastName || ""}`).trim();
  const phone = String(address?.phone || "").trim();
  const recipientAddress = [
    address?.ncmCoveredArea,
    address?.street || address?.address,
  ].map((part) => String(part || "").trim()).filter(Boolean).join(", ");
  if (!name || !phone || !recipientAddress) {
    throw fail(
      "The original customer delivery recipient is incomplete and the NCM replacement label cannot be verified.",
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE",
      502,
    );
  }
  return { name, phone, address: recipientAddress };
};
