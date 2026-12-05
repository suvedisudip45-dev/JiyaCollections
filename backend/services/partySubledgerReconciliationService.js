import { Prisma } from "@prisma/client";
import { ACCOUNTING_CONTROL_DOCUMENT_SCOPES } from "./accountingControlDocumentScopes.js";

const decimal = (value) => new Prisma.Decimal(String(value ?? 0));

export const buildPartySubledgerReconciliation = ({ documentGroups = [], accounts = [] } = {}) => {
  const balancesByCode = new Map(accounts.map((account) => [
    String(account.accountCode),
    decimal(account.currentBalance),
  ]));

  return ACCOUNTING_CONTROL_DOCUMENT_SCOPES.map((scope) => {
    const subledgerTotal = documentGroups.reduce((total, group) => {
      const source = scope.sources.find((item) =>
        item.side === group.side &&
        item.sourceType === group.sourceType &&
        (!item.documentType || item.documentType === group.documentType)
      );
      if (!source) return total;

      const amount = decimal(group._sum?.remainingAmount);
      return group.documentType === "CREDIT_NOTE" ? total.minus(amount) : total.plus(amount);
    }, new Prisma.Decimal(0));
    const accountExists = balancesByCode.has(scope.accountCode);
    const glControlBalance = balancesByCode.get(scope.accountCode) || new Prisma.Decimal(0);
    const variance = glControlBalance.minus(subledgerTotal).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const sourceScopedMatch = accountExists && variance.isZero();

    return {
      side: [...new Set(scope.sources.map((source) => source.side))].join(" + "),
      sourceType: scope.sources.map((source) => source.sourceType).join(", "),
      label: scope.label,
      controlAccountCode: scope.accountCode,
      accountExists,
      glControlBalance: glControlBalance.toFixed(2),
      subledgerTotal: subledgerTotal.toFixed(2),
      documentCount: documentGroups.reduce((count, group) => {
        const source = scope.sources.find((item) =>
          item.side === group.side &&
          item.sourceType === group.sourceType &&
          (!item.documentType || item.documentType === group.documentType)
        );
        return source ? count + Number(group._count?._all || 0) : count;
      }, 0),
      variance: variance.toFixed(2),
      isReconciled: null,
      isSourceScopedMatch: sourceScopedMatch,
      varianceBasis: "FULL_GL_CONTROL_VS_SOURCE_SCOPED_DOCUMENTS",
      coverageStatus: scope.coverageStatus,
      includedSources: scope.sources,
    };
  });
};
