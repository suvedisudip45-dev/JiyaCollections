import { Prisma } from "@prisma/client";

const fail = (message, code = "INVALID_ADMIN_GOODS_PURCHASE", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const decimalAmount = (value, label, { allowZero = true } = {}) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value ?? ""));
  } catch {
    throw fail(`${label} must be a valid amount.`);
  }
  if (
    !amount.isFinite() ||
    amount.isNegative() ||
    (!allowZero && amount.isZero()) ||
    amount.greaterThan("999999999999999999.99")
  ) {
    throw fail(`${label} must be a valid ${allowZero ? "non-negative" : "positive"} amount within the supported limit.`);
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const isEvidenceUrl = (value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
};

export const normalizeAdminGoodsPurchaseInput = (input = {}) => {
  const supplierName = String(input.supplierName || "").trim();
  if (!supplierName || supplierName.length > 191) {
    throw fail("Supplier name is required and must be 191 characters or fewer.");
  }
  const purchaseDate = input.purchaseDate ? new Date(input.purchaseDate) : new Date();
  if (Number.isNaN(purchaseDate.getTime()) || purchaseDate > new Date()) {
    throw fail("Purchase date must be valid and cannot be in the future.", "INVALID_PURCHASE_DATE");
  }
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 100) {
    throw fail("A purchase must contain between 1 and 100 SKU lines.");
  }

  const seenLineKeys = new Set();
  const lines = input.lines.map((line) => {
    const inventorySkuId = String(line?.inventorySkuId || "").trim();
    const productId = String(line?.productId || "").trim();
    const size = String(line?.size || "").trim();
    const color = String(line?.color || "").trim();
    const quantity = Number(line?.quantity);
    if ((!inventorySkuId && (!productId || !size || !color)) ||
        inventorySkuId.length > 191 || productId.length > 191 ||
        size.length > 120 || color.length > 120) {
      throw fail("Each purchase line must identify a valid product variant.");
    }
    const lineKey = inventorySkuId || JSON.stringify([
      productId,
      size.replace(/\s+/g, " ").toLowerCase(),
      color.replace(/\s+/g, " ").toLowerCase(),
    ]);
    if (seenLineKeys.has(lineKey)) {
      throw fail("Each purchase must contain each product variant only once.");
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) {
      throw fail("Each purchase quantity must be a positive whole number.");
    }
    seenLineKeys.add(lineKey);
    const grossAmount = decimalAmount(line.grossAmount, "Line gross amount", { allowZero: false });
    const vatAmount = decimalAmount(line.vatAmount ?? 0, "Line VAT amount");
    if (vatAmount.greaterThanOrEqualTo(grossAmount)) {
      throw fail("Line VAT amount must be less than the line gross amount.");
    }
    return {
      inventorySkuId,
      productId: productId || null,
      size: size || null,
      color: color || null,
      quantity,
      grossAmount,
      vatAmount,
      landedCostAmount: new Prisma.Decimal(0),
    };
  });
  const grossAmount = lines.reduce((total, line) => total.plus(line.grossAmount), new Prisma.Decimal(0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const vatAmount = lines.reduce((total, line) => total.plus(line.vatAmount), new Prisma.Decimal(0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const landedCostAmount = decimalAmount(input.landedCostAmount ?? 0, "Inbound freight and customs cost");
  const totalGoodsNet = lines.reduce(
    (total, line) => total.plus(line.grossAmount.minus(line.vatAmount)),
    new Prisma.Decimal(0),
  );
  if (landedCostAmount.greaterThan(0)) {
    let remainingLandedCost = landedCostAmount;
    lines.forEach((line, index) => {
      const proportional = landedCostAmount
        .mul(line.grossAmount.minus(line.vatAmount))
        .div(totalGoodsNet)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      const allocated = index === lines.length - 1
        ? remainingLandedCost
        : Prisma.Decimal.min(remainingLandedCost, proportional);
      line.landedCostAmount = allocated;
      remainingLandedCost = remainingLandedCost.minus(allocated);
    });
  }
  const invoiceType = String(input.invoiceType || (input.vatBill === true ? "VAT" : "NO_TAX_BILL"))
    .trim()
    .toUpperCase();
  if (!["VAT", "PAN", "NO_TAX_BILL"].includes(invoiceType)) {
    throw fail("Choose a valid supplier bill type.");
  }
  const vatBill = invoiceType === "VAT";
  let vatRate = null;
  let supplierVatNumber = String(input.supplierVatNumber || "").trim();
  let supplierPanNumber = String(input.supplierPanNumber || "").trim();
  let invoiceNumber = String(input.invoiceNumber || "").trim().replace(/\s+/g, " ");
  let invoiceEvidenceUrl = String(input.invoiceEvidenceUrl || "").trim();

  if (!vatBill && !vatAmount.isZero()) {
    throw fail("VAT amounts can only be entered for a VAT bill.");
  }
  if (vatBill) {
    if (supplierPanNumber) throw fail("A VAT bill must use the supplier's VAT number, not a PAN number.");
    supplierVatNumber = supplierVatNumber.replace(/\s+/g, "");
    if (!/^\d{9}$/.test(supplierVatNumber)) {
      throw fail("A VAT bill requires the supplier's 9-digit VAT number.");
    }
    if (!invoiceNumber || invoiceNumber.length > 191) {
      throw fail("A VAT bill requires an invoice number of 191 characters or fewer.");
    }
    if (invoiceEvidenceUrl.length > 5000 || !isEvidenceUrl(invoiceEvidenceUrl)) {
      throw fail("A VAT bill requires an HTTP or HTTPS invoice evidence URL.");
    }
    vatRate = decimalAmount(input.vatRate, "Supplier invoice VAT rate", { allowZero: false });
    if (vatRate.greaterThan(100) || vatAmount.isZero() || vatAmount.greaterThanOrEqualTo(grossAmount)) {
      throw fail("The supplier invoice VAT rate and VAT amount must be positive and within the invoice total.");
    }
    const taxableAmount = grossAmount.minus(vatAmount);
    const expectedVat = taxableAmount.mul(vatRate).div(100)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (expectedVat.minus(vatAmount).abs().greaterThan("0.02")) {
      throw fail("The VAT amount does not reconcile with the supplier invoice rate and taxable base.", "PURCHASE_VAT_AMOUNT_MISMATCH");
    }
  } else if (invoiceType === "PAN") {
    if (supplierVatNumber) throw fail("A PAN bill must use the supplier's PAN number, not a VAT number.");
    supplierPanNumber = supplierPanNumber.replace(/\s+/g, "");
    if (!/^\d{9}$/.test(supplierPanNumber)) {
      throw fail("A PAN bill requires the supplier's 9-digit PAN number.");
    }
    if (!invoiceNumber || invoiceNumber.length > 191) {
      throw fail("A PAN bill requires an invoice or bill reference of 191 characters or fewer.");
    }
    if (invoiceEvidenceUrl && (invoiceEvidenceUrl.length > 5000 || !isEvidenceUrl(invoiceEvidenceUrl))) {
      throw fail("Bill evidence must be an HTTP or HTTPS URL.");
    }
  } else {
    supplierVatNumber = "";
    supplierPanNumber = "";
    invoiceEvidenceUrl = "";
  }

  const paidAmount = decimalAmount(input.paidAmount ?? 0, "Paid amount");
  const totalAmount = grossAmount.plus(landedCostAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (paidAmount.greaterThan(totalAmount)) {
    throw fail("Paid amount cannot exceed the total purchase cost.");
  }
  const paidFromAccountId = String(input.paidFromAccountId || "").trim() || null;
  if (paidAmount.greaterThan(0) && !paidFromAccountId) {
    throw fail("Select a Treasury account when recording an upfront payment.");
  }
  if (invoiceNumber.length > 191) throw fail("Invoice number cannot exceed 191 characters.");

  return {
    supplierName,
    supplierVatNumber: vatBill ? supplierVatNumber : null,
    supplierPanNumber: invoiceType === "PAN" ? supplierPanNumber : null,
    invoiceNumber: invoiceNumber || null,
    invoiceEvidenceUrl: invoiceType === "NO_TAX_BILL" ? null : invoiceEvidenceUrl || null,
    purchaseDate,
    invoiceType,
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
      unitCogs: line.grossAmount.plus(line.landedCostAmount)
        .div(line.quantity)
        .toDecimalPlaces(14, Prisma.Decimal.ROUND_HALF_UP),
    })),
  };
};

export const validateAdminGoodsPurchaseVatApproval = ({
  supplierVatNumber,
  invoiceNumber,
  invoiceEvidenceUrl,
  vatRate,
  grossAmount,
  vatAmount,
}) => {
  const rate = decimalAmount(vatRate, "Supplier invoice VAT rate", { allowZero: false });
  const gross = decimalAmount(grossAmount, "Purchase gross amount", { allowZero: false });
  const vat = decimalAmount(vatAmount, "Purchase VAT amount", { allowZero: false });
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
