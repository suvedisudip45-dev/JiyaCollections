export const buildNcmOperationalExceptions = ({
  deliveries = [],
  settlements = [],
  codDocuments = [],
} = {}) => {
  const exceptions = [];
  const settlementsByDelivery = new Map(settlements.map((settlement) => [settlement.deliveryOrderId, settlement]));

  for (const delivery of deliveries) {
    const settlement = settlementsByDelivery.get(delivery.id);
    const paymentStatus = String(delivery.ncmPaymentStatus || "").trim().toUpperCase();
    if (!settlement) continue;
    if (!paymentStatus || paymentStatus === "NOT_REPORTED" || paymentStatus === "UNKNOWN") {
      exceptions.push({
        code: "NCM_PAYMENT_STATUS_UNKNOWN",
        severity: "HIGH",
        deliveryOrderId: delivery.id,
        ncmOrderId: delivery.ncmOrderId,
        message: "NCM payment status is not confirmed.",
      });
    }
    if (["PENDING", "COD_RECEIVED"].includes(settlement.settlementState) && settlement.ncmTicketId == null) {
      exceptions.push({
        code: "NCM_SETTLEMENT_TICKET_MISSING",
        severity: "MEDIUM",
        deliveryOrderId: delivery.id,
        ncmOrderId: delivery.ncmOrderId,
        message: "Local settlement is pending but no NCM ticket is linked.",
      });
    }
  }

  const exchangeCodDocuments = codDocuments.filter((document) =>
    String(document.sourceId || "").startsWith("EXCHANGE-"),
  );
  for (const document of exchangeCodDocuments) {
    if (Number(document.remainingAmount || 0) <= 0) continue;
    if (!document.partyId) {
      exceptions.push({
        code: "NCM_EXCHANGE_DOCUMENT_PARTY_MISSING",
        severity: "HIGH",
        documentId: document.id,
        message: "Open exchange COD document has no accounting party.",
      });
    }
  }

  return {
    count: exceptions.length,
    highCount: exceptions.filter((exception) => exception.severity === "HIGH").length,
    exceptions: exceptions.sort((left, right) =>
      left.severity.localeCompare(right.severity) ||
      left.code.localeCompare(right.code),
    ),
  };
};
