import { Prisma } from "@prisma/client";

const fail = (message, code = "INVALID_ADMIN_GIFT_PURCHASE", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const money = (value, label, { positive = false } = {}) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value ?? ""));
  } catch {
    throw fail(`${label} must be a valid amount.`);
  }
  if (
    !amount.isFinite() ||
    amount.isNegative() ||
    (positive && amount.isZero()) ||
    amount.greaterThan("999999999999999999.99")
  ) {
    throw fail(`${label} must be a valid ${positive ? "positive" : "non-negative"} amount.`);
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const isEvidenceUrl = (value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const normalizeExpiryDate = (value, purchaseDate) => {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw fail("Gift expiry dates must use YYYY-MM-DD.");
  const expiryDate = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(expiryDate.getTime()) || expiryDate.toISOString().slice(0, 10) !== text) {
    throw fail("Gift expiry date is invalid.");
  }
  if (expiryDate < new Date(`${purchaseDate.toISOString().slice(0, 10)}T00:00:00.000Z`)) {
    throw fail("Gift expiry date cannot be before its purchase date.");
  }
  return expiryDate;
};

export const normalizeAdminGiftPurchaseInput = (input = {}) => {
  const supplierName = String(input.supplierName || "").trim();
  if (!supplierName || supplierName.length > 191) {
    throw fail("Supplier name is required and must be 191 characters or fewer.");
  }
  const purchaseDate = input.purchaseDate ? new Date(input.purchaseDate) : new Date();
  if (Number.isNaN(purchaseDate.getTime()) || purchaseDate > new Date()) {
    throw fail("Purchase date must be valid and cannot be in the future.", "INVALID_PURCHASE_DATE");
  }
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 100) {
    throw fail("A purchase must contain between 1 and 100 gift lines.");
  }

  const seenGiftIds = new Set();
  const lines = input.lines.map((line) => {
    const giftId = String(line?.giftId || "").trim();
    const quantity = Number(line?.quantity);
    if (!giftId || giftId.length > 191) throw fail("Each purchase line must identify a catalog gift.");
    if (seenGiftIds.has(giftId)) throw fail("Each purchase may contain a gift only once.");
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) {
      throw fail("Each gift quantity must be a positive whole number.");
    }
    seenGiftIds.add(giftId);
    const grossAmount = money(line.grossAmount, "Line gross amount", { positive: true });
    const vatAmount = money(line.vatAmount ?? 0, "Line VAT amount");
    if (vatAmount.greaterThanOrEqualTo(grossAmount)) {
      throw fail("Line VAT amount must be less than the line gross amount.");
    }
    const expiryDate = normalizeExpiryDate(line.expiryDate, purchaseDate);
    return { giftId, quantity, grossAmount, vatAmount, expiryDate, landedCostAmount: new Prisma.Decimal(0) };
  });

  const grossAmount = lines.reduce((total, line) => total.plus(line.grossAmount), new Prisma.Decimal(0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const vatAmount = lines.reduce((total, line) => total.plus(line.vatAmount), new Prisma.Decimal(0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const landedCostAmount = money(input.landedCostAmount ?? 0, "Inbound freight and customs cost");
  const totalGoodsNet = lines.reduce(
    (total, line) => total.plus(line.grossAmount.minus(line.vatAmount)),
    new Prisma.Decimal(0),
  );
  if (landedCostAmount.greaterThan(0)) {
    if (totalGoodsNet.isZero()) throw fail("Landed costs require a positive goods cost base.");
    let remainingLandedCost = landedCostAmount;
    lines.forEach((line, index) => {
      const proportional = landedCostAmount.mul(line.grossAmount.minus(line.vatAmount)).div(totalGoodsNet)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      const allocated = index === lines.length - 1
        ? remainingLandedCost
        : Prisma.Decimal.min(remainingLandedCost, proportional);
      line.landedCostAmount = allocated;
      remainingLandedCost = remainingLandedCost.minus(allocated);
    });
  }

  const vatBill = input.vatBill === true;
  let supplierVatNumber = String(input.supplierVatNumber || "").trim().replace(/\s+/g, "");
  const invoiceNumber = String(input.invoiceNumber || "").trim().replace(/\s+/g, " ");
  const invoiceEvidenceUrl = String(input.invoiceEvidenceUrl || "").trim();
  let vatRate = null;
  if (!vatBill && !vatAmount.isZero()) {
    throw fail("VAT amounts cannot be entered when the purchase is marked as having no VAT bill.");
  }
  if (vatBill) {
    if (!/^\d{9}$/.test(supplierVatNumber)) throw fail("A VAT bill requires the supplier's 9-digit VAT number.");
    if (!invoiceNumber || invoiceNumber.length > 191) {
      throw fail("A VAT bill requires an invoice number of 191 characters or fewer.");
    }
    if (invoiceEvidenceUrl.length > 5000 || !isEvidenceUrl(invoiceEvidenceUrl)) {
      throw fail("A VAT bill requires an HTTP or HTTPS invoice evidence URL.");
    }
    vatRate = money(input.vatRate, "Supplier invoice VAT rate", { positive: true });
    if (vatRate.greaterThan(100) || vatAmount.isZero()) {
      throw fail("The supplier invoice VAT rate and VAT amount must be positive.");
    }
    const expectedVat = grossAmount.minus(vatAmount).mul(vatRate).div(100)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (expectedVat.minus(vatAmount).abs().greaterThan("0.02")) {
      throw fail("The VAT amount does not reconcile with the supplier invoice rate and taxable base.", "PURCHASE_VAT_AMOUNT_MISMATCH");
    }
  }
  if (invoiceNumber.length > 191) throw fail("Invoice number cannot exceed 191 characters.");

  const paidAmount = money(input.paidAmount ?? 0, "Paid amount");
  const totalAmount = grossAmount.plus(landedCostAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (paidAmount.greaterThan(totalAmount)) throw fail("Paid amount cannot exceed the total purchase cost.");
  const paidFromAccountId = String(input.paidFromAccountId || "").trim() || null;
  if (paidAmount.greaterThan(0) && !paidFromAccountId) {
    throw fail("Select a Treasury account when recording an upfront payment.");
  }

  return {
    supplierName,
    supplierVatNumber: vatBill ? supplierVatNumber : null,
    invoiceNumber: invoiceNumber || null,
    invoiceEvidenceUrl: vatBill ? invoiceEvidenceUrl : null,
    purchaseDate,
    vatBill,
    vatAmount,
    vatRate,
    grossAmount,
    landedCostAmount,
    totalAmount,
    paidAmount,
    payableAmount: totalAmount.minus(paidAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    paidFromAccountId: paidAmount.greaterThan(0) ? paidFromAccountId : null,
    vatStatus: vatBill ? "PENDING_REVIEW" : "NOT_CLAIMED",
    lines: lines.map((line) => ({
      ...line,
      unitCost: line.grossAmount.plus(line.landedCostAmount)
        .div(line.quantity)
        .toDecimalPlaces(8, Prisma.Decimal.ROUND_HALF_UP),
    })),
  };
};

export const validateAdminGiftPurchaseVatApproval = ({
  supplierVatNumber,
  invoiceNumber,
  invoiceEvidenceUrl,
  vatRate,
  grossAmount,
  vatAmount,
}) => {
  const rate = money(vatRate, "Supplier invoice VAT rate", { positive: true });
  const gross = money(grossAmount, "Purchase gross amount", { positive: true });
  const vat = money(vatAmount, "Purchase VAT amount", { positive: true });
  if (!/^\d{9}$/.test(String(supplierVatNumber || "")) || !String(invoiceNumber || "").trim()) {
    throw fail("The supplier VAT identity and invoice reference are required for VAT review.", "PURCHASE_VAT_DOCUMENT_INCOMPLETE", 409);
  }
  if (!isEvidenceUrl(String(invoiceEvidenceUrl || ""))) {
    throw fail("Invoice evidence must be an HTTP or HTTPS URL before VAT can be approved.", "PURCHASE_VAT_DOCUMENT_INCOMPLETE", 409);
  }
  if (rate.greaterThan(100) || vat.greaterThanOrEqualTo(gross)) {
    throw fail("The supplier invoice VAT rate or amount is invalid.", "PURCHASE_VAT_AMOUNT_MISMATCH", 409);
  }
  const expectedVat = gross.minus(vat).mul(rate).div(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (expectedVat.minus(vat).abs().greaterThan("0.02")) {
    throw fail("The supplier invoice VAT amount does not reconcile.", "PURCHASE_VAT_AMOUNT_MISMATCH", 409);
  }
  return { grossAmount: gross, vatAmount: vat, vatRate: rate };
};
