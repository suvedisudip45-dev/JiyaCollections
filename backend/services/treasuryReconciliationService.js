import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import {
  accountingDecimal,
  addDecimals,
  subtractDecimals,
} from "./accountingDecimal.js";

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_CSV_ROWS = 10000;
const VARIANCE_TOLERANCE = "0.01";
const KATHMANDU_OFFSET_MS = 345 * 60 * 1000;

const inputError = (message, code = "INVALID_RECONCILIATION_INPUT") =>
  Object.assign(new Error(message), { statusCode: 400, code });

const normalizeMoney = (value, label, { blankAsZero = false } = {}) => {
  const raw = String(value ?? "").trim();
  if (!raw && blankAsZero) return "0.00";
  if (!raw) throw inputError(`${label} is required.`);

  const withoutCurrency = raw.replace(/^(?:NPR|Rs\.?)\s*/i, "").replace(/\s/g, "");
  const parenthesized = withoutCurrency.startsWith("(") && withoutCurrency.endsWith(")");
  const numeric = parenthesized
    ? withoutCurrency.slice(1, -1)
    : withoutCurrency;
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.\d{1,2})?$/.test(numeric)) {
    throw inputError(`${label} must be a valid amount with no more than two decimal places.`);
  }
  const integerDigits = numeric.replace(/^[+-]/, "").replace(/,/g, "").split(".")[0].replace(/^0+/, "").length;
  if (integerDigits > 18) throw inputError(`${label} exceeds the supported NPR amount range.`);
  const signedValue = parenthesized ? `-${numeric.replace(/,/g, "")}` : numeric.replace(/,/g, "");
  return accountingDecimal(signedValue, label).toFixed(2);
};

const parseDate = (value, label) => {
  const raw = String(value ?? "").trim();
  if (!raw) throw inputError(`${label} is required.`);

  let year;
  let month;
  let day;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  const dayFirst = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (iso) {
    [, year, month, day] = iso.map(Number);
  } else if (dayFirst) {
    [, day, month, year] = dayFirst.map(Number);
  } else {
    throw inputError(`${label} must use YYYY-MM-DD or DD/MM/YYYY format.`);
  }
  if (year < 1000 || year > 9999) throw inputError(`${label} must use a year from 1000 to 9999.`);

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw inputError(`${label} is not a valid calendar date.`);
  }
  return date;
};

