const normalizeInvoiceValue = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();

export const isDuplicateAdminPurchaseInvoice = (existing, purchase) => {
  const invoiceNumber = normalizeInvoiceValue(purchase.invoiceNumber);
  if (!invoiceNumber || normalizeInvoiceValue(existing.invoiceNumber) !== invoiceNumber) return false;
  const supplierVatNumber = String(purchase.supplierVatNumber || "").replace(/\s+/g, "");
  const existingSupplierVatNumber = String(existing.supplierVatNumber || "").replace(/\s+/g, "");
  if (supplierVatNumber && existingSupplierVatNumber) {
    return supplierVatNumber === existingSupplierVatNumber;
  }
  return normalizeInvoiceValue(existing.supplierName) === normalizeInvoiceValue(purchase.supplierName);
};
