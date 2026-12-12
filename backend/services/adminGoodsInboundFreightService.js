import { Prisma } from "@prisma/client";

const fail = (message, code = "INVALID_ADMIN_GOODS_FREIGHT", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const decimalAmount = (value, label, { allowZero = true } = {}) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value ?? ""));
  } catch {
    throw fail(`${label} must be a valid amount.`);
  }
  if (!amount.isFinite() || amount.isNegative() ||
      (!allowZero && amount.isZero()) ||
      amount.greaterThan("999999999999999999.99")) {
    throw fail(`${label} must be a valid ${allowZero ? "non-negative" : "positive"} amount.`);
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const evidenceUrl = (value) => {
  try {
    const url = new URL(String(value || "").trim());
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
};

export const normalizeAdminGoodsInboundFreightInput = (input = {}) => {
  const carrierName = String(input.carrierName || "").trim();
  if (!carrierName || carrierName.length > 191) {
    throw fail("Carrier name is required and must be 191 characters or fewer.");
  }
  const invoiceNumber = String(input.invoiceNumber || "").trim().replace(/\s+/g, " ");
  if (!invoiceNumber || invoiceNumber.length > 191) {
    throw fail("Carrier invoice number is required and must be 191 characters or fewer.");
  }
  const invoiceEvidenceUrl = String(input.invoiceEvidenceUrl || "").trim();
  if (!evidenceUrl(invoiceEvidenceUrl) || invoiceEvidenceUrl.length > 5000) {
    throw fail("Carrier invoice evidence must be an HTTP or HTTPS URL.");
  }
  const billDate = input.billDate ? new Date(input.billDate) : new Date();
  if (Number.isNaN(billDate.getTime()) || billDate > new Date()) {
    throw fail("Freight bill date must be valid and cannot be in the future.", "INVALID_FREIGHT_BILL_DATE");
  }
  const freightAmount = decimalAmount(input.freightAmount, "Freight amount", { allowZero: false });
  const vatBill = input.vatBill === true;
  let supplierVatNumber = String(input.supplierVatNumber || "").replace(/\s+/g, "");
  let vatAmount = decimalAmount(input.vatAmount ?? 0, "Freight VAT amount");
  let vatRate = decimalAmount(input.vatRate ?? 0, "Freight VAT rate");
  if (!vatBill) {
    supplierVatNumber = "";
    vatAmount = new Prisma.Decimal(0);
    vatRate = new Prisma.Decimal(0);
  } else {
    if (!/^\d{9}$/.test(supplierVatNumber)) throw fail("A freight VAT bill requires a 9-digit carrier VAT number.");
    if (vatRate.isZero() || vatRate.greaterThan(100) || vatAmount.isZero()) {
      throw fail("A freight VAT bill requires a positive VAT rate and VAT amount.");
    }
    const expectedVat = freightAmount.mul(vatRate).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (expectedVat.minus(vatAmount).abs().greaterThan("0.02")) {
      throw fail("Freight VAT amount does not reconcile with the VAT rate.", "FREIGHT_VAT_AMOUNT_MISMATCH");
    }
  }
  const grossAmount = freightAmount.plus(vatAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const paidAmount = decimalAmount(input.paidAmount ?? 0, "Freight paid amount");
  if (paidAmount.greaterThan(grossAmount)) throw fail("Freight paid amount cannot exceed the freight bill total.");
  const paidFromAccountId = String(input.paidFromAccountId || "").trim() || null;
  if (paidAmount.greaterThan(0) && !paidFromAccountId) {
    throw fail("Select a Treasury account when recording an upfront freight payment.");
  }
  return {
    carrierName,
    invoiceNumber,
    invoiceEvidenceUrl,
    billDate,
    vatBill,
    supplierVatNumber: vatBill ? supplierVatNumber : null,
    freightAmount,
    vatAmount,
    vatRate,
    grossAmount,
    paidAmount,
    payableAmount: grossAmount.minus(paidAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    paidFromAccountId,
  };
};
