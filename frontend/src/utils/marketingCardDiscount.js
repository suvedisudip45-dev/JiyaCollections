export const calculateMarketingCardDiscount = (benefit, itemsSubtotal) => {
  const type = String(benefit?.benefitType || "").trim().toUpperCase();
  const value = Number(benefit?.value);
  const subtotal = Number(itemsSubtotal);

  if (!Number.isFinite(value) || !Number.isFinite(subtotal) || value <= 0 || subtotal < 0) {
    return 0;
  }

  if (type === "VOUCHER") {
    return Math.min(subtotal, value);
  }

  if (type !== "DISCOUNT" || value > 100) {
    return 0;
  }

  const percentageDiscount = Math.min(subtotal, Math.round(subtotal * value / 100));
  const { maxDiscountAmount } = benefit;
  if (maxDiscountAmount === null || maxDiscountAmount === undefined) {
    return percentageDiscount;
  }

  const maximumDiscount = Number(maxDiscountAmount);
  if (!Number.isFinite(maximumDiscount) || maximumDiscount <= 0) {
    return 0;
  }

  return Math.min(percentageDiscount, maximumDiscount);
};
