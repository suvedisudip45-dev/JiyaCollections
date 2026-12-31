import assert from "node:assert/strict";
import test from "node:test";
import {
  assertDistributorOrderScansComplete,
  getDistributorOrderScanProgress,
  includeScannedOrderPickUnitIds,
  includeScannedUnitIds,
  recordDistributorOrderScan,
} from "../services/distributorOrderScanService.js";

const makeTransaction = ({ quantity = 2 } = {}) => {
  const sku = {
    id: "sku-small-red",
    productId: "product-shirt",
    size: "S",
    color: "Red",
    sizeKey: "s",
    colorKey: "red",
    isActive: true,
    skuCode: "SHIRT-S-RED",
    product: { id: "product-shirt", name: "Shirt", image: [], price: 100 },
    balances: [{ quantityOnHand: 5, reservedQuantity: 0 }],
  };
  const otherSku = {
    ...sku,
    id: "sku-large-blue",
    size: "L",
    color: "Blue",
    skuCode: "SHIRT-L-BLUE",
  };
  const events = [];
  const units = [];
  const sales = [];
  return {
    events,
    units,
    sales,
    orderAssignment: {
      findFirst: async () => ({ id: "assignment-1", orderId: "order-1", status: "letter_ready" }),
    },
    order: {
      findUnique: async () => ({
        id: "order-1",
        orderType: "WEBSITE",
        directOrderType: null,
        userId: "customer-1",
        address: { name: "Customer One", phone: "9800000000", email: "customer@example.com" },
        items: [{
          productId: "product-shirt",
          inventorySkuId: sku.id,
          name: "Shirt",
          size: "S",
          color: "Red",
          quantity,
        }],
      }),
    },
    customerReturn: {
      findFirst: async () => ({
        id: "return-1",
        orderId: "order-1",
        lifecycleStatus: "DISTRIBUTOR_RETURN_PENDING",
        inspectedAt: null,
        items: [{
          productId: "product-shirt",
          inventorySkuId: sku.id,
          name: "Shirt",
          size: "S",
          color: "Red",
          quantity,
        }],
      }),
    },
    inventorySku: {
      findMany: async () => [sku, otherSku],
      findFirst: async ({ where }) => [sku, otherSku].find((item) => (
        item.isActive && (item.id === where.OR[0].id || item.skuCode === where.OR[1].skuCode)
      )) || null,
    },
    inventoryUnit: {
      findUnique: async ({ where }) => units.find((unit) => unit.unitCode === where.unitCode) || null,
    },
    inventoryUnitSale: {
      findFirst: async ({ where }) => sales.find((sale) =>
        sale.inventoryUnitId === where.inventoryUnitId && sale.orderId === where.orderId
      ) || null,
      findMany: async ({ where }) => sales.filter((sale) => {
        const unit = units.find((candidate) => candidate.id === sale.inventoryUnitId);
        return sale.orderId === where.orderId && unit?.inventorySkuId === where.inventoryUnit.inventorySkuId;
      }),
    },
    user: {
      findUnique: async () => ({ name: "Customer One", email: "customer@example.com", phone: "9800000000" }),
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => events.filter((event) => (
        event.distributorId === where.distributorId &&
        event.referenceType === where.referenceType &&
        event.referenceId === where.referenceId &&
        where.operation.in.includes(event.operation)
      )),
      findUnique: async ({ where }) => events.find((event) => event.idempotencyKey === where.idempotencyKey) || null,
      findFirst: async ({ where }) => events.find((event) => (
        event.id === where.id &&
        event.distributorId === where.distributorId &&
        event.referenceType === where.referenceType &&
        event.referenceId === where.referenceId &&
        event.operation === where.operation &&
        event.matched === where.matched
      )) || null,
      create: async ({ data }) => {
        const event = { id: `scan-${events.length + 1}`, createdAt: new Date(), ...data };
        events.push(event);
        return event;
      },
    },
  };
};

const recordScan = (tx, idempotencyKey, scanCode = "SHIRT-S-RED", contextType = "ORDER_PICK", condition) => recordDistributorOrderScan({
  tx,
  distributorId: "distributor-1",
  actorId: "account-1",
  contextType,
  contextId: contextType === "CUSTOMER_RETURN" ? "return-1" : "assignment-1",
  scanCode,
  condition,
  idempotencyKey,
});

