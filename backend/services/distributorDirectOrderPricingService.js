import {
  applyPercentagePriceDiscount,
  decimalFromStoredFloat,
} from "./checkoutPricingService.js";
import { serializeAccountingDecimal } from "./accountingDecimal.js";

export const resolveDistributorDirectSalePrice = ({
  price,
  productDiscount = 0,
  applyProductDiscount = false,
} = {}) => {
  if (typeof applyProductDiscount !== "boolean") {
    throw Object.assign(new TypeError("Apply product discount must be true or false."), {
      code: "INVALID_PRODUCT_DISCOUNT_SELECTION",
      statusCode: 400,
    });
  }

  const catalogUnitPrice = decimalFromStoredFloat(price, "Product price");
  const productDiscountPercentage = decimalFromStoredFloat(productDiscount, "Product discount");
  if (
    catalogUnitPrice.isNegative() ||
    productDiscountPercentage.isNegative() ||
    productDiscountPercentage.greaterThan(100)
  ) {
    throw Object.assign(new Error("Product price or discount is outside the supported range."), {
      code: "INVALID_PRODUCT_DISCOUNT",
      statusCode: 409,
    });
  }

  const productDiscountedUnitPrice = applyPercentagePriceDiscount(
    catalogUnitPrice.toString(),
    productDiscountPercentage.toString(),
  );
  const hasAppliedProductDiscount = applyProductDiscount && productDiscountPercentage.greaterThan(0);
  const appliedDiscountPercentage = hasAppliedProductDiscount
    ? productDiscountPercentage
    : decimalFromStoredFloat(0);
  const effectiveUnitPrice = hasAppliedProductDiscount
    ? productDiscountedUnitPrice
    : catalogUnitPrice;

  return {
    catalogUnitPrice: serializeAccountingDecimal(catalogUnitPrice),
    productDiscountPercentage: serializeAccountingDecimal(productDiscountPercentage),
    appliedDiscountPercentage: serializeAccountingDecimal(appliedDiscountPercentage),
    productDiscountedUnitPrice: serializeAccountingDecimal(productDiscountedUnitPrice),
    effectiveUnitPrice: serializeAccountingDecimal(effectiveUnitPrice),
    discountSource: hasAppliedProductDiscount
      ? "PRODUCT"
      : "BASE",
  };
};