const parseCsv = (csvText) => {
  if (typeof csvText !== "string" || !csvText.trim()) {
    throw inputError("CSV content is required.");
  }
  if (Buffer.byteLength(csvText, "utf8") > MAX_CSV_BYTES) {
    throw inputError("CSV files must be 5 MB or smaller.");
  }

  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < csvText.length; index += 1) {
    const character = csvText[index];
    if (quoted) {
      if (character === '"' && csvText[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && csvText[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (quoted) throw inputError("CSV contains an unterminated quoted field.");
  row.push(field);
  if (row.some((cell) => cell.trim())) rows.push(row);
  if (rows.length < 2) throw inputError("CSV must contain a header and at least one statement row.");
  if (rows.length - 1 > MAX_CSV_ROWS) throw inputError(`CSV cannot exceed ${MAX_CSV_ROWS} statement rows.`);

  const headers = rows[0].map((header, index) =>
    index === 0 ? header.trim().replace(/^\uFEFF/, "") : header.trim(),
  );
  if (headers.some((header) => !header)) throw inputError("CSV header names cannot be empty.");
  const uniqueHeaders = new Set(headers.map((header) => header.toLocaleLowerCase()));
  if (uniqueHeaders.size !== headers.length) throw inputError("CSV header names must be unique.");
  const statementRows = rows.slice(1).map((cells, rowIndex) => {
    if (cells.length !== headers.length) {
      throw inputError(`CSV row ${rowIndex + 2} has a different number of columns than the header.`);
    }
    return Object.fromEntries(headers.map((header, index) => [header, cells[index]]));
  });
  return { headers, rows: statementRows };
};

const cleanFileName = (value) => {
  const cleaned = String(value || "statement.csv")
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 191);
  return cleaned || "statement.csv";
};

const resolveColumn = (mapping, key, headers, required = false) => {
  const column = typeof mapping?.[key] === "string" ? mapping[key].trim() : "";
  if (required && !column) throw inputError(`Map a CSV column for ${key}.`);
  if (column && !headers.includes(column)) {
    throw inputError(`The mapped ${key} column is not present in the CSV header.`);
  }
  return column || null;
};

const parseMappedRows = (parsedCsv, mapping) => {
  const dateColumn = resolveColumn(mapping, "date", parsedCsv.headers, true);
  const amountColumn = resolveColumn(mapping, "amount", parsedCsv.headers);
  const debitColumn = resolveColumn(mapping, "debit", parsedCsv.headers);
  const creditColumn = resolveColumn(mapping, "credit", parsedCsv.headers);
  const descriptionColumn = resolveColumn(mapping, "description", parsedCsv.headers);
  const referenceColumn = resolveColumn(mapping, "reference", parsedCsv.headers);
  const balanceColumn = resolveColumn(mapping, "balance", parsedCsv.headers);
  if (Boolean(amountColumn) === Boolean(debitColumn || creditColumn)) {
    throw inputError("Map either one signed amount column or at least one debit/credit column, but not both.");
  }

  return parsedCsv.rows.map((row, index) => {
    let amount;
    if (amountColumn) {
      amount = normalizeMoney(row[amountColumn], `Amount on CSV row ${index + 2}`);
    } else {
      const debit = normalizeMoney(row[debitColumn], `Debit on CSV row ${index + 2}`, { blankAsZero: true });
      const credit = normalizeMoney(row[creditColumn], `Credit on CSV row ${index + 2}`, { blankAsZero: true });
      if (accountingDecimal(debit).lt(0) || accountingDecimal(credit).lt(0)) {
        throw inputError(`CSV row ${index + 2} cannot use negative debit or credit values.`);
      }
      if (accountingDecimal(debit).gt(0) && accountingDecimal(credit).gt(0)) {
        throw inputError(`CSV row ${index + 2} cannot have both debit and credit amounts.`);
      }
      if (accountingDecimal(debit).isZero() && accountingDecimal(credit).isZero()) {
        throw inputError(`CSV row ${index + 2} must have a non-zero debit or credit amount.`);
      }
      amount = accountingDecimal(debit).gt(0)
        ? accountingDecimal(debit).negated().toFixed(2)
        : credit;
    }
    return {
      lineNumber: index + 1,
      transactionDate: parseDate(row[dateColumn], `Date on CSV row ${index + 2}`),
      description: descriptionColumn ? String(row[descriptionColumn] || "").trim().slice(0, 255) || null : null,
      reference: referenceColumn ? String(row[referenceColumn] || "").trim().slice(0, 191) || null : null,
      amount,
      runningBalance: balanceColumn && String(row[balanceColumn] || "").trim()
        ? normalizeMoney(row[balanceColumn], `Balance on CSV row ${index + 2}`)
        : null,
    };
  });
};

const accountMovementFor = (transaction, financialAccountId) => {
  const amount = accountingDecimal(transaction.amount, "Treasury transaction amount");
  if (transaction.fromAccountId === financialAccountId && transaction.toAccountId === financialAccountId) {
    return accountingDecimal("0");
  }
  if (transaction.fromAccountId === financialAccountId) return amount.negated();
  if (transaction.toAccountId === financialAccountId) return amount;
  return null;
};

const kathmanduDateKey = (value) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (name) => parts.find((entry) => entry.type === name)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
};

const getKathmanduPeriodRange = (start, end) => ({
  start: new Date(start.getTime() - KATHMANDU_OFFSET_MS),
  endExclusive: new Date(end.getTime() + 86400000 - KATHMANDU_OFFSET_MS),
});

const normalizeReference = (value) => String(value || "").trim().toLocaleLowerCase();
const addIndexedTransaction = (index, key, transactionId) => {
  const bucket = index.get(key) || new Set();
  bucket.add(transactionId);
  index.set(key, bucket);
};
const removeIndexedTransaction = (index, key, transactionId) => {
  const bucket = index.get(key);
  if (!bucket) return;
  bucket.delete(transactionId);
  if (bucket.size === 0) index.delete(key);
};

const summarizeBankReconciliation = ({ lines, transactions, financialAccountId, statementOpeningBalance, statementClosingBalance, bookOpeningBalance }) => {
  const statementMovement = addDecimals(...lines.map((line) => line.amount));
  const statementMovementVariance = subtractDecimals(
    subtractDecimals(statementClosingBalance, statementOpeningBalance),
    statementMovement,
  );
  const remainingTransactions = new Set(transactions.map((transaction) => transaction.id));
  const movementIndex = new Map();
  const referenceIndex = new Map();
  const transactionKeys = new Map();
  for (const transaction of transactions) {
    const movement = accountMovementFor(transaction, financialAccountId);
    if (!movement) continue;
    const dateKey = kathmanduDateKey(transaction.date);
    const baseKey = JSON.stringify([dateKey, movement.toFixed(2)]);
    const referenceKeys = [...new Set([
      transaction.externalPaymentReference,
      transaction.invoiceNumber,
      transaction.referenceId,
    ].map(normalizeReference).filter(Boolean))]
      .map((reference) => JSON.stringify([baseKey, reference]));
    transactionKeys.set(transaction.id, { baseKey, referenceKeys });
    addIndexedTransaction(movementIndex, baseKey, transaction.id);
    referenceKeys.forEach((key) => addIndexedTransaction(referenceIndex, key, transaction.id));
  }
  let matchedLineCount = 0;
  let unmatchedStatementLineCount = 0;
  for (const line of lines) {
    const lineDate = line.transactionDate.toISOString().slice(0, 10);
    const baseKey = JSON.stringify([lineDate, line.amount]);
    const candidateBucket = line.reference
      ? referenceIndex.get(JSON.stringify([baseKey, normalizeReference(line.reference)]))
      : movementIndex.get(baseKey);
    const matchedTransactionId = candidateBucket?.size === 1
      ? candidateBucket.values().next().value
      : null;
    if (matchedTransactionId && remainingTransactions.has(matchedTransactionId)) {
      remainingTransactions.delete(matchedTransactionId);
      const keys = transactionKeys.get(matchedTransactionId);
      removeIndexedTransaction(movementIndex, keys.baseKey, matchedTransactionId);
      keys.referenceKeys.forEach((key) => removeIndexedTransaction(referenceIndex, key, matchedTransactionId));
      matchedLineCount += 1;
      line.matchedCashTransactionId = matchedTransactionId;
      line.matchMethod = "AUTO";
    } else {
      line.matchedCashTransactionId = null;
      line.matchMethod = null;
      unmatchedStatementLineCount += 1;
    }
  }

  const bookMovement = addDecimals(
    ...transactions.map((transaction) => accountMovementFor(transaction, financialAccountId)),
  );
  const outstandingBookTransactions = transactions.filter((transaction) => remainingTransactions.has(transaction.id));
  const outstandingBookMovement = addDecimals(
    ...outstandingBookTransactions.map((transaction) => accountMovementFor(transaction, financialAccountId)),
  );
  const bookClosingBalance = addDecimals(bookOpeningBalance, bookMovement);
  const adjustedStatementClosingBalance = addDecimals(statementClosingBalance, outstandingBookMovement);
  const adjustedBalanceVariance = subtractDecimals(bookClosingBalance, adjustedStatementClosingBalance);
  const status = unmatchedStatementLineCount === 0 &&
    statementMovementVariance.abs().lte(VARIANCE_TOLERANCE) &&
    adjustedBalanceVariance.abs().lte(VARIANCE_TOLERANCE)
    ? "RECONCILED"
    : "VARIANCE";

  return {
    status,
    summary: {
      statementLineCount: lines.length,
      matchedLineCount,
      unmatchedStatementLineCount,
      totalStatementMovement: statementMovement.toFixed(2),
      statementMovementVariance: statementMovementVariance.toFixed(2),
      bookTransactionCount: transactions.length,
      totalBookMovement: bookMovement.toFixed(2),
      bookClosingBalance: bookClosingBalance.toFixed(2),
      outstandingBookTransactionCount: outstandingBookTransactions.length,
      outstandingBookMovement: outstandingBookMovement.toFixed(2),
      adjustedBalanceVariance: adjustedBalanceVariance.toFixed(2),
      unmatchedBookTransactions: outstandingBookTransactions.map((transaction) => ({
        id: transaction.id,
        date: kathmanduDateKey(transaction.date),
        amount: accountMovementFor(transaction, financialAccountId).toFixed(2),
        reference: transaction.externalPaymentReference || transaction.invoiceNumber || transaction.referenceId || null,
      })),
    },
    lines,
  };
};

const parsePeriod = (value, label) => {
  const date = parseDate(value, label);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

const ensureAccount = async (client, financialAccountId, requiredType = null) => {
  if (typeof financialAccountId !== "string" || !financialAccountId.trim()) {
    throw inputError("Select a Treasury account.");
  }
  const account = await client.financialAccount.findUnique({ where: { id: financialAccountId } });
  if (!account || account.status !== "ACTIVE") throw inputError("The selected Treasury account is unavailable.");
  if (account.currency !== "NPR") {
    throw inputError("Treasury reconciliation currently supports NPR accounts only.");
  }
  if (requiredType && account.accountType !== requiredType) {
    throw inputError(`Cash counts are only available for ${requiredType.toLowerCase()} accounts.`);
  }
  return account;
};

export const previewTreasuryStatementCsv = (csvText) => {
  const parsed = parseCsv(csvText);
  return {
    headers: parsed.headers,
    previewRows: parsed.rows.slice(0, 5),
    rowCount: parsed.rows.length,
  };
};

export const createBankStatementReconciliation = async ({
  financialAccountId,
  periodStart,
  periodEnd,
  statementOpeningBalance,
  statementClosingBalance,
  bookOpeningBalance,
  csvText,
  sourceFileName,
  mapping,
  createdByAccountId,
  notes,
}, client = prisma) => {
  const parsedCsv = parseCsv(csvText);
  const lines = parseMappedRows(parsedCsv, mapping);
  const start = parsePeriod(periodStart, "Statement period start");
  const end = parsePeriod(periodEnd, "Statement period end");
  if (start > end) throw inputError("Statement period start must not be after the end date.");
  for (const line of lines) {
    if (line.transactionDate < start || line.transactionDate > end) {
      throw inputError(`Statement row ${line.lineNumber + 1} falls outside the selected period.`);
    }
  }

  const opening = normalizeMoney(statementOpeningBalance, "Statement opening balance");
  const closing = normalizeMoney(statementClosingBalance, "Statement closing balance");
  const bookOpening = normalizeMoney(bookOpeningBalance, "Book opening balance");
  const filename = cleanFileName(sourceFileName);
  const fileHash = createHash("sha256").update(csvText, "utf8").digest("hex");
  const normalizedNotes = String(notes || "").trim() || null;

  return client.$transaction(async (transactionClient) => {
    const account = await ensureAccount(transactionClient, financialAccountId);
    if (!["BANK", "WALLET"].includes(account.accountType)) {
      throw inputError("Bank statements can only be reconciled against bank or wallet Treasury accounts.");
    }
    const periodRange = getKathmanduPeriodRange(start, end);
    const transactions = await transactionClient.cashTransaction.findMany({
      where: {
        date: { gte: periodRange.start, lt: periodRange.endExclusive },
        OR: [{ fromAccountId: financialAccountId }, { toAccountId: financialAccountId }],
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    const result = summarizeBankReconciliation({
      lines,
      transactions,
      financialAccountId,
      statementOpeningBalance: opening,
      statementClosingBalance: closing,
      bookOpeningBalance: bookOpening,
    });
    const created = await transactionClient.treasuryReconciliation.create({
      data: {
        financialAccountId,
        reconciliationType: "BANK_STATEMENT",
        status: result.status,
        periodStart: start,
        periodEnd: end,
        statementOpeningBalance: opening,
        statementClosingBalance: closing,
        bookOpeningBalance: bookOpening,
        sourceFileName: filename,
        sourceFileHash: fileHash,
        notes: normalizedNotes,
        summaryJson: result.summary,
        createdByAccountId: createdByAccountId || null,
        lines: {
          create: result.lines.map((line) => ({
            lineNumber: line.lineNumber,
            transactionDate: line.transactionDate,
            description: line.description,
            reference: line.reference,
            amount: line.amount,
            runningBalance: line.runningBalance,
            matchedCashTransactionId: line.matchedCashTransactionId,
            matchMethod: line.matchMethod,
          })),
        },
      },
      include: { financialAccount: true, lines: { orderBy: { lineNumber: "asc" } } },
    });
    return { ...created, financialAccount: account };
  });
};

export const createCashCountReconciliation = async ({
  financialAccountId,
  countedBalance,
  countedAt,
  notes,
  createdByAccountId,
}, client = prisma) => {
  const counted = normalizeMoney(countedBalance, "Counted balance");
  const countDate = countedAt ? parseDate(countedAt, "Count date") : new Date();
  const normalizedNotes = String(notes || "").trim() || null;
  return client.$transaction(async (transactionClient) => {
    const account = await ensureAccount(transactionClient, financialAccountId, "CASH");
    if (accountingDecimal(counted).lt(0)) throw inputError("A physical cash count cannot be negative.");
    const bookBalance = accountingDecimal(account.currentBalance, "Treasury book balance");
    const variance = subtractDecimals(counted, bookBalance);
    if (variance.abs().gt(VARIANCE_TOLERANCE) && (!normalizedNotes || normalizedNotes.length < 10)) {
      throw inputError("Explain a cash-count variance of more than NPR 0.01 in at least 10 characters.");
    }
    const summary = {
      bookBalance: bookBalance.toFixed(2),
      countedBalance: counted,
      variance: variance.toFixed(2),
      explanation: normalizedNotes,
    };
    return transactionClient.treasuryReconciliation.create({
      data: {
        financialAccountId,
        reconciliationType: "CASH_COUNT",
        status: variance.abs().lte(VARIANCE_TOLERANCE) ? "RECONCILED" : "VARIANCE",
        countedBalance: counted,
        periodStart: new Date(Date.UTC(countDate.getUTCFullYear(), countDate.getUTCMonth(), countDate.getUTCDate())),
        periodEnd: new Date(Date.UTC(countDate.getUTCFullYear(), countDate.getUTCMonth(), countDate.getUTCDate())),
        bookOpeningBalance: bookBalance,
        notes: normalizedNotes,
        summaryJson: summary,
        createdByAccountId: createdByAccountId || null,
      },
      include: { financialAccount: true },
    });
  });
};

export const listTreasuryReconciliations = async ({ limit = 20 } = {}, client = prisma) => {
  const normalizedLimit = Number(limit);
  if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 100) {
    throw inputError("Limit must be an integer between 1 and 100.");
  }
  return client.treasuryReconciliation.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: normalizedLimit,
    include: { financialAccount: true },
  });
};
