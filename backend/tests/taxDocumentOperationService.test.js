import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  completeTaxDocumentOperationAttempt,
  ensureTaxDocumentOperation,
  queueTaxDocumentOperation,
  startTaxDocumentOperationAttempt,
} from "../services/taxDocumentOperationService.js";

const createClient = ({
  orderType = "ONLINE_STORE",
  irdBillingEnabled = true,
  irdHubBillingEnabled = true,
} = {}) => {
  const operations = new Map();
  const attempts = new Map();
  const featureSettings = { irdBillingEnabled, irdHubBillingEnabled };
  const invoices = new Map([["invoice-1", {
    id: "invoice-1",
    status: "ELECTRONIC_PENDING",
    providerStatus: "NOT_CONFIGURED",
    invoiceNumber: null,
    fulfillmentAttemptId: null,
    order: { orderType },
  }]]);
  const adjustments = new Map([["adjustment-1", {
    id: "adjustment-1",
    status: "CREDIT_NOTE_REQUIRED",
    externalDocumentNumber: null,
  }]]);
  const operationById = (id) => [...operations.values()].find((entry) => entry.id === id);
  const client = {
    platformFeatureConfig: {
      findUnique: async () => featureSettings,
    },
    taxDocumentOperation: {
      upsert: async ({ where, create }) => {
        if (!operations.has(where.idempotencyKey)) {
          operations.set(where.idempotencyKey, { id: create.id, ...create });
        }
        return operations.get(where.idempotencyKey);
      },
      findUnique: async ({ where }) =>
        operations.get(where.id) ||
        [...operations.values()].find((entry) => entry.id === where.id) ||
        null,
      updateMany: async ({ where, data }) => {
        const operation = operationById(where.id);
        if (!operation || operation.status !== where.status || operation.attemptCount !== where.attemptCount) {
          return { count: 0 };
        }
        Object.assign(operation, data);
        return { count: 1 };
      },
      update: async ({ where, data }) => {
        const operation = operationById(where.id);
        Object.assign(operation, data);
        return operation;
      },
    },
    taxDocumentOperationAttempt: {
      create: async ({ data }) => {
        attempts.set(data.id, { ...data });
        return attempts.get(data.id);
      },
      findUnique: async ({ where }) => {
        const attempt = attempts.get(where.id);
        if (!attempt) return null;
        const operation = [...operations.values()].find((entry) => entry.id === attempt.operationId);
        return { ...attempt, operation };
      },
      update: async ({ where, data }) => {
        const attempt = attempts.get(where.id);
        Object.assign(attempt, data);
        return attempt;
      },
    },
    salesInvoice: {
      findUnique: async ({ where }) => invoices.get(where.id) || null,
      update: async ({ where, data }) => {
        Object.assign(invoices.get(where.id), data);
        return invoices.get(where.id);
      },
    },
    salesInvoiceAdjustment: {
      update: async ({ where, data }) => {
        Object.assign(adjustments.get(where.id), data);
        return adjustments.get(where.id);
      },
    },
    $transaction: async (callback) => callback(client),
  };
  return { client, operations, invoices, adjustments, featureSettings };
};

test("IRD document operations remain pending until confirmed and retain reversal evidence", async () => {
  const { client, operations, invoices, adjustments } = createClient();
  const issue = await ensureTaxDocumentOperation({
    client,
    salesInvoiceId: "invoice-1",
    operationType: "ISSUE",
    billMedium: "ELECTRONIC",
  });
  assert.equal(issue.status, "NOT_CONFIGURED");
  assert.equal(invoices.get("invoice-1").status, "ELECTRONIC_PENDING");

  await queueTaxDocumentOperation({ client, operationId: issue.id });
  const issueAttempt = await startTaxDocumentOperationAttempt({
    client,
    operationId: issue.id,
    requestHash: createHash("sha256").update("normalized request").digest("hex"),
  });
  const issued = await completeTaxDocumentOperationAttempt({
    client,
    attemptId: issueAttempt.id,
    status: "SUCCEEDED",
    providerReference: "IRD-ACK-1",
    providerDocumentNumber: "IRD-INV-1",
  });
  assert.equal(issued.operation.status, "SUCCEEDED");
  assert.equal(invoices.get("invoice-1").status, "ELECTRONIC_ISSUED");
  assert.equal(invoices.get("invoice-1").invoiceNumber, "IRD-INV-1");

  const reversal = await ensureTaxDocumentOperation({
    client,
    salesInvoiceId: "invoice-1",
    salesInvoiceAdjustmentId: "adjustment-1",
    operationType: "REVERSAL",
    billMedium: "ELECTRONIC",
  });
  await queueTaxDocumentOperation({ client, operationId: reversal.id });
  const reversalAttempt = await startTaxDocumentOperationAttempt({ client, operationId: reversal.id });
  await completeTaxDocumentOperationAttempt({
    client,
    attemptId: reversalAttempt.id,
    status: "SUCCEEDED",
    providerReference: "IRD-ACK-2",
    providerDocumentNumber: "IRD-CN-1",
  });
  assert.equal(adjustments.get("adjustment-1").status, "REVERSAL_ISSUED");
  assert.equal(adjustments.get("adjustment-1").externalDocumentNumber, "IRD-CN-1");
  assert.equal(operations.get(reversal.idempotencyKey).status, "SUCCEEDED");
});

