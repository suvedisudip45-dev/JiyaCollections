import { Prisma } from "@prisma/client";

export const getExchangeCustomerSettlementAmount = (exchangeRequest) => {
  if (exchangeRequest?.customerSettlementAmountOverride !== null &&
      exchangeRequest?.customerSettlementAmountOverride !== undefined) {
    return new Prisma.Decimal(String(exchangeRequest.customerSettlementAmountOverride))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  }
  return new Prisma.Decimal(String(exchangeRequest?.priceDifference ?? 0))
    .plus(String(exchangeRequest?.customerExchangeCharge ?? 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

export const allocateExchangeSettlementOverride = ({
  itemPriceDifference,
  customerExchangeCharge,
  settlementAmount,
}) => {
  const itemDifference = new Prisma.Decimal(String(itemPriceDifference));
  const exchangeCharge = new Prisma.Decimal(String(customerExchangeCharge));
  const targetSettlement = new Prisma.Decimal(String(settlementAmount));
  const minimumProductDifference = Prisma.Decimal.min(itemDifference, 0);
  const maximumProductDifference = Prisma.Decimal.max(itemDifference, 0);
  const productDifference = Prisma.Decimal.max(
    minimumProductDifference,
    Prisma.Decimal.min(
      maximumProductDifference,
      targetSettlement.minus(exchangeCharge),
    ),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const allocatedCharge = targetSettlement.minus(productDifference)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (allocatedCharge.isNegative() || allocatedCharge.greaterThan(exchangeCharge)) {
    throw new Error("The exchange settlement override cannot be allocated to the approved product difference and customer charge.");
  }
  return {
    accountingProductDifference: productDifference,
    accountingExchangeCharge: allocatedCharge,
  };
};
