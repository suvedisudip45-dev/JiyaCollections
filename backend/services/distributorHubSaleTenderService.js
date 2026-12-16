import { Prisma } from "@prisma/client";

export const HUB_SALE_TENDER_EVENT_TYPE = "HUB_SALE_CUSTOMER_TENDER";
const KATHMANDU_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;

const fail = (message, statusCode = 400, code = "HUB_SALE_TENDER_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

export const normalizeDistributorDirectTender = ({
  directOrderType,
  paymentMethod,
  tenderReference,
}) => {
  const isWalkIn = directOrderType === "HUB_VISIT";
  const method = String(paymentMethod || "").trim().toUpperCase();
  if (!["CASH", "QR_PAYMENT", "CARD", "COD"].includes(method)) {
    throw fail("Select a valid tender method.", 400, "INVALID_TENDER_METHOD");
  }
  if (
    tenderReference != null &&
    typeof tenderReference !== "string" &&
    (typeof tenderReference !== "number" || !Number.isFinite(tenderReference))
  ) {
    throw fail("Tender reference must be text.", 400, "INVALID_TENDER_REFERENCE");
  }
  const reference = tenderReference == null ? "" : String(tenderReference).trim();
  if (reference.length > 191) {
    throw fail("Tender reference must be 191 characters or fewer.", 400, "INVALID_TENDER_REFERENCE");
  }
  if (isWalkIn && !["CASH", "QR_PAYMENT", "CARD"].includes(method)) {
    throw fail("Walk-in sales must be paid in full at the shop using cash, QR payment, or card.", 400, "HUB_SALE_TENDER_REQUIRED");
  }
  if (isWalkIn && method !== "CASH" && !reference) {
    throw fail("A transaction reference is required for QR or card tender.", 400, "HUB_SALE_TENDER_REFERENCE_REQUIRED");
  }
  return {
    paymentMethod: method,
    externalReference: reference || null,
  };
};

export const getKathmanduDateKey = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
};

export const getKathmanduDayRange = (date) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw fail("Date must use YYYY-MM-DD format.", 400, "INVALID_DATE");
  }
  const [year, month, day] = date.split("-").map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw fail("Date must be a valid calendar date.", 400, "INVALID_DATE");
  }
  const start = new Date(utcDate.getTime() - KATHMANDU_OFFSET_MS);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
};

export const recordDistributorHubSaleTender = async ({
  client,
  distributorId,
  orderId,
  amount,
  paymentMethod,
  externalReference,
  recordedByAccountId,
  occurredAt = new Date(),
} = {}) => {
  if (!client?.distributorCashEvent || !distributorId || !orderId) {
    throw fail("A transaction, distributor, and order are required to record hub-sale tender.", 500, "HUB_SALE_TENDER_CONTEXT_REQUIRED");
  }
  const tenderAmount = new Prisma.Decimal(String(amount ?? ""));
  if (!tenderAmount.isFinite() || !tenderAmount.greaterThan(0)) {
    throw fail("Hub-sale customer tender must be a valid positive amount.", 400, "INVALID_TENDER_AMOUNT");
  }
  const tender = normalizeDistributorDirectTender({
    directOrderType: "HUB_VISIT",
    paymentMethod,
    tenderReference: externalReference,
  });
  return client.distributorCashEvent.create({
    data: {
      distributorId,
      orderId,
      eventType: HUB_SALE_TENDER_EVENT_TYPE,
      amount: tenderAmount,
      expectedAmount: tenderAmount,
      status: "PENDING_VERIFICATION",
      paymentMethod: tender.paymentMethod,
      externalReference: tender.externalReference,
      idempotencyKey: `HUB_SALE_CUSTOMER_TENDER:${orderId}`,
      occurredAt,
      recordedByAccountId: recordedByAccountId || null,
      notes: "Shop-reported customer tender; company remittance remains due separately.",
    },
  });
};

export const getDistributorHubSaleDailySummary = async ({
  client,
  distributorId,
  date,
} = {}) => {
  if (!client?.distributorCashEvent || !distributorId) {
    throw fail("A transaction client and distributor are required to summarize hub-sale tender.", 500, "HUB_SALE_TENDER_CONTEXT_REQUIRED");
  }
  const { start, end } = getKathmanduDayRange(date);
  const groups = await client.distributorCashEvent.groupBy({
    by: ["paymentMethod", "status"],
    where: {
      distributorId,
      eventType: HUB_SALE_TENDER_EVENT_TYPE,
      occurredAt: { gte: start, lt: end },
    },
    _sum: { amount: true },
    _count: { _all: true },
  });
  const paymentMethods = new Map();
  let totalAmount = new Prisma.Decimal(0);
  let pendingVerificationAmount = new Prisma.Decimal(0);
  let receiptCount = 0;
  for (const group of groups) {
    if (group.status === "REJECTED") continue;
    const amount = new Prisma.Decimal(String(group._sum.amount || 0));
    const count = group._count._all;
    const method = group.paymentMethod || "UNSPECIFIED";
    const current = paymentMethods.get(method) || { amount: new Prisma.Decimal(0), count: 0 };
    current.amount = current.amount.plus(amount);
    current.count += count;
    paymentMethods.set(method, current);
    totalAmount = totalAmount.plus(amount);
    receiptCount += count;
    if (group.status === "PENDING_VERIFICATION") pendingVerificationAmount = pendingVerificationAmount.plus(amount);
  }
  return {
    date,
    receiptCount,
    totalAmount: totalAmount.toFixed(2),
    pendingVerificationAmount: pendingVerificationAmount.toFixed(2),
    paymentMethods: [...paymentMethods.entries()].map(([method, values]) => ({
      method,
      amount: values.amount.toFixed(2),
      count: values.count,
    })),
  };
};
