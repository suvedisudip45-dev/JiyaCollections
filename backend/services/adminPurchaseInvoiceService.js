const normalizeInvoiceValue = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();

const supplierTaxIdentity = (purchase) => {
  let invoiceType = String(purchase.invoiceType || "").toUpperCase();
  if (!invoiceType) {
    if (purchase.supplierPanNumber) invoiceType = "PAN";
    else if (purchase.supplierVatNumber || purchase.vatBill) invoiceType = "VAT";
  }
  const number = invoiceType === "PAN"
    ? purchase.supplierPanNumber
    : invoiceType === "VAT"
      ? purchase.supplierVatNumber
      : "";
  return {
    type: invoiceType,
    number: String(number || "").replace(/\s+/g, ""),
  };
};

export const isDuplicateAdminPurchaseInvoice = (existing, purchase) => {
  const invoiceNumber = normalizeInvoiceValue(purchase.invoiceNumber);
  if (!invoiceNumber || normalizeInvoiceValue(existing.invoiceNumber) !== invoiceNumber) return false;
  const purchaseIdentity = supplierTaxIdentity(purchase);
  const existingIdentity = supplierTaxIdentity(existing);
  if (purchaseIdentity.number && existingIdentity.number) {
    return purchaseIdentity.type === existingIdentity.type &&
      purchaseIdentity.number === existingIdentity.number;
  }
  return normalizeInvoiceValue(existing.supplierName) === normalizeInvoiceValue(purchase.supplierName);
};
