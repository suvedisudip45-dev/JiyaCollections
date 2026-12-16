import { randomUUID } from "node:crypto";
import { prisma } from "../config/db.js";
import { getPlatformFeatures } from "./platformFeatureService.js";

const fail = (message, statusCode = 400, code = "TAX_DOCUMENT_OPERATION_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

const runSerializable = (client, callback) =>
  typeof client.$transaction === "function"
    ? client.$transaction(callback, { isolationLevel: "Serializable" })
    : callback(client);

const normalizedText = (value, maxLength) =>
  String(value ?? "").trim().slice(0, maxLength) || null;

const assertTaxDocumentBillingEnabled = async (client, operation) => {
  const features = await getPlatformFeatures(client);
  if (!features.irdBillingEnabled) {
    throw fail("IRD online billing is disabled by the platform master switch.", 409, "IRD_BILLING_DISABLED");
  }

  const invoice = await client.salesInvoice.findUnique({
    where: { id: operation.salesInvoiceId },
    select: {
      fulfillmentAttemptId: true,
      order: { select: { orderType: true } },
    },
  });
  if (!invoice) {
    throw fail("The source sales invoice for this IRD operation was not found.", 404, "TAX_DOCUMENT_INVOICE_NOT_FOUND");
  }

  const isHubSale = invoice.order?.orderType === "DIRECT_DISTRIBUTOR"
    || Boolean(invoice.fulfillmentAttemptId);
  if (isHubSale && !features.irdHubBillingEnabled) {
    throw fail("IRD online billing for all distributor hubs is disabled.", 409, "IRD_HUB_BILLING_DISABLED");
  }
};

export const ensureTaxDocumentOperation = async ({
  client = prisma,
  salesInvoiceId,
  salesInvoiceAdjustmentId = null,
  operationType,
  billMedium,
  provider = "IRD",
  createdBy = null,
} = {}) => {
  const invoiceId = String(salesInvoiceId ?? "").trim();
  const adjustmentId = String(salesInvoiceAdjustmentId ?? "").trim() || null;
  const type = String(operationType ?? "").trim().toUpperCase();
  const medium = String(billMedium ?? "").trim().toUpperCase();
  const providerName = String(provider ?? "").trim().toUpperCase();
  if (!invoiceId || !["ISSUE", "REVERSAL"].includes(type)) {
    throw fail("A sales invoice and supported issue/reversal operation are required.", 400, "INVALID_TAX_DOCUMENT_OPERATION");
  }
  if (!["PHYSICAL", "ELECTRONIC"].includes(medium)) {
    throw fail("Only physical and electronic statutory bills can be submitted to a tax-document provider.", 400, "INVALID_TAX_DOCUMENT_MEDIUM");
  }
  if (!providerName || providerName.length > 100) {
    throw fail("A valid tax-document provider name is required.", 400, "INVALID_TAX_DOCUMENT_PROVIDER");
  }
  if ((type === "REVERSAL") !== Boolean(adjustmentId)) {
    throw fail("A reversal must identify its sales adjustment, and an issue must not.", 400, "INVALID_TAX_DOCUMENT_SOURCE");
  }

  const sourceId = adjustmentId || invoiceId;
  const idempotencyKey = `${providerName}:${type}:${sourceId}`;
  return client.taxDocumentOperation.upsert({
    where: { idempotencyKey },
    create: {
      id: randomUUID(),
      salesInvoiceId: invoiceId,
      ...(adjustmentId ? { salesInvoiceAdjustmentId: adjustmentId } : {}),
      operationType: type,
      billMedium: medium,
      provider: providerName,
      idempotencyKey,
      status: "NOT_CONFIGURED",
      createdBy: createdBy ? String(createdBy).slice(0, 191) : null,
    },
    update: {},
  });
};

export const queueTaxDocumentOperation = async ({
  operationId,
  client = prisma,
} = {}) => {
  const id = String(operationId ?? "").trim();
  if (!id) throw fail("A tax-document operation ID is required.", 400, "INVALID_TAX_DOCUMENT_OPERATION");
  return runSerializable(client, async (tx) => {
    const operation = await tx.taxDocumentOperation.findUnique({ where: { id } });
    if (!operation) throw fail("Tax-document operation not found.", 404, "TAX_DOCUMENT_OPERATION_NOT_FOUND");
    await assertTaxDocumentBillingEnabled(tx, operation);
    if (operation.status === "QUEUED") return operation;
    if (!["NOT_CONFIGURED", "FAILED", "UNKNOWN"].includes(operation.status)) {
      throw fail("Only an unconfigured, failed, or unknown operation can be queued.", 409, "TAX_DOCUMENT_OPERATION_NOT_QUEUEABLE");
    }
    const queued = await tx.taxDocumentOperation.update({
      where: { id },
      data: { status: "QUEUED", nextAttemptAt: new Date(), completedAt: null },
    });
    if (operation.operationType === "ISSUE") {
      await tx.salesInvoice.update({
        where: { id: operation.salesInvoiceId },
        data: { providerStatus: "QUEUED" },
      });
    }
    return queued;
  });
};

export const startTaxDocumentOperationAttempt = async ({
  operationId,
  requestHash,
  client = prisma,
} = {}) => {
  const id = String(operationId ?? "").trim();
  const hash = String(requestHash ?? "").trim().toLowerCase();
  if (!id || (hash && !/^[a-f0-9]{64}$/.test(hash))) {
    throw fail("A valid operation ID and optional SHA-256 request hash are required.", 400, "INVALID_TAX_DOCUMENT_ATTEMPT");
  }

  return runSerializable(client, async (tx) => {
    const operation = await tx.taxDocumentOperation.findUnique({ where: { id } });
    if (!operation) throw fail("Tax-document operation not found.", 404, "TAX_DOCUMENT_OPERATION_NOT_FOUND");
    await assertTaxDocumentBillingEnabled(tx, operation);
    if (!["QUEUED", "FAILED", "UNKNOWN"].includes(operation.status)) {
      throw fail("Only a queued, failed, or unknown operation can be retried.", 409, "TAX_DOCUMENT_OPERATION_NOT_RETRYABLE");
    }

    const attemptNumber = operation.attemptCount + 1;
    const startedAt = new Date();
    const claim = await tx.taxDocumentOperation.updateMany({
      where: {
        id,
        status: operation.status,
        attemptCount: operation.attemptCount,
      },
      data: {
        status: "PROCESSING",
        attemptCount: attemptNumber,
        lastAttemptAt: startedAt,
        nextAttemptAt: null,
      },
    });
    if (claim.count !== 1) {
      throw fail("Tax-document operation changed concurrently; reload it before retrying.", 409, "TAX_DOCUMENT_OPERATION_CONFLICT");
    }
    const attempt = await tx.taxDocumentOperationAttempt.create({
      data: {
        id: randomUUID(),
        operationId: id,
        attemptNumber,
        status: "PROCESSING",
        requestHash: hash || null,
        startedAt,
      },
    });
    if (operation.operationType === "ISSUE") {
      await tx.salesInvoice.update({
        where: { id: operation.salesInvoiceId },
        data: { providerStatus: "PROCESSING" },
      });
    }
    return attempt;
  });
};

export const completeTaxDocumentOperationAttempt = async ({
  attemptId,
  status,
  providerReference,
  providerDocumentNumber,
  responseCode,
  responseMessage,
  nextAttemptAt = null,
  client = prisma,
} = {}) => {
  const id = String(attemptId ?? "").trim();
  const outcome = String(status ?? "").trim().toUpperCase();
  if (!id || !["SUCCEEDED", "FAILED", "UNKNOWN"].includes(outcome)) {
    throw fail("A valid attempt ID and explicit provider outcome are required.", 400, "INVALID_TAX_DOCUMENT_OUTCOME");
  }
  const retryAt = nextAttemptAt === null ? null : new Date(nextAttemptAt);
  if (retryAt && Number.isNaN(retryAt.getTime())) {
    throw fail("The retry date is invalid.", 400, "INVALID_TAX_DOCUMENT_RETRY_DATE");
  }

  return runSerializable(client, async (tx) => {
    const attempt = await tx.taxDocumentOperationAttempt.findUnique({
      where: { id },
      include: { operation: true },
    });
    if (!attempt) throw fail("Tax-document operation attempt not found.", 404, "TAX_DOCUMENT_ATTEMPT_NOT_FOUND");
    if (attempt.status !== "PROCESSING") {
      if (attempt.status === outcome) return attempt;
      throw fail("A completed provider attempt is immutable.", 409, "TAX_DOCUMENT_ATTEMPT_IMMUTABLE");
    }
    if (attempt.operation.status !== "PROCESSING") {
      throw fail("The parent tax-document operation is not processing.", 409, "TAX_DOCUMENT_OPERATION_NOT_PROCESSING");
    }

    const completedAt = new Date();
    const reference = normalizedText(providerReference, 191);
    const documentNumber = normalizedText(providerDocumentNumber, 191);
    const code = normalizedText(responseCode, 100);
    const message = normalizedText(responseMessage, 4000);
    const updatedAttempt = await tx.taxDocumentOperationAttempt.update({
      where: { id },
      data: {
        status: outcome,
        providerReference: reference,
        providerDocumentNumber: documentNumber,
        responseCode: code,
        responseMessage: message,
        completedAt,
      },
    });
    const operation = await tx.taxDocumentOperation.update({
      where: { id: attempt.operationId },
      data: {
        status: outcome,
        providerReference: reference,
        providerDocumentNumber: documentNumber,
        responseCode: code,
        responseMessage: message,
        nextAttemptAt: outcome === "FAILED" ? retryAt : null,
        completedAt: outcome === "SUCCEEDED" ? completedAt : null,
      },
    });

    if (operation.operationType === "ISSUE") {
      await tx.salesInvoice.update({
        where: { id: operation.salesInvoiceId },
        data: {
          externalProvider: operation.provider,
          externalReference: reference,
          providerStatus: outcome,
          ...(outcome === "SUCCEEDED" && operation.billMedium === "ELECTRONIC"
            ? {
              status: "ELECTRONIC_ISSUED",
              ...(documentNumber ? { invoiceNumber: documentNumber } : {}),
              issueDate: completedAt,
            }
            : {}),
        },
      });
    } else if (outcome === "SUCCEEDED" && operation.salesInvoiceAdjustmentId) {
      await tx.salesInvoiceAdjustment.update({
        where: { id: operation.salesInvoiceAdjustmentId },
        data: {
          status: "REVERSAL_ISSUED",
          ...(documentNumber ? { externalDocumentNumber: documentNumber } : {}),
        },
      });
    }
    return { attempt: updatedAttempt, operation };
  });
};
