export const calculatePrimaryShareIssuance = ({
  preMoneyValuation,
  investmentAmount,
  totalPreShares,
  hasExistingPartners = false,
  initialShareCount = 100000,
}) => {
  const postMoneyValuation = preMoneyValuation + investmentAmount;

  if (preMoneyValuation === 0) {
    if (hasExistingPartners) {
      const error = new Error("A zero pre-money valuation is only allowed when the company has no existing shareholders.");
      error.statusCode = 400;
      throw error;
    }
    const newSharesIssued = initialShareCount;
    return {
      postMoneyValuation,
      totalPreShares: 0,
      newSharesIssued,
      totalPostShares: newSharesIssued,
      sharePrice: Number((investmentAmount / newSharesIssued).toFixed(8)),
      investorOwnershipPct: 100,
    };
  }

  const sharePrice = Number((preMoneyValuation / totalPreShares).toFixed(4));
  const newSharesIssued = Number((investmentAmount / sharePrice).toFixed(2));
  const totalPostShares = Number((totalPreShares + newSharesIssued).toFixed(2));

  return {
    postMoneyValuation,
    totalPreShares,
    newSharesIssued,
    totalPostShares,
    sharePrice,
    investorOwnershipPct: Number(((investmentAmount / postMoneyValuation) * 100).toFixed(2)),
  };
};
