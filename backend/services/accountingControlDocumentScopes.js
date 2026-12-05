export const ACCOUNTING_CONTROL_DOCUMENT_SCOPES = [
  {
    accountCode: "1130",
    label: "Customer and collaboration receivables",
    sources: [
      { side: "RECEIVABLE", sourceType: "DIRECT_ORDER_RECEIVABLE" },
      { side: "RECEIVABLE", sourceType: "COLLABORATION_FEE" },
    ],
  },
  {
    accountCode: "1170",
    label: "NCM COD receivable",
    sources: [
      { side: "RECEIVABLE", sourceType: "NCM_COD_SALE" },
    ],
  },
  {
    accountCode: "1190",
    label: "Distributor COD receivable",
    sources: [
      { side: "RECEIVABLE", sourceType: "DISTRIBUTOR_COD_SALE" },
    ],
  },
  {
    accountCode: "2160",
    label: "Manufacturer payable",
    sources: [
      { side: "PAYABLE", sourceType: "MANUFACTURER_PRODUCTION" },
      { side: "PAYABLE", sourceType: "MANUFACTURER_LOGISTICS" },
      { side: "PAYABLE", sourceType: "MANUFACTURER_DELIVERY_COGS" },
      {
        side: "RECEIVABLE",
        sourceType: "MANUFACTURER_DELIVERY_RETURN",
        documentType: "CREDIT_NOTE",
      },
    ],
  },
  {
    accountCode: "2180",
    label: "NCM carrier payable",
    sources: [
      { side: "PAYABLE", sourceType: "NCM_CARRIER_FEE" },
    ],
  },
  {
    accountCode: "2190",
    label: "Distributor payable",
    sources: [
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_SERVICE_EARNING" },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_TARGET_BONUS" },
      { side: "PAYABLE", sourceType: "DISTRIBUTOR_CUSTOMER_REFUND" },
      {
        side: "PAYABLE",
        sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL",
        documentType: "CREDIT_NOTE",
      },
    ],
  },
].map((scope) => ({
  ...scope,
  sources: scope.sources.map((source) => ({ ...source })),
  coverageStatus: "SOURCE_SCOPED",
}));

export const getAccountingControlDocumentScope = (accountCode) =>
  ACCOUNTING_CONTROL_DOCUMENT_SCOPES.find((scope) => scope.accountCode === String(accountCode)) || null;

export const getScopedAccountingDocumentWhere = (scope, { partyType = null } = {}) => ({
  status: { in: ["OPEN", "PARTIALLY_PAID"] },
  OR: scope.sources.map((source) => ({
    side: source.side,
    sourceType: source.sourceType,
    ...(source.documentType ? { documentType: source.documentType } : {}),
    ...(partyType
      ? { party: { is: { partyType: String(partyType).toUpperCase() } } }
      : {}),
  })),
});

export const getAccountingDocumentSourceTypes = () => [
  ...new Set(ACCOUNTING_CONTROL_DOCUMENT_SCOPES.flatMap((scope) =>
    scope.sources.map((source) => source.sourceType)
  )),
];
