import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDistributorGrowth,
  reviewDistributorGrowthRecommendation,
} from "../services/distributorGrowthService.js";

const createHarness = () => {
  const state = {
    distributor: {
      id: "dist-1",
      name: "Store One",
      isActive: true,
      status: "ACTIVE",
      qualityRating: 4.8,
      ratingCount: 40,
      initialStockLimit: 100,
      maximumStockLimit: 100,
    },
    recommendations: [],
  };
  const client = {
    $transaction: async (callback) => callback(client),
    distributor: {
      findUnique: async () => state.distributor,
      update: async ({ data }) => Object.assign(state.distributor, data),
    },
    orderAssignment: {
      findMany: async () => [
        ...Array.from({ length: 38 }, () => ({ status: "DELIVERED", deliveredAt: new Date() })),
        ...Array.from({ length: 2 }, () => ({ status: "RETURNED", returnedAt: new Date() })),
      ],
    },
    distributorRemittanceBatch: { count: async () => 0 },
    inventoryDiscrepancy: { count: async () => 0 },
    inventoryLocation: { findMany: async () => [{ id: "location-1" }] },
    inventoryBalance: { aggregate: async () => ({ _sum: { quantityOnHand: 80, reservedQuantity: 20 } }) },
    distributorGrowthRecommendation: {
      findUnique: async ({ where }) => state.recommendations.find((item) => item.idempotencyKey === where.idempotencyKey) || null,
      findFirst: async ({ where }) => state.recommendations.find((item) => item.id === where.id && item.distributorId === where.distributorId) || null,
      create: async ({ data }) => {
        const recommendation = { id: `growth-${state.recommendations.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        state.recommendations.push(recommendation);
        return recommendation;
      },
      update: async ({ where, data }) => {
        const recommendation = state.recommendations.find((item) => item.id === where.id);
        Object.assign(recommendation, data);
        return recommendation;
      },
    },
    systemAuditOutbox: { create: async ({ data }) => ({ id: data.id }) },
  };
  return { client, state };
};

test("eligible distributor receives stock and territory recommendations", async () => {
  const { client, state } = createHarness();
  const result = await evaluateDistributorGrowth({
    distributorId: "dist-1",
    client,
    now: new Date("2026-12-12T00:00:00Z"),
  });
  assert.equal(result.eligible, true);
  assert.equal(result.metrics.delivered, 38);
  assert.equal(result.metrics.returned, 2);
  assert.equal(result.metrics.successRate, 95);
  assert.equal(result.metrics.returnRate, 5);
  assert.deepEqual(result.recommendations.map((item) => item.recommendationType).sort(), ["STOCK_LIMIT", "TERRITORY"]);
  assert.equal(state.recommendations.length, 2);
});

test("approved stock recommendation updates limit without changing distributor identity", async () => {
  const { client, state } = createHarness();
  await evaluateDistributorGrowth({ distributorId: "dist-1", client, now: new Date("2026-12-12T00:00:00Z") });
  const stockRecommendation = state.recommendations.find((item) => item.recommendationType === "STOCK_LIMIT");
  const result = await reviewDistributorGrowthRecommendation({
    recommendationId: stockRecommendation.id,
    distributorId: "dist-1",
    decision: "APPROVE",
    adminAccountId: "admin-1",
    client,
  });
  assert.equal(result.recommendation.status, "APPROVED");
  assert.equal(state.distributor.maximumStockLimit, stockRecommendation.proposedValue.maximumStockLimit);
});

test("growth recommendation does not create a limit below actual stock usage", async () => {
  const { client, state } = createHarness();
  state.distributor.initialStockLimit = 100;
  state.distributor.maximumStockLimit = 50;
  const result = await evaluateDistributorGrowth({ distributorId: "dist-1", client, now: new Date("2026-12-12T00:00:00Z") });
  const stockRecommendation = result.recommendations.find((item) => item.recommendationType === "STOCK_LIMIT");
  assert.equal(stockRecommendation.proposedValue.maximumStockLimit, 200);
});