test("order pick scans are SKU-bound, capped to order quantity, and required before packing", async () => {
  const tx = makeTransaction({ quantity: 2 });
  const firstScan = await recordScan(tx, "scan-key-1");
  assert.equal(firstScan.expectedQuantity, 2);
  assert.equal(firstScan.scannedQuantity, 1);
  assert.equal(firstScan.complete, false);
  await assert.rejects(
    assertDistributorOrderScansComplete({
      tx,
      distributorId: "distributor-1",
      contextType: "ORDER_PICK",
      contextId: "assignment-1",
    }),
    { code: "ORDER_SCAN_INCOMPLETE" },
  );

  const complete = await recordScan(tx, "scan-key-2");
  assert.equal(complete.scannedQuantity, 2);
  assert.equal(complete.complete, true);
  await assert.doesNotReject(assertDistributorOrderScansComplete({
    tx,
    distributorId: "distributor-1",
    contextType: "ORDER_PICK",
    contextId: "assignment-1",
  }));
  await assert.rejects(recordScan(tx, "scan-key-3"), { code: "ORDER_SCAN_QUANTITY_COMPLETE" });
});

test("order scans reject unrequested variants and can void an accidental scan", async () => {
  const tx = makeTransaction({ quantity: 1 });
  await assert.rejects(recordScan(tx, "wrong-sku-key", "SHIRT-L-BLUE"), {
    code: "ORDER_SCAN_SKU_NOT_EXPECTED",
  });

  const scanned = await recordScan(tx, "scan-key-1");
  assert.equal(scanned.complete, true);
  const undone = await recordDistributorOrderScan({
    tx,
    distributorId: "distributor-1",
    actorId: "account-1",
    contextType: "ORDER_PICK",
    contextId: "assignment-1",
    action: "UNDO",
    scanId: scanned.scans[0].id,
  });
  assert.equal(undone.scannedQuantity, 0);
  assert.equal(undone.complete, false);
});

test("serialized order-pick scans are carried into fulfillment unit selections and voids are excluded", async () => {
  const tx = makeTransaction({ quantity: 1 });
  tx.units.push({
    id: "unit-1",
    unitCode: "UNIT:product-shirt:unit-1",
    inventorySkuId: "sku-small-red",
    status: "IN_STOCK",
    currentLocation: null,
    inventorySku: {
      id: "sku-small-red",
      skuCode: "SHIRT-S-RED",
      productId: "product-shirt",
      size: "S",
      color: "Red",
      product: { id: "product-shirt", name: "Shirt", image: [], price: 100 },
    },
  });
  const items = [{
    productId: "product-shirt",
    inventorySkuId: "sku-small-red",
    name: "Shirt",
    size: "S",
    color: "Red",
    quantity: 1,
  }];
  const scanned = await recordScan(tx, "pick-unit-scan", "UNIT:product-shirt:unit-1");
  assert.deepEqual(
    await includeScannedOrderPickUnitIds({
      tx,
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      items,
    }),
    [{ ...items[0], inventoryUnitIds: ["unit-1"] }],
  );

  await recordDistributorOrderScan({
    tx,
    distributorId: "distributor-1",
    actorId: "account-1",
    contextType: "ORDER_PICK",
    contextId: "assignment-1",
    action: "UNDO",
    scanId: scanned.scans[0].id,
  });
  assert.deepEqual(
    await includeScannedOrderPickUnitIds({
      tx,
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      items: [{ ...items[0], inventoryUnitIds: ["unit-1"] }],
    }),
    [items[0]],
  );
});

test("serialized scan IDs are consumed once across repeated item lines for the same variant", () => {
  const progress = {
    lines: [{
      productId: "product-shirt",
      inventorySkuId: "sku-small-red",
      size: "S",
      color: "Red",
    }],
    scans: [
      { inventorySkuId: "sku-small-red", inventoryUnitId: "unit-1" },
      { inventorySkuId: "sku-small-red", inventoryUnitId: "unit-2" },
    ],
  };
  const items = [
    { productId: "product-shirt", inventorySkuId: "sku-small-red", size: "S", color: "Red", quantity: 1 },
    { productId: "product-shirt", inventorySkuId: "sku-small-red", size: "S", color: "Red", quantity: 1 },
  ];

  assert.deepEqual(includeScannedUnitIds(progress, items), [
    { ...items[0], inventoryUnitIds: ["unit-1"] },
    { ...items[1], inventoryUnitIds: ["unit-2"] },
  ]);
});

