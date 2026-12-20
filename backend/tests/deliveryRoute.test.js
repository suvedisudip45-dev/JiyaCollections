import assert from "node:assert/strict";
import test from "node:test";
import { adminConfirmSettlement } from "../controllers/deliveryController.js";
import deliveryRouter from "../routes/deliveryRoute.js";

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

test("NCM settlement confirmation rejects more than one waybill", async () => {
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
    body: { settlementIds: ["waybill-1", "waybill-2"] },
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "ONE_WAYBILL_PER_SETTLEMENT");
});
