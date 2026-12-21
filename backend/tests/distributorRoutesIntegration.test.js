import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import distributorRouter from "../routes/distributorRoute.js";
import adminDistributorRateRouter, { adminDistributorFinanceRouter } from "../routes/adminDistributorRateRoute.js";
import adminDistributorDetailRouter from "../routes/adminDistributorDetailRoute.js";
import {
  getAdminDistributorCashRemittanceEvidence,
  getDistributorCashRemittanceEvidence,
  reviewAdminDistributorSettlementRequest,
  submitDistributorCashRemittance,
  submitDistributorSettlementRequestEvidence,
} from "../controllers/distributorFinanceController.js";

test("Distributor and Admin route routers are properly constructed", () => {
  assert.ok(distributorRouter);
  assert.ok(adminDistributorRateRouter);
  assert.ok(adminDistributorFinanceRouter);

  // Check stack route paths
  const distRoutes = distributorRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.ok(distRoutes.some((r) => r.path === "/orders/assigned" && r.methods.includes("get")));
  assert.ok(distRoutes.some((r) => r.path === "/orders/:id/status" && r.methods.includes("patch")));
  assert.ok(distRoutes.some((r) => r.path === "/orders/:id/return" && r.methods.includes("post")));
  assert.ok(distRoutes.some((r) => r.path === "/finance/statement" && r.methods.includes("get")));
  assert.ok(!distRoutes.some((r) => r.path === "/finance/ask-settlement" && r.methods.includes("post")));
  assert.ok(distRoutes.some((r) => r.path === "/finance/settlement-requests/:requestId/evidence" && r.methods.includes("post")));
  assert.ok(distRoutes.some((r) => r.path === "/finance/settlement-requests/:requestId/acknowledge" && r.methods.includes("post")));
  assert.ok(distRoutes.some((r) => r.path === "/finance/remittances" && r.methods.includes("post")));
  const remittanceSubmissionRoute = distributorRouter.stack.find((layer) =>
    layer.route?.path === "/finance/remittances" && layer.route.methods.post
  )?.route;
  assert.equal(remittanceSubmissionRoute?.stack.slice(-1)[0]?.handle, submitDistributorCashRemittance);
  const distributorRemittanceEvidenceRoute = distributorRouter.stack.find((layer) =>
    layer.route?.path === "/finance/remittances/:batchId/evidence" && layer.route.methods.get
  )?.route;
  assert.equal(distributorRemittanceEvidenceRoute?.stack.slice(-1)[0]?.handle, getDistributorCashRemittanceEvidence);
  assert.ok(distRoutes.some((r) => r.path === "/rates" && r.methods.includes("get")));

  const adminRateRoutes = adminDistributorRateRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.ok(adminRateRoutes.some((r) => r.path === "/" && r.methods.includes("post")));
  assert.ok(adminRateRoutes.some((r) => r.path === "/" && r.methods.includes("get")));

  const adminFinanceRoutes = adminDistributorFinanceRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.ok(adminFinanceRoutes.some((r) => r.path === "/settle" && r.methods.includes("patch")));
  assert.ok(adminFinanceRoutes.some((r) => r.path === "/settle/:id" && r.methods.includes("patch")));
  assert.ok(adminFinanceRoutes.some((r) => r.path === "/settlements" && r.methods.includes("get")));

  const adminDistributorRoutes = adminDistributorDetailRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));
  const reviewRoute = adminDistributorDetailRouter.stack.find((layer) =>
    layer.route?.path === "/:id/finance/settlement-requests/:requestId/review"
  )?.route;
  assert.ok(adminDistributorRoutes.some((r) =>
    r.path === "/:id/finance/settlement-requests/:requestId/review" && r.methods.includes("post")
  ));
  assert.equal(reviewRoute?.stack.slice(-1)[0]?.handle, reviewAdminDistributorSettlementRequest);
  const adminRemittanceEvidenceRoute = adminDistributorDetailRouter.stack.find((layer) =>
    layer.route?.path === "/:id/finance/remittances/:batchId/evidence" && layer.route.methods.get
  )?.route;
  assert.equal(adminRemittanceEvidenceRoute?.stack.slice(-1)[0]?.handle, getAdminDistributorCashRemittanceEvidence);

  const evidenceRoute = distributorRouter.stack.find((layer) =>
    layer.route?.path === "/finance/settlement-requests/:requestId/evidence"
  )?.route;
  assert.equal(evidenceRoute?.stack.slice(-1)[0]?.handle, submitDistributorSettlementRequestEvidence);
});
