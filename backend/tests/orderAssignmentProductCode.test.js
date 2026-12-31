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

test("distributor order details show variant SKU and linked unit QR codes", async (t) => {
  const order = {
    id: "order-1",
    items: [{
      productId: "product-1",
      inventorySkuId: "sku-1",
      productCode: "product-1",
      inventoryUnitIds: ["unit-1"],
      name: "Jacket",
      size: "XL",
      color: "Black",
      quantity: 1,
    }],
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
  let responseStatus = 200;
  let linkedUnitSku = { id: "sku-1", productId: "product-1", sizeKey: "xl", colorKey: "black" };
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
      id: "sku-1",
      productId: "product-1",
      sizeKey: "xl",
      colorKey: "black",
      skuCode: "JACKET-XL-BLK",
    }];
  });
  stubMethod(t, prisma.inventoryUnit, "findMany", async ({ where }) => {
    assert.deepEqual(where, { id: { in: ["unit-1"] } });
    return [{ id: "unit-1", unitCode: "FL4LD6KU", inventorySku: linkedUnitSku }];
  });
  stubMethod(t, prisma, "$transaction", async (callback) => callback({
    order: { findUnique: async () => order },
  }));

  await getAssignmentById(
    { params: { id: "assignment-1" }, manufacturerId: null, distributorId: "distributor-1" },
    {
      status(status) {
        responseStatus = status;
        return this;
      },
      json: (body) => { responseBody = body; },
    },
  );

  assert.equal(responseStatus, 200);
  assert.equal(responseBody.success, true);
  assert.equal(responseBody.assignment.order.items[0].skuCode, "JACKET-XL-BLK");
  assert.equal(responseBody.assignment.order.items[0].productCode, "JACKET-XL-BLK");
  assert.deepEqual(responseBody.assignment.order.items[0].inventoryUnitCodes, ["FL4LD6KU"]);

  linkedUnitSku = { productId: "another-product", sizeKey: "xl", colorKey: "black" };
  responseStatus = 200;
  await getAssignmentById(
    { params: { id: "assignment-1" }, manufacturerId: null, distributorId: "distributor-1" },
    {
      status(status) {
        responseStatus = status;
        return this;
      },
      json: (body) => { responseBody = body; },
    },
  );

  assert.equal(responseStatus, 409);
  assert.equal(responseBody.code, "ORDER_UNIT_SKU_MISMATCH");
});

test("delivered distributor order without saved inventoryUnitIds recovers QR codes from ORDER_PICK scans", async (t) => {
  const order = {
    id: "order-delivered-legacy",
    orderType: "WEBSITE",
    items: [{
      productId: "product-1",
      inventorySkuId: "sku-1",
      name: "Jacket",
      size: "M",
      color: "Black",
      quantity: 1,
    }],
    address: {},
    date: 1760000000000n,
    assignedGiftId: null,
    assignedGiftInventoryId: null,
    assignedDistributorGiftInventoryId: null,
    giftStatus: null,
    fulfillmentStatus: "delivered",
    manufacturerId: null,
    distributorId: "distributor-1",
    serializedUnitSales: [],
  };
  const assignment = {
    id: "assignment-delivered-1",
    orderId: order.id,
    status: "delivered",
    manufacturerId: null,
    distributorId: "distributor-1",
    assignedAt: new Date(),
    distributor: {},
  };
  let responseBody;
  let responseStatus = 200;

  stubMethod(t, prisma.orderAssignment, "findUnique", async () => assignment);
  stubMethod(t, prisma.order, "findUnique", async () => order);
  stubMethod(t, prisma.deliveryOrder, "findUnique", async () => null);
  stubMethod(t, prisma.warehouseScanEvent, "findMany", async () => [{
    id: "scan-1",
    inventorySkuId: "sku-1",
    inventoryUnitId: "unit-99",
    scanCode: "QR-JACKET-99",
    operation: "PICK",
    quantity: 1,
    matched: true,
    details: {},
    createdAt: new Date(),
    inventoryUnit: { unitCode: "QR-JACKET-99" },
  }]);
  stubMethod(t, prisma.inventorySku, "findMany", async () => [{
    id: "sku-1",
    productId: "product-1",
    size: "M",
    color: "Black",
    sizeKey: "m",
    colorKey: "black",
    skuCode: "JACKET-M-BLK",
    product: { name: "Jacket" },
  }]);
  stubMethod(t, prisma.inventoryUnit, "findMany", async () => [{
    id: "unit-99",
    unitCode: "QR-JACKET-99",
    inventorySku: { id: "sku-1", productId: "product-1", sizeKey: "m", colorKey: "black" },
  }]);
  stubMethod(t, prisma, "$transaction", async (callback) => callback({
    order: { findUnique: async () => order },
  }));

  await getAssignmentById(
    { params: { id: assignment.id }, manufacturerId: null, distributorId: "distributor-1" },
    {
      status(status) {
        responseStatus = status;
        return this;
      },
      json: (body) => { responseBody = body; },
    },
  );

  assert.equal(responseStatus, 200);
  assert.equal(responseBody.success, true);
  assert.deepEqual(responseBody.assignment.order.items[0].inventoryUnitCodes, ["QR-JACKET-99"]);
});
