import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { getAdminGoodsCatalog } from "../controllers/adminGoodsController.js";

test("Admin goods catalog includes unpublished products and their active inventory variants", async (t) => {
  const originalFindMany = prisma.product.findMany;
  let query;
  prisma.product.findMany = async (input) => {
    query = input;
    return [{
      id: "product-1",
      name: "Configured product",
      published: false,
      image: [],
      sizes: ["M"],
      colors: ["Blue"],
      variants: [],
      inventorySkus: [{ id: "sku-1", size: "M", color: "Blue" }],
    }];
  };
  t.after(() => {
    prisma.product.findMany = originalFindMany;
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

  await getAdminGoodsCatalog({}, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(query.where, { deletedAt: null });
  assert.equal(response.body.products[0].published, false);
  assert.deepEqual(response.body.products[0].variants, [{
    size: "M",
    color: "Blue",
    inventorySkuId: "sku-1",
  }]);
});
