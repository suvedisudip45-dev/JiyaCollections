import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { getAssignmentById } from "../controllers/orderAssignmentController.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

test("distributor order details resolve the attached variant SKU product code", async (t) => {
  const order = {
    id: "order-1",
    items: [{ productId: "product-1", name: "Jacket", size: "XL", color: "Black", quantity: 1 }],
    address: {},
    date: 1760000000000n,
    assignedGiftId: null,
    assignedGiftInventoryId: null,
    assignedDistributorGiftInventoryId: null,
    giftStatus: null,
    fulfillmentStatus: "assigned",
    manufacturerId: null,
    distributorId: "distributor-1",
    serializedUnitSales: [],
  };
  let responseBody;
  const assignment = {
    id: "assignment-1",
    orderId: order.id,
    manufacturerId: null,
    distributorId: "distributor-1",
    assignedAt: new Date(),
    distributor: {},
  };
  stubMethod(t, prisma.orderAssignment, "findUnique", async () => assignment);
  stubMethod(t, prisma.order, "findUnique", async () => order);
  stubMethod(t, prisma.deliveryOrder, "findUnique", async () => null);
  stubMethod(t, prisma.inventorySku, "findMany", async ({ where }) => {
    assert.deepEqual(where.OR, [{
      productId: "product-1",
      sizeKey: "xl",
      colorKey: "black",
    }]);
    return [{
      productId: "product-1",
      sizeKey: "xl",
      colorKey: "black",
      skuCode: "JACKET-XL-BLK",
    }];
  });
  stubMethod(t, prisma, "$transaction", async (callback) => callback({
    order: { findUnique: async () => order },
  }));

  await getAssignmentById(
    { params: { id: "assignment-1" }, manufacturerId: null, distributorId: "distributor-1" },
    { json: (body) => { responseBody = body; } },
  );

  assert.equal(responseBody.success, true);
  assert.equal(responseBody.assignment.order.items[0].productCode, "JACKET-XL-BLK");
});