test("return inspection quantities and conditions must match order-bound scans", async () => {
  const tx = makeTransaction({ quantity: 1 });
  const progress = await recordScan(tx, "return-scan-1", "SHIRT-S-RED", "CUSTOMER_RETURN", "GOOD");
  assert.equal(progress.complete, true);

  await assert.rejects(
    assertDistributorOrderScansComplete({
      tx,
      distributorId: "distributor-1",
      contextType: "CUSTOMER_RETURN",
      contextId: "return-1",
      inspectedItems: [{
        productId: "product-shirt",
        size: "S",
        color: "Red",
        quantity: 1,
        condition: "DAMAGED",
      }],
    }),
    { code: "ORDER_SCAN_CONDITION_MISMATCH" },
  );
  await assert.doesNotReject(assertDistributorOrderScansComplete({
    tx,
    distributorId: "distributor-1",
    contextType: "CUSTOMER_RETURN",
    contextId: "return-1",
    inspectedItems: [{
      productId: "product-shirt",
      size: "S",
      color: "Red",
      quantity: 1,
      condition: "GOOD",
    }],
  }));
});

test("serialized return scans require the sold unit QR, prevent duplicate units, and expose its purchaser", async () => {
  const tx = makeTransaction({ quantity: 1 });
  tx.units.push({
    id: "unit-1",
    unitCode: "UNIT:product-shirt:unit-1",
    inventorySkuId: "sku-small-red",
    status: "SOLD",
    currentLocation: null,
    inventorySku: {
      id: "sku-small-red",
      skuCode: "SHIRT-S-RED",
      productId: "product-shirt",
      size: "S",
      color: "Red",
      product: { id: "product-shirt", name: "Shirt", image: [], price: 100 },
    },
  });
  tx.sales.push({ inventoryUnitId: "unit-1", orderId: "order-1" });

  await assert.rejects(
    recordScan(tx, "return-sku-code", "SHIRT-S-RED", "CUSTOMER_RETURN", "GOOD"),
    { code: "RETURN_UNIT_CODE_REQUIRED" },
  );
  const progress = await recordScan(tx, "return-unit-code", "UNIT:product-shirt:unit-1", "CUSTOMER_RETURN", "GOOD");
  assert.equal(progress.scans[0].inventoryUnitId, "unit-1");
  assert.equal(progress.scans[0].scanCode, "UNIT:product-shirt:unit-1");
  assert.deepEqual(progress.scans[0].purchaser, {
    name: "Customer One",
    phone: "9800000000",
    email: "customer@example.com",
  });
  await assert.rejects(
    recordScan(tx, "return-unit-duplicate", "UNIT:product-shirt:unit-1", "CUSTOMER_RETURN", "GOOD"),
    { code: "ORDER_SCAN_UNIT_ALREADY_SCANNED" },
  );
});

test("order pick requires unit QR when serialized units exist in distributor stock and rejects unavailable units", async () => {
  const tx = makeTransaction({ quantity: 1 });
  tx.units.push(
    {
      id: "unit-in-stock",
      unitCode: "QR-UNIT-001",
      inventorySkuId: "sku-small-red",
      status: "IN_STOCK",
      currentLocation: {
        id: "loc-dist-1",
        distributorId: "distributor-1",
        kind: "DISTRIBUTOR",
        inventoryOwner: "PLATFORM",
        isActive: true,
      },
      inventorySku: {
        id: "sku-small-red",
        skuCode: "SHIRT-S-RED",
        productId: "product-shirt",
        size: "S",
        color: "Red",
        product: { id: "product-shirt", name: "Shirt", image: [], price: 100 },
      },
    },
    {
      id: "unit-sold",
      unitCode: "QR-UNIT-SOLD",
      inventorySkuId: "sku-small-red",
      status: "SOLD",
      currentLocation: null,
      inventorySku: {
        id: "sku-small-red",
        skuCode: "SHIRT-S-RED",
        productId: "product-shirt",
        size: "S",
        color: "Red",
        product: { id: "product-shirt", name: "Shirt", image: [], price: 100 },
      },
    },
  );
  tx.inventoryBalance = {
    findMany: async () => [{ quantityOnHand: 5, reservedQuantity: 0 }],
  };
  tx.inventoryUnit.findFirst = async ({ where }) =>
    tx.units.find((unit) => unit.inventorySkuId === where.inventorySkuId && unit.status === "IN_STOCK") || null;

  await assert.rejects(
    recordScan(tx, "pick-sku-only", "SHIRT-S-RED", "ORDER_PICK"),
    { code: "ORDER_SCAN_UNIT_QR_REQUIRED" },
  );
  await assert.rejects(
    recordScan(tx, "pick-sold-unit", "QR-UNIT-SOLD", "ORDER_PICK"),
    { code: "ORDER_SCAN_UNIT_UNAVAILABLE" },
  );
  const progress = await recordScan(tx, "pick-qr-unit", "QR-UNIT-001", "ORDER_PICK");
  assert.equal(progress.complete, true);
  assert.equal(progress.scans[0].inventoryUnitId, "unit-in-stock");
  assert.equal(progress.scans[0].unitCode, "QR-UNIT-001");
});
