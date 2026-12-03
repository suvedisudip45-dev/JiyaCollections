import assert from "node:assert/strict";
import test from "node:test";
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
