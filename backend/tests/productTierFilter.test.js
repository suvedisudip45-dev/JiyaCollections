import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { listProducts } from "../controllers/productController.js";

const createResponse = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("storefront product listing filters by normalized product tier", async (t) => {
  const originalFindMany = prisma.product.findMany;
  const originalCount = prisma.product.count;
  let query;
  prisma.product.findMany = async (input) => {
    query = input;
    return [];
  };
  prisma.product.count = async () => 0;
  t.after(() => {
    prisma.product.findMany = originalFindMany;
    prisma.product.count = originalCount;
  });

  const response = createResponse();
  await listProducts({ query: { tier: "s" } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(query.where.tier, "S");
  assert.equal(response.body.pagination.total, 0);
});

test("storefront product listing rejects unsupported tier filters", async () => {
  const response = createResponse();

  await listProducts({ query: { tier: "C" } }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "INVALID_PRODUCT_TIER");
});
