import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../config/db.js";
import { searchAdminCustomers } from "../controllers/customerController.js";

test("Admin customer listing returns unfiltered records with newest accounts first and pagination", async (t) => {
  const originalQueryRaw = prisma.$queryRaw;
  const queries = [];
  prisma.$queryRaw = async (query) => {
    queries.push(query);
    if (query.sql.trimStart().startsWith("SELECT COUNT(*) AS total")) return [{ total: 12 }];
    return [{
      id: "customer-2",
      firstName: "Recent",
      lastName: "Customer",
      name: "Recent Customer",
      email: "recent@example.com",
      phone: "9846000000",
      isDisabled: false,
      createdAt: new Date("2026-12-03T00:00:00.000Z"),
      province: "Bagmati",
      district: "Kathmandu",
      totalSpend: 0,
      totalOrders: 0,
      exchangeCount: 0,
      latestOrderDate: null,
    }];
  };
  t.after(() => {
    prisma.$queryRaw = originalQueryRaw;
  });

  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await searchAdminCustomers({ query: { page: "2", limit: "1" } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.customers[0].id, "customer-2");
  assert.deepEqual(response.body.pagination, {
    page: 2,
    limit: 1,
    total: 12,
    totalPages: 12,
    hasNextPage: true,
    hasPreviousPage: true,
  });
  const customerQuery = queries.find((query) => !query.sql.trimStart().startsWith("SELECT COUNT(*) AS total"));
  assert.ok(customerQuery.sql.includes("WHERE 1 = 1"));
  assert.ok(customerQuery.sql.includes("ORDER BY a.createdAt DESC, u.id ASC"));
  assert.ok(customerQuery.sql.includes("LIMIT"));
  assert.ok(customerQuery.sql.includes("OFFSET"));
});