test("unknown provider outcomes cannot be presented as confirmed bill issuance", async () => {
  const { client, invoices } = createClient();
  const operation = await ensureTaxDocumentOperation({
    client,
    salesInvoiceId: "invoice-1",
    operationType: "ISSUE",
    billMedium: "ELECTRONIC",
  });
  await queueTaxDocumentOperation({ client, operationId: operation.id });
  const attempt = await startTaxDocumentOperationAttempt({ client, operationId: operation.id });
  const result = await completeTaxDocumentOperationAttempt({
    client,
    attemptId: attempt.id,
    status: "UNKNOWN",
    responseMessage: "Provider timed out after accepting the request.",
  });

  assert.equal(result.operation.status, "UNKNOWN");
  assert.equal(invoices.get("invoice-1").status, "ELECTRONIC_PENDING");
  assert.equal(invoices.get("invoice-1").providerStatus, "UNKNOWN");
});

test("IRD billing master switch blocks new queues and attempts already queued", async () => {
  const { client, operations, featureSettings } = createClient();
  const operation = await ensureTaxDocumentOperation({
    client,
    salesInvoiceId: "invoice-1",
    operationType: "ISSUE",
    billMedium: "ELECTRONIC",
  });

  await queueTaxDocumentOperation({ client, operationId: operation.id });
  featureSettings.irdBillingEnabled = false;
  assert.equal(operations.get(operation.idempotencyKey).status, "QUEUED");

  await assert.rejects(
    queueTaxDocumentOperation({ client, operationId: operation.id }),
    { code: "IRD_BILLING_DISABLED", statusCode: 409 },
  );
  await assert.rejects(
    startTaxDocumentOperationAttempt({ client, operationId: operation.id }),
    { code: "IRD_BILLING_DISABLED", statusCode: 409 },
  );
  assert.equal(operations.get(operation.idempotencyKey).status, "QUEUED");
});

test("all-hubs switch blocks direct hub bill operations while allowing online-store operations", async () => {
  const { client, operations } = createClient({
    orderType: "DIRECT_DISTRIBUTOR",
    irdHubBillingEnabled: false,
  });
  const operation = await ensureTaxDocumentOperation({
    client,
    salesInvoiceId: "invoice-1",
    operationType: "ISSUE",
    billMedium: "ELECTRONIC",
  });

  await assert.rejects(
    queueTaxDocumentOperation({ client, operationId: operation.id }),
    { code: "IRD_HUB_BILLING_DISABLED", statusCode: 409 },
  );
  assert.equal(operations.get(operation.idempotencyKey).status, "NOT_CONFIGURED");

  const onlineClient = createClient({
    orderType: "ONLINE_STORE",
    irdHubBillingEnabled: false,
  });
  const onlineOperation = await ensureTaxDocumentOperation({
    client: onlineClient.client,
    salesInvoiceId: "invoice-1",
    operationType: "ISSUE",
    billMedium: "ELECTRONIC",
  });
  await queueTaxDocumentOperation({
    client: onlineClient.client,
    operationId: onlineOperation.id,
  });
  assert.equal(onlineOperation.status, "QUEUED");
  assert.equal(onlineClient.operations.get(onlineOperation.idempotencyKey).status, "QUEUED");
});
