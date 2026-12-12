import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { getCOGSOverview } from "../controllers/cogsController.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

test("COGS overview reports weighted actual Admin Goods purchase cost per product", async (t) => {
  stubMethod(t, prisma.product, "findMany", async () => [{
    id: "product-1",
    name: "Purchased product",
    image: [],
    category: "Clothing",
    subCategory: "Hoodies",
    price: 250,
    discount: 0,
    sizes: [],
    colors: [],
    variants: [],
    published: true,
  }]);
  stubMethod(t, prisma.manufacturerInventory, "findMany", async () => []);
  stubMethod(t, prisma.manufacturer, "findMany", async () => []);
  stubMethod(t, prisma.manufacturerInventoryCostLayer, "findMany", async (query) => {
    assert.deepEqual(query.where, {
      adminGoodsPurchaseLineId: { not: null },
      producedQuantity: { gt: 0 },
    });
    return [
      { productId: "product-1", producedQuantity: 2, unitCogs: new Prisma.Decimal("100") },
      { productId: "product-1", producedQuantity: 1, unitCogs: new Prisma.Decimal("130") },
    ];
  });

  const response = {
    body: null,
    json(body) {
      this.body = body;
      return this;
    },
  };

  await getCOGSOverview({}, response);

  const product = response.body.data.matrix[0];
  assert.equal(product.avgAdminPurchaseCost, 110);
  assert.equal(product.totalAdminPurchaseCost, 330);
  assert.equal(product.adminPurchaseUnits, 3);
});
