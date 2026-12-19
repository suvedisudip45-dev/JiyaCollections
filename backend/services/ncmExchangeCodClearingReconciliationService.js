const rounded = (amount) => Number(Number(amount || 0).toFixed(2));

export const buildNcmExchangeCodClearingReconciliation = ({
  journalLines = [],
  exchangeCodDocuments = [],
  exchangeRequests = [],
} = {}) => {
  const clearingLines = journalLines.filter((line) =>
    line.account?.accountCode === "2186" &&
    ["POSTED", undefined, null].includes(line.journalEntry?.status),
  );
  const credited = clearingLines.reduce((total, line) => total + Number(line.credit || 0), 0);
  const debited = clearingLines.reduce((total, line) => total + Number(line.debit || 0), 0);
  const glNetCredit = rounded(credited - debited);

  const openDocuments = exchangeCodDocuments.filter((document) =>
    ["OPEN", "PARTIALLY_PAID"].includes(document.status),
  );
  const openDocumentBalance = rounded(openDocuments.reduce(
    (total, document) => total + Number(document.remainingAmount || 0),
    0,
  ));

  const deliveredPositiveExchanges = exchangeRequests.filter((request) =>
    request.deliveryRoute === "NCM" &&
    request.replacementStatus === "DELIVERED" &&
    Number(request.priceDifferenceCodAmount || 0) > 0 &&
    !["COMPLETED", "CANCELLED", "REJECTED"].includes(String(request.status || "").toUpperCase()),
  );
  const sourceExpected = rounded(deliveredPositiveExchanges.reduce(
    (total, request) => total + Number(request.priceDifferenceCodAmount || 0),
    0,
  ));
  const documentVariance = rounded(openDocumentBalance - glNetCredit);
  const sourceVariance = rounded(sourceExpected - glNetCredit);
  const isReconciled = Math.abs(documentVariance) <= 0.05 &&
    Math.abs(sourceVariance) <= 0.05;

  return {
    coverageStatus: "SOURCE_SCOPED",
    glNetCredit,
    openDocumentBalance,
    sourceExpected,
    documentVariance,
    sourceVariance,
    sourceCount: deliveredPositiveExchanges.length,
    documentCount: openDocuments.length,
    isReconciled,
    status: isReconciled ? "MATCH" : "REVIEW",
    coverageNote: "Compares 2186 posted clearing lines with open NCM exchange COD documents and delivered positive-COD exchange requests. It does not establish complete historical exchange-accounting or external carrier settlement coverage.",
  };
};
