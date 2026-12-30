import assert from "node:assert/strict";
import test from "node:test";
import { adminConfirmSettlement } from "../controllers/deliveryController.js";
import deliveryRouter from "../routes/deliveryRoute.js";
import {
  isNcmReturnCancellationStatus,
  normalizeDeliveryStatus,
} from "../services/deliveryService.js";

test("NCM return cancellation and rejection statuses are distinguished from pending returns", () => {
  assert.equal(isNcmReturnCancellationStatus("Return Cancelled"), true);
  assert.equal(isNcmReturnCancellationStatus("update received", "return_request_rejected"), true);
  assert.equal(isNcmReturnCancellationStatus("Returned", ""), false);
  assert.equal(normalizeDeliveryStatus("Returned").deliveryState, "RETURN_REQUESTED");
});

test("delivery routes accept NCM callbacks but expose no Admin webhook simulator", () => {
  const routes = deliveryRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => layer.route);

  assert.equal(
    routes.some((route) => route.path === "/admin/ncm/webhook/simulate"),
    false,
  );
  assert.equal(
    routes.some((route) => route.path === "/webhook/ncm" && route.methods.post),
    true,
  );
});

test("NCM settlement evidence upload uses secure image validation", () => {
  const route = deliveryRouter.stack
    .map((layer) => layer.route)
    .find((entry) => entry?.path === "/admin/settlements/evidence" && entry.methods.post);

  assert.ok(route);
  assert.equal(route.stack.some(({ handle }) => handle.name === "verifyMagicBytes"), true);
  assert.equal(route.stack.some(({ handle }) => handle.name === "adminUploadNcmSettlementEvidence"), true);
});

test("NCM bulk settlement confirmation passes multiple waybills to approval validation", async () => {
  const response = {
    statusCode: null,
    body: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await adminConfirmSettlement({
    body: {
      settlementIds: ["waybill-1", "waybill-2"],
      actualNetDeposit: "100.00",
      reference: "NCM-BANK-TEST",
      evidenceUrl: "https://example.com/ncm-bank-evidence.jpg",
      notes: "Bulk settlement test",
    },
    headers: { "idempotency-key": "bulk-settlement-test" },
    auth: { accountId: "admin-1", role: "ADMIN" },
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "ACCOUNTING_APPROVAL_ERROR");
  assert.match(response.body.message, /Treasury account ID/);
});
