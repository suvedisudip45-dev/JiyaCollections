import {
  accountingDecimal,
  addDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";

const REFUND_PAYABLE_SOURCES = {
  CUSTOMER_REFUND: {
    journalSourceType: "SALES_RETURN",
    journalSourceId: (referenceId) => referenceId,
    label: "Customer return refund",
  },
  CUSTOMER_EXCHANGE_REFUND: {
    journalSourceType: "ORDER_EXCHANGE",
    journalSourceId: (referenceId) => `EXCHANGE-${referenceId}`,
    label: "Customer exchange downgrade refund",
  },
};
const zero = () => accountingDecimal("0");
const rounded = (amount) => quantizeNprAmount(amount).toNumber();

export const buildCustomerRefundPayableReconciliation = ({
  journalLines = [],
  payables = [],
} = {}) => {
  const rowsBySource = new Map();
  const getRow = (referenceType, referenceId) => {
    const key = `${referenceType}:${referenceId}`;
    if (!rowsBySource.has(key)) {
      rowsBySource.set(key, {
        referenceType,
        sourceId: referenceId,
        journalPayable: zero(),
        payableOriginal: zero(),
        payableOutstanding: zero(),
        payablePaid: zero(),
        journalLineCount: 0,
        payableCount: 0,
      });
    }
    return rowsBySource.get(key);
  };

  for (const [referenceType, source] of Object.entries(REFUND_PAYABLE_SOURCES)) {
    for (const line of journalLines) {
      if (line.journalEntry?.sourceType !== source.journalSourceType) continue;
      const sourceId = line.journalEntry?.sourceId;
      const referenceId = referenceType === "CUSTOMER_REFUND"
        ? sourceId
        : String(sourceId || "").startsWith("EXCHANGE-")
          ? String(sourceId).slice("EXCHANGE-".length)
          : null;
      if (!referenceId) continue;
      const netPayable = subtractDecimals(
        accountingDecimal(String(line.credit ?? 0), "Refund payable journal credit"),
        accountingDecimal(String(line.debit ?? 0), "Refund payable journal debit"),
      );
      if (netPayable.isZero()) continue;
      const row = getRow(referenceType, referenceId);
      row.journalPayable = addDecimals(row.journalPayable, netPayable);
      row.journalLineCount += 1;
    }
  }

  for (const payable of payables) {
    if (!REFUND_PAYABLE_SOURCES[payable.referenceType] || !payable.referenceId) continue;
    const row = getRow(payable.referenceType, payable.referenceId);
    row.payableOriginal = addDecimals(
      row.payableOriginal,
      accountingDecimal(String(payable.totalAmount ?? 0), "Refund payable original amount"),
    );
    row.payableOutstanding = addDecimals(
      row.payableOutstanding,
      accountingDecimal(String(payable.remainingBalance ?? 0), "Refund payable outstanding amount"),
    );
    row.payablePaid = addDecimals(
      row.payablePaid,
      accountingDecimal(String(payable.paidAmount ?? 0), "Refund payable paid amount"),
    );
    row.payableCount += 1;
  }

  const rows = [...rowsBySource.values()]
    .map((row) => {
      const source = REFUND_PAYABLE_SOURCES[row.referenceType];
      const journalPayable = quantizeNprAmount(row.journalPayable);
      const payableOriginal = quantizeNprAmount(row.payableOriginal);
      const variance = quantizeNprAmount(
        subtractDecimals(payableOriginal, journalPayable),
      );
      return {
        ...row,
        label: source.label,
        journalSourceType: source.journalSourceType,
        journalSourceId: source.journalSourceId(row.sourceId),
        journalPayable: rounded(journalPayable),
        payableOriginal: rounded(payableOriginal),
        payableOutstanding: rounded(row.payableOutstanding),
        payablePaid: rounded(row.payablePaid),
        variance: rounded(variance),
        isReconciled: row.payableCount === 1 && variance.isZero(),
        status: row.payableCount === 1 && variance.isZero() ? "MATCH" : "REVIEW",
      };
    })
    .sort((left, right) =>
      left.referenceType.localeCompare(right.referenceType) ||
      left.sourceId.localeCompare(right.sourceId)
    );

  const journalPayable = quantizeNprAmount(
    rows.reduce(
      (sum, row) => addDecimals(sum, accountingDecimal(String(row.journalPayable))),
      zero(),
    ),
  );
  const payableOriginal = quantizeNprAmount(
    rows.reduce(
      (sum, row) => addDecimals(sum, accountingDecimal(String(row.payableOriginal))),
      zero(),
    ),
  );
  const variance = quantizeNprAmount(subtractDecimals(payableOriginal, journalPayable));
  const unmatchedCount = rows.filter((row) => !row.isReconciled).length;
  const sourceCount = rows.length;

  return {
    coverageStatus: "SOURCE_SCOPED",
    journalPayable: rounded(journalPayable),
    payableOriginal: rounded(payableOriginal),
    payableOutstanding: rounded(
      rows.reduce(
        (sum, row) => addDecimals(sum, accountingDecimal(String(row.payableOutstanding))),
        zero(),
      ),
    ),
    payablePaid: rounded(
      rows.reduce(
        (sum, row) => addDecimals(sum, accountingDecimal(String(row.payablePaid))),
        zero(),
      ),
    ),
    variance: rounded(variance),
    sourceCount,
    unmatchedCount,
    isReconciled: sourceCount > 0 && unmatchedCount === 0,
    coverageNote: "Compares platform-funded customer return and exchange downgrade refund AP originals with source-linked 2110/2140 journal credits. Paid/open AP balances are shown, but payment clearing, distributor-funded refunds, legacy AP, and other AP sources are not reconciled here.",
    sources: rows,
  };
};
