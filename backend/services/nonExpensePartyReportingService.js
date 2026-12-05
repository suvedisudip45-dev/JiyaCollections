import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  multiplyDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";

const payableAmountFields = ["totalAmount", "paidAmount", "creditAppliedAmount", "remainingBalance"];
const receivableAmountFields = ["totalAmount", "receivedAmount", "remainingBalance"];
const partyPayableTypes = new Set(["MANUFACTURER_COGS", "DISTRIBUTOR_SETTLEMENT"]);
const manufacturerReceivableTypes = new Set(["MANUFACTURER_DIRECT"]);
const amountString = (value) => accountingDecimal(value).toFixed(2);
const asStoredDecimal = (value, fieldName) => {
  if (value === null || value === undefined) return accountingDecimal("0");
  return accountingDecimal(typeof value === "number" ? String(value) : value, fieldName);
};
const maxZero = (value) => compareDecimals(value, "0") > 0 ? accountingDecimal(value) : accountingDecimal("0");
const minDecimal = (left, right) => compareDecimals(left, right) <= 0
  ? accountingDecimal(left)
  : accountingDecimal(right);

const parseOrderItems = (items) => {
  if (!items) return [];
  if (Array.isArray(items)) return items;
  if (typeof items === "string") {
    try {
      const parsed = JSON.parse(items);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const dateKey = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
};

const isValidDateOnly = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const dueDateValue = (value) => {
  if (!value) return null;
  if (typeof value === "string") {
    const dateOnly = value.slice(0, 10);
    if (isValidDateOnly(dateOnly) && (value === dateOnly || /^T00:00:00(?:\.000)?Z$/.test(value.slice(10)))) {
      return { dateOnly };
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw Object.assign(new TypeError("Payable or receivable due date is invalid."), {
      code: "INVALID_PARTY_DUE_DATE",
    });
  }
  if (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  ) {
    const key = date.toISOString().slice(0, 10);
    if (isValidDateOnly(key)) return { dateOnly: key };
  }
  return { instant: date };
};

const isPastDue = ({ dueDate, remainingBalance, status, asOfDate }) => {
  if (
    !dueDate ||
    status === "SETTLED" ||
    status === "CANCELLED" ||
    compareDecimals(remainingBalance, "0") <= 0
  ) {
    return false;
  }
  const parsedDueDate = dueDateValue(dueDate);
  if (!parsedDueDate) return false;
  if (parsedDueDate.dateOnly) {
    return parsedDueDate.dateOnly < dateKey(asOfDate, "Asia/Kathmandu");
  }
  return parsedDueDate.instant.getTime() < asOfDate.getTime();
};

const classifyPayableStatus = (row, total, paid, creditApplied, remaining) => {
  const currentStatus = String(row.status || "UNPAID").toUpperCase();
  if (currentStatus === "CANCELLED" || compareDecimals(total, "0") <= 0 || compareDecimals(remaining, "0") < 0) {
    return currentStatus;
  }
  if (compareDecimals(remaining, "0") === 0) return "SETTLED";
  if (
    compareDecimals(paid, "0") > 0 ||
    compareDecimals(creditApplied, "0") > 0 ||
    compareDecimals(remaining, total) < 0
  ) {
    return "PARTIALLY_PAID";
  }
  return "UNPAID";
};

const classifyReceivableStatus = (row, total, received, remaining) => {
  const currentStatus = String(row.status || "UNPAID").toUpperCase();
  if (currentStatus === "CANCELLED" || compareDecimals(total, "0") <= 0 || compareDecimals(remaining, "0") < 0) {
    return currentStatus;
  }
  if (compareDecimals(remaining, "0") === 0) return "SETTLED";
  if (compareDecimals(received, "0") > 0 || compareDecimals(remaining, total) < 0) {
    return "PARTIALLY_RECEIVED";
  }
  return "UNPAID";
};

const normalizePartyPayable = (row, asOfDate) => {
  if (!partyPayableTypes.has(String(row.referenceType || "").toUpperCase())) return row;
  const values = Object.fromEntries(payableAmountFields.map((field) => [
    field,
    asStoredDecimal(row[field], `Payable ${field}`),
  ]));
  const status = classifyPayableStatus(
    row,
    values.totalAmount,
    values.paidAmount,
    values.creditAppliedAmount,
    values.remainingBalance,
  );
  return {
    ...row,
    ...Object.fromEntries(payableAmountFields.map((field) => [field, amountString(values[field])])),
    status,
    isPartyBalance: true,
    isOverdue: isPastDue({
      dueDate: row.dueDate,
      remainingBalance: values.remainingBalance,
      status,
      asOfDate,
    }),
  };
};

const normalizeManufacturerReceivable = (row, asOfDate) => {
  if (!manufacturerReceivableTypes.has(String(row.referenceType || "").toUpperCase())) return row;
  const values = Object.fromEntries(receivableAmountFields.map((field) => [
    field,
    asStoredDecimal(row[field], `Receivable ${field}`),
  ]));
  const status = classifyReceivableStatus(row, values.totalAmount, values.receivedAmount, values.remainingBalance);
  return {
    ...row,
    ...Object.fromEntries(receivableAmountFields.map((field) => [field, amountString(values[field])])),
    status,
    isPartyBalance: true,
    isOverdue: isPastDue({
      dueDate: row.dueDate,
      remainingBalance: values.remainingBalance,
      status,
      asOfDate,
    }),
  };
};

const isDeliveredOrder = (order) => [
  order.status,
  order.fulfillmentStatus,
  order.deliveryOrder?.state,
].some((value) => String(value || "").trim().toUpperCase() === "DELIVERED");

const getManufacturerOrderCosts = ({
  manufacturers,
  orders,
  requireCostSnapshots = false,
  targetManufacturerId = null,
}) => {
  const cogsByManufacturer = new Map(manufacturers.map(({ id }) => [id, accountingDecimal("0")]));
  const directReceivableByManufacturer = new Map(manufacturers.map(({ id }) => [id, accountingDecimal("0")]));
  const costSourceStatusByManufacturer = new Map();
  const recordCostSourceStatus = (manufacturerId, status) => {
    const priority = { SOURCE_SNAPSHOT: 0, MISSING_COST_SNAPSHOT: 1 };
    const currentStatus = costSourceStatusByManufacturer.get(manufacturerId);
    if (!currentStatus || priority[status] > priority[currentStatus]) {
      costSourceStatusByManufacturer.set(manufacturerId, status);
    }
  };
  for (const order of orders) {
    const items = parseOrderItems(order.items);
    const orderManufacturerId = order.manufacturerId ||
      items[0]?.manufacturerId ||
      order.deliveryOrder?.manufacturerId;
    if (!orderManufacturerId) continue;
    if (targetManufacturerId && orderManufacturerId !== targetManufacturerId) continue;

    const isDirect = order.orderType === "DIRECT_MANUFACTURER" &&
      ["PHONE_ORDER", "HUB_VISIT"].includes(order.directOrderType);
    const isDelivered = isDeliveredOrder(order);
    if (isDirect && !isDelivered) continue;

    if (isDirect && items.length === 0) {
      if (requireCostSnapshots) {
        throw Object.assign(
          new Error("A direct manufacturer receivable cannot be collected without order item cost snapshots."),
          { statusCode: 409, code: "MANUFACTURER_COST_SNAPSHOT_REQUIRED" },
        );
      }
      recordCostSourceStatus(orderManufacturerId, "MISSING_COST_SNAPSHOT");
      continue;
    }

    let orderCost = accountingDecimal("0");
    let deliveryPayableCost = accountingDecimal("0");
    let hasMissingCost = false;
    for (const item of items) {
      const quantity = asStoredDecimal(item.quantity || 1, "Order quantity");
      const itemManufacturerId = item.manufacturerId || orderManufacturerId;
      const allocations = Array.isArray(item.productionCostAllocations)
        ? item.productionCostAllocations
        : [];
      let itemCost = accountingDecimal("0");
      let itemDeliveryPayableCost = accountingDecimal("0");

      for (const allocation of allocations) {
        if (
          allocation.quantity === null || allocation.quantity === undefined ||
          allocation.unitCogs === null || allocation.unitCogs === undefined
        ) {
          if (requireCostSnapshots) {
            throw Object.assign(
              new Error("A direct manufacturer receivable cannot be collected without complete accepted production cost allocations."),
              { statusCode: 409, code: "MANUFACTURER_COST_SNAPSHOT_REQUIRED" },
            );
          }
          hasMissingCost = true;
          recordCostSourceStatus(orderManufacturerId, "MISSING_COST_SNAPSHOT");
          continue;
        }
        const allocationQuantity = asStoredDecimal(allocation.quantity, "Production allocation quantity");
        const unitCost = asStoredDecimal(allocation.unitCogs, "Production allocation unit COGS");
        const allocationCost = multiplyDecimals(allocationQuantity, unitCost);
        itemCost = addDecimals(itemCost, allocationCost);
        if (allocation.manufacturerPayableRecognizedAtProduction !== true) {
          itemDeliveryPayableCost = addDecimals(itemDeliveryPayableCost, allocationCost);
        }
      }

      const legacyQuantity = allocations.length
        ? asStoredDecimal(item.legacyCostQuantity ?? "0", "Legacy order cost quantity")
        : quantity;
      if (compareDecimals(legacyQuantity, "0") > 0) {
        const snapshotCost = item.legacyUnitCogsVatInclusiveAtAcceptance ??
          item.agreedUnitCogsVatInclusiveAtAcceptance;
        let unitCost;
        if (snapshotCost !== null && snapshotCost !== undefined) {
          unitCost = asStoredDecimal(snapshotCost, "Accepted order unit COGS");
        } else {
          if (requireCostSnapshots) {
            throw Object.assign(
              new Error("A direct manufacturer receivable cannot be collected without an accepted order cost snapshot."),
              { statusCode: 409, code: "MANUFACTURER_COST_SNAPSHOT_REQUIRED" },
            );
          }
          hasMissingCost = true;
          recordCostSourceStatus(orderManufacturerId, "MISSING_COST_SNAPSHOT");
          continue;
        }
        const legacyCost = multiplyDecimals(legacyQuantity, unitCost);
        itemCost = addDecimals(itemCost, legacyCost);
        itemDeliveryPayableCost = addDecimals(itemDeliveryPayableCost, legacyCost);
      }

      recordCostSourceStatus(orderManufacturerId, "SOURCE_SNAPSHOT");
      orderCost = addDecimals(orderCost, itemCost);
      deliveryPayableCost = addDecimals(deliveryPayableCost, itemDeliveryPayableCost);
    }
    if (hasMissingCost) continue;
    orderCost = quantizeNprAmount(orderCost.toString());

    if (isDelivered && compareDecimals(deliveryPayableCost, "0") > 0) {
      const currentPayable = cogsByManufacturer.get(orderManufacturerId);
      if (currentPayable !== undefined) {
        cogsByManufacturer.set(
          orderManufacturerId,
          addDecimals(currentPayable, quantizeNprAmount(deliveryPayableCost.toString())),
        );
      }
    }

    if (isDirect && directReceivableByManufacturer.has(orderManufacturerId)) {
      const sales = asStoredDecimal(order.amount, "Direct manufacturer order amount");
      const margin = quantizeNprAmount(subtractDecimals(sales, orderCost).toString());
      directReceivableByManufacturer.set(
        orderManufacturerId,
        addDecimals(directReceivableByManufacturer.get(orderManufacturerId), maxZero(margin)),
      );
    }
  }
  return { cogsByManufacturer, directReceivableByManufacturer, costSourceStatusByManufacturer };
};

export const calculateManufacturerDirectReceivableTotal = ({
  manufacturerId,
  orders = [],
  requireCostSnapshots = true,
}) => {
  const { directReceivableByManufacturer } = getManufacturerOrderCosts({
    manufacturers: [{ id: manufacturerId }],
    orders,
    requireCostSnapshots,
    targetManufacturerId: manufacturerId,
  });
  return directReceivableByManufacturer.get(manufacturerId);
};

const getManufacturerPaidAmounts = ({ manufacturers, supplierCashOutflows, payables }) => {
  const paidByManufacturer = new Map();
  for (const transaction of supplierCashOutflows) {
    const amount = asStoredDecimal(transaction.amount, "Supplier payment amount");
    if (transaction.referenceId) {
      paidByManufacturer.set(
        transaction.referenceId,
        addDecimals(paidByManufacturer.get(transaction.referenceId) || "0", amount),
      );
    }
    for (const manufacturer of manufacturers) {
      const nameMatches =
        transaction.partyName?.toLowerCase() === manufacturer.name?.toLowerCase() ||
        transaction.description?.toLowerCase().includes(manufacturer.name?.toLowerCase());
      if (transaction.referenceId === manufacturer.id || nameMatches) {
        const increment = transaction.referenceId === manufacturer.id ? "0" : amount;
        paidByManufacturer.set(
          manufacturer.id,
          addDecimals(paidByManufacturer.get(manufacturer.id) || "0", increment),
        );
      }
    }
  }
  for (const payable of payables) {
    if (payable.referenceType !== "MANUFACTURER_COGS" || !payable.referenceId) continue;
    const payablePaid = asStoredDecimal(payable.paidAmount, "Manufacturer payable paid amount");
    const existingPaid = paidByManufacturer.get(payable.referenceId) || accountingDecimal("0");
    if (compareDecimals(payablePaid, existingPaid) > 0) {
      paidByManufacturer.set(payable.referenceId, payablePaid);
    }
  }
  return paidByManufacturer;
};

const synthesizeManufacturerPayables = ({
  payables,
  manufacturers,
  cogsByManufacturer,
  costSourceStatusByManufacturer,
  paidByManufacturer,
  asOfDate,
}) => {
  for (const manufacturer of manufacturers) {
    const sourceConsistencyStatus = costSourceStatusByManufacturer.get(manufacturer.id);
    if (!sourceConsistencyStatus) continue;

    const total = cogsByManufacturer.get(manufacturer.id) || accountingDecimal("0");
    const paid = quantizeNprAmount(
      (paidByManufacturer.get(manufacturer.id) || accountingDecimal("0")).toString(),
    );
    const remaining = maxZero(quantizeNprAmount(subtractDecimals(total, paid).toString()));
    const existingIndex = payables.findIndex(
      (row) => row.referenceType === "MANUFACTURER_COGS" && row.referenceId === manufacturer.id,
    );
    const prior = existingIndex >= 0 ? payables[existingIndex] : null;
    if (sourceConsistencyStatus === "MISSING_COST_SNAPSHOT") {
      if (prior) {
        payables[existingIndex] = {
          ...prior,
          sourceConsistencyStatus,
        };
      }
      continue;
    }
    const status = compareDecimals(remaining, "0") === 0 && compareDecimals(total, "0") > 0
      ? "SETTLED"
      : compareDecimals(paid, "0") > 0
        ? "PARTIALLY_PAID"
        : "UNPAID";
    const row = {
      ...(prior || {}),
      id: prior?.id || `AP-MFG-${manufacturer.id}`,
      title: `Manufacturer Payable - ${manufacturer.name}`,
      payeeName: prior?.payeeName || manufacturer.name,
      category: prior?.category || "SUPPLIER_INVOICE",
      referenceType: "MANUFACTURER_COGS",
      referenceId: manufacturer.id,
      totalAmount: amountString(total),
      paidAmount: amountString(paid),
      creditAppliedAmount: amountString(prior?.creditAppliedAmount ?? "0"),
      remainingBalance: amountString(remaining),
      dueDate: prior?.dueDate || null,
      invoiceNumber: prior?.invoiceNumber || `COGS-${manufacturer.id.slice(0, 6).toUpperCase()}`,
      status,
      priority: prior?.priority || "HIGH",
      notes: "Manufacturer orders are payable at approved COGS.",
      settlementHistory: prior?.settlementHistory || [],
      createdAt: prior?.createdAt || new Date(),
      updatedAt: prior?.updatedAt || new Date(),
      isPartyBalance: true,
      isOverdue: isPastDue({ dueDate: prior?.dueDate, remainingBalance: remaining, status, asOfDate }),
      sourceConsistencyStatus,
    };
    if (existingIndex >= 0) payables[existingIndex] = row;
    else if (compareDecimals(total, "0") > 0 || compareDecimals(paid, "0") > 0) payables.push(row);
  }
};

const synthesizeDistributorSettlementPayables = ({
  payables,
  requests,
  earningDocuments,
  asOfDate,
}) => {
  const balancesByDocument = new Map(earningDocuments.map((document) => [
    document.id,
    {
      remainingAmount: asStoredDecimal(document.remainingAmount, "Distributor earning document balance"),
      distributorId: document.party?.sourceEntityId,
    },
  ]));
  for (const request of requests) {
    if (request.metadata?.settlementBasis !== "ACCOUNTING_SUBLEDGER") continue;
    if (payables.some((row) =>
      row.referenceType === "DISTRIBUTOR_SETTLEMENT" && row.referenceId === request.id
    )) continue;

    const amount = asStoredDecimal(request.amount, "Distributor settlement request amount");
    const paid = asStoredDecimal(request.paidAmount, "Distributor settlement request paid amount");
    const requestRemaining = maxZero(subtractDecimals(amount, paid));
    const earningDocumentIds = Array.isArray(request.metadata?.earningDocumentIds)
      ? request.metadata.earningDocumentIds
      : [];
    let availableDocuments = accountingDecimal("0");
    for (const documentId of earningDocumentIds) {
      const document = balancesByDocument.get(documentId);
      if (document?.distributorId === request.distributorId) {
        availableDocuments = addDecimals(availableDocuments, document.remainingAmount);
      }
    }
    const remaining = minDecimal(requestRemaining, availableDocuments);
    if (compareDecimals(remaining, "0") <= 0) continue;

    const status = compareDecimals(paid, "0") > 0 ? "PARTIALLY_PAID" : "UNPAID";
    payables.push({
      id: request.id,
      title: `Distributor Settlement - ${request.distributor?.name || request.distributorId}`,
      payeeName: request.distributor?.name || `Distributor ${request.distributorId}`,
      category: "DISTRIBUTOR_SETTLEMENT",
      referenceType: "DISTRIBUTOR_SETTLEMENT",
      referenceId: request.id,
      totalAmount: amountString(amount),
      paidAmount: amountString(paid),
      creditAppliedAmount: "0.00",
      remainingBalance: amountString(remaining),
      dueDate: null,
      invoiceNumber: `DIST-SET-${request.id.slice(0, 8).toUpperCase()}`,
      status,
      priority: "HIGH",
      notes: `Distributor requested settlement ${request.metadata?.statementSnapshot?.vatMode === "WITHOUT_VAT" ? "without VAT" : "with VAT"}.`,
      settlementHistory: [],
      createdAt: request.requestedAt,
      updatedAt: request.updatedAt,
      isPartyBalance: true,
      isOverdue: isPastDue({ dueDate: null, remainingBalance: remaining, status, asOfDate }),
      settlementVatMode: request.metadata?.statementSnapshot?.vatMode || "WITH_VAT",
    });
  }
};

const synthesizeManufacturerReceivables = ({
  receivables,
  manufacturers,
  directReceivableByManufacturer,
  costSourceStatusByManufacturer,
  asOfDate,
}) => {
  for (const manufacturer of manufacturers) {
    const sourceConsistencyStatus = costSourceStatusByManufacturer.get(manufacturer.id);
    if (!sourceConsistencyStatus) continue;

    const total = directReceivableByManufacturer.get(manufacturer.id) || accountingDecimal("0");
    const existingIndex = receivables.findIndex(
      (row) => row.referenceType === "MANUFACTURER_DIRECT" && row.referenceId === manufacturer.id,
    );
    const prior = existingIndex >= 0 ? receivables[existingIndex] : null;
    if (sourceConsistencyStatus === "MISSING_COST_SNAPSHOT") {
      if (prior) {
        receivables[existingIndex] = {
          ...prior,
          sourceConsistencyStatus,
        };
      }
      continue;
    }
    const received = asStoredDecimal(prior?.receivedAmount, "Manufacturer receivable received amount");
    const remaining = maxZero(subtractDecimals(total, received));
    const status = compareDecimals(remaining, "0") === 0 && compareDecimals(total, "0") > 0
      ? "SETTLED"
      : compareDecimals(received, "0") > 0
        ? "PARTIALLY_RECEIVED"
        : "UNPAID";
    const row = {
      ...(prior || {}),
      id: prior?.id || `AR-MFG-DIRECT-${manufacturer.id}`,
      title: `Direct Sales Margin - ${manufacturer.name}`,
      payerName: prior?.payerName || manufacturer.name,
      category: prior?.category || "CUSTOMER_RECEIVABLE",
      referenceType: "MANUFACTURER_DIRECT",
      referenceId: manufacturer.id,
      totalAmount: amountString(total),
      receivedAmount: amountString(received),
      remainingBalance: amountString(remaining),
      dueDate: prior?.dueDate || null,
      invoiceNumber: prior?.invoiceNumber || `DIR-${manufacturer.id.slice(0, 6).toUpperCase()}`,
      status,
      notes: "Direct manufacturer sales less approved COGS, payable to the platform.",
      collectionHistory: prior?.collectionHistory || [],
      createdAt: prior?.createdAt || new Date(),
      updatedAt: prior?.updatedAt || new Date(),
      isPartyBalance: true,
      isOverdue: isPastDue({ dueDate: prior?.dueDate, remainingBalance: remaining, status, asOfDate }),
      sourceConsistencyStatus,
    };
    if (existingIndex >= 0) receivables[existingIndex] = row;
    else if (compareDecimals(total, "0") > 0) receivables.push(row);
  }
};

export const buildNonExpensePartyReport = ({
  payables = [],
  receivables = [],
  manufacturers = [],
  orders = [],
  supplierCashOutflows = [],
  distributorSettlementRequests = [],
  distributorEarningDocuments = [],
  asOfDate = new Date(),
} = {}) => {
  const asOf = asOfDate instanceof Date ? asOfDate : new Date(asOfDate);
  if (!Number.isFinite(asOf.getTime())) {
    throw Object.assign(new TypeError("Party reporting cutoff is invalid."), { code: "INVALID_PARTY_CUTOFF" });
  }

  const reportedPayables = payables.map((row) => normalizePartyPayable(row, asOf));
  const reportedReceivables = receivables.map((row) => normalizeManufacturerReceivable(row, asOf));
  const { cogsByManufacturer, directReceivableByManufacturer, costSourceStatusByManufacturer } = getManufacturerOrderCosts({
    manufacturers,
    orders,
  });
  const paidByManufacturer = getManufacturerPaidAmounts({
    manufacturers,
    supplierCashOutflows,
    payables: reportedPayables,
  });

  synthesizeDistributorSettlementPayables({
    payables: reportedPayables,
    requests: distributorSettlementRequests,
    earningDocuments: distributorEarningDocuments,
    asOfDate: asOf,
  });
  synthesizeManufacturerPayables({
    payables: reportedPayables,
    manufacturers,
    cogsByManufacturer,
    costSourceStatusByManufacturer,
    paidByManufacturer,
    asOfDate: asOf,
  });
  synthesizeManufacturerReceivables({
    receivables: reportedReceivables,
    manufacturers,
    directReceivableByManufacturer,
    costSourceStatusByManufacturer,
    asOfDate: asOf,
  });

  const manufacturerNames = new Map(manufacturers.map(({ id, name }) => [id, name]));
  const partySourceExceptions = [...costSourceStatusByManufacturer]
    .filter(([, status]) => status !== "SOURCE_SNAPSHOT")
    .map(([manufacturerId, status]) => ({
      manufacturerId,
      manufacturerName: manufacturerNames.get(manufacturerId) || manufacturerId,
      status,
    }));

  return {
    payables: reportedPayables,
    receivables: reportedReceivables,
    partySourceExceptions,
  };
};

export const summarizePayablesAndReceivables = ({ payables = [], receivables = [], accounts = [] } = {}) => {
  const totalPayablesOutstanding = payables
    .filter((row) => row.status !== "SETTLED" && row.status !== "CANCELLED")
    .reduce(
      (total, row) => addDecimals(total, String(row.remainingBalance || "0")),
      accountingDecimal("0"),
    );
  const totalPayablesSettled = payables.reduce(
    (total, row) => addDecimals(total, String(row.paidAmount || "0")),
    accountingDecimal("0"),
  );
  const totalReceivablesOutstanding = receivables
    .filter((row) => row.status !== "SETTLED" && row.status !== "CANCELLED")
    .reduce(
      (total, row) => addDecimals(total, String(row.remainingBalance || "0")),
      accountingDecimal("0"),
    );
  const totalReceivablesCollected = receivables.reduce(
    (total, row) => addDecimals(total, String(row.receivedAmount || "0")),
    accountingDecimal("0"),
  );
  const totalLiquidCash = accounts.reduce(
    (total, account) => addDecimals(total, String(account.currentBalance || "0")),
    accountingDecimal("0"),
  );

  return {
    totalPayablesOutstanding: amountString(totalPayablesOutstanding),
    totalPayablesSettled: amountString(totalPayablesSettled),
    totalReceivablesOutstanding: amountString(totalReceivablesOutstanding),
    totalReceivablesCollected: amountString(totalReceivablesCollected),
    totalLiquidCash: amountString(totalLiquidCash),
    netPayablePressure: amountString(subtractDecimals(totalPayablesOutstanding, totalLiquidCash)),
    canCoverAllPayablesNow: compareDecimals(totalLiquidCash, totalPayablesOutstanding) >= 0,
  };
};
