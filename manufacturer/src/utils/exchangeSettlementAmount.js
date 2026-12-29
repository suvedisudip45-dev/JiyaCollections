export const getExchangeSettlementAmount = (request = {}) => {
  const override = request.customerSettlementAmountOverride;
  const amountCents = override !== null && override !== undefined
    ? Math.round(Number(override) * 100)
    : Math.round(Number(request.priceDifference || 0) * 100) +
      Math.round(Number(request.customerExchangeCharge || 0) * 100);
  return amountCents / 100;
};
