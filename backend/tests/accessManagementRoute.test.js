import assert from "node:assert/strict";
import test from "node:test";
import accessManagementRouter from "../routes/accessManagementRoute.js";

test("Admin user management exposes no hard-delete route", () => {
  const adminUserRoutes = accessManagementRouter.stack
    .filter((layer) => layer.route && String(layer.route.path).startsWith("/users/admin"))
    .map((layer) => layer.route);

  assert.equal(adminUserRoutes.some((route) => route.methods.delete), false);
});
