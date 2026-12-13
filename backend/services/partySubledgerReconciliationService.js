const PARTY_CONTROL_ACCOUNTS = [
  { side: "RECEIVABLE", sourceTypes: ["NCM_COD_SALE"], accountCode: "1170", label: "NCM COD receivable" },
  {
    side: "RECEIVABLE",
    sourceTypes: ["DISTRIBUTOR_COD_SALE", "DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"],
    accountCode: "1190",
    label: "Distributor COD and hub-sale receivables",
  },
  { side: "RECEIVABLE", sourceTypes: ["DISTRIBUTOR_DAMAGE_LOSS_CLAIM"], accountCode: "1195", label: "Distributor damage/loss receivable" },
  { side: "PAYABLE", sourceTypes: ["NCM_CARRIER_FEE"], accountCode: "2180", label: "NCM carrier payable" },
  {
    side: "PAYABLE",
    sourceTypes: ["DISTRIBUTOR_DELIVERY_EARNING", "DISTRIBUTOR_DAMAGE_LOSS_CLAIM"],
    accountCode: "2190",
    label: "Distributor payable",
  },
];

export const buildPartySubledgerReconciliation = ({ documentGroups = [], accounts = [] } = {}) => {
  const balancesByCode = new Map(accounts.map((account) => [
    String(account.accountCode),
    Number(account.currentBalance || 0),
  ]));

  return PARTY_CONTROL_ACCOUNTS.map((control) => {
    const groups = documentGroups.filter((item) => item.side === control.side && control.sourceTypes.includes(item.sourceType));
    const subledgerTotal = groups.reduce((total, item) => {
      const amount = Number(item?._sum?.remainingAmount || 0);
      return total + (item.documentType === "CREDIT_NOTE" ? -amount : amount);
    }, 0);
    const documentCount = groups.reduce((total, item) => total + Number(item?._count?._all || 0), 0);
    const glControlBalance = balancesByCode.get(control.accountCode) || 0;
    const variance = Number((glControlBalance - subledgerTotal).toFixed(2));
    return {
      side: control.side,
      sourceType: control.sourceTypes.length === 1 ? control.sourceTypes[0] : control.sourceTypes,
      label: control.label,
      controlAccountCode: control.accountCode,
      glControlBalance,
      subledgerTotal: Number(subledgerTotal.toFixed(2)),
      documentCount,
      variance,
      isReconciled: Math.abs(variance) <= 0.05,
      coverageStatus: "SOURCE_SCOPED",
    };
  });
};
