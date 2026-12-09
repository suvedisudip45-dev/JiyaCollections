import { Prisma } from "@prisma/client";

export const getExchangeCustomerSettlementAmount = (exchangeRequest) => (
  new Prisma.Decimal(String(exchangeRequest?.priceDifference ?? 0))
    .plus(String(exchangeRequest?.customerExchangeCharge ?? 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
);
