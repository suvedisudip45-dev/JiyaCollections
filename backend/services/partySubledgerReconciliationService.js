import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  serializeAccountingDecimal,
  subtractDecimals,
} from "./accountingDecimal.js";

const PARTY_CONTROL_ACCOUNTS = [
  {
    side: "RECEIVABLE",
    sourceTypes: ["NCM_COD_SALE", "NCM_RETURN_REFUND", "NCM_RETURN_REFUND_SHORTFALL"],
    accountCode: "1170",
    label: "NCM COD receivable and return refunds",
  },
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
    sourceTypes: ["NCM_REMITTANCE_VARIANCE", "NCM_RETURN_REFUND_VARIANCE"],
    accountCode: "2185",
    label: "NCM remittance variance and return refund payable",
  },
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
    accountingDecimal(account.currentBalance ?? "0", "GL control balance"),
  ]));

  return PARTY_CONTROL_ACCOUNTS.map((control) => {
    const groups = documentGroups.filter((item) => item.side === control.side && control.sourceTypes.includes(item.sourceType));
    const subledgerTotal = groups.reduce((total, item) => {
      const amount = accountingDecimal(item?._sum?.remainingAmount ?? "0", "Open document balance");
      return item.documentType === "CREDIT_NOTE"
        ? subtractDecimals(total, amount)
        : addDecimals(total, amount);
    }, accountingDecimal("0"));
    const documentCount = groups.reduce((total, item) => total + Number(item?._count?._all || 0), 0);
    const accountExists = balancesByCode.has(control.accountCode);
    const glControlBalance = balancesByCode.get(control.accountCode) ?? accountingDecimal("0");
    const variance = subtractDecimals(glControlBalance, subledgerTotal);
    const balanceMatches = compareDecimals(glControlBalance, subledgerTotal) === 0;
    const coverageStatus = accountExists ? "SOURCE_SCOPED" : "ACCOUNT_MISSING";

    return {
      side: control.side,
      sourceType: control.sourceTypes.length === 1 ? control.sourceTypes[0] : control.sourceTypes,
      label: control.label,
      controlAccountCode: control.accountCode,
      glControlBalance: serializeAccountingDecimal(glControlBalance),
      subledgerTotal: serializeAccountingDecimal(subledgerTotal),
      documentCount,
      variance: serializeAccountingDecimal(variance),
      balanceMatches,
      isReconciled: coverageStatus === "COMPLETE" && balanceMatches,
      coverageStatus,
    };
  });
};
