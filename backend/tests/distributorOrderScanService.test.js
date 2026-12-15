import assert from "node:assert/strict";
import test from "node:test";
import {
  assertDistributorOrderScansComplete,
  getDistributorOrderScanProgress,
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
  return {
    events,
    orderAssignment: {
      findFirst: async () => ({ id: "assignment-1", orderId: "order-1", status: "letter_ready" }),
    },
    order: {
      findUnique: async () => ({
        id: "order-1",
        orderType: "WEBSITE",
        directOrderType: null,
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
