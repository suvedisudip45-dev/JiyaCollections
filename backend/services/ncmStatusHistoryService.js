import { createHash } from "node:crypto";

const normalizeText = (value) => typeof value === "string" ? value.trim() : "";

const normalizeRawJson = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return JSON.parse(JSON.stringify(value));
};

export const recordNcmStatusHistory = async ({
  tx,
  ncmOrderId,
  contextType,
  leg,
  source,
  status,
  event,
  timestamp,
  rawJson,
  customerReturnId = null,
  exchangeRequestId = null,
}) => {
  const numericId = Number(ncmOrderId);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return false;

  const normalizedStatus = normalizeText(status) || null;
  const normalizedEvent = normalizeText(event) || null;
  const parsedTimestamp = timestamp ? new Date(timestamp) : null;
  const occurredAt = parsedTimestamp && !Number.isNaN(parsedTimestamp.getTime()) ? parsedTimestamp : null;
  const raw = normalizeRawJson(rawJson);
  const eventKey = createHash("sha256")
    .update(JSON.stringify({
      ncmOrderId: numericId,
      contextType,
      leg,
      source,
      status: normalizedStatus,
      event: normalizedEvent,
      occurredAt: occurredAt?.toISOString() || null,
      raw,
    }))
    .digest("hex");

  await tx.ncmStatusHistory.createMany({
    data: [{
      eventKey,
      ncmOrderId: numericId,
      contextType,
      leg,
      source,
      status: normalizedStatus,
      event: normalizedEvent,
      occurredAt,
      rawJson: raw,
      customerReturnId,
      exchangeRequestId,
    }],
    skipDuplicates: true,
  });
  return true;
};
