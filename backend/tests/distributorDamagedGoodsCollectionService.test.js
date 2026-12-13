import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeDamagedGoodsCollectionLines,
  normalizeDamagedGoodsCollectionReceipt,
  normalizeDamagedGoodsCollectionSchedule,
} from "../services/distributorDamagedGoodsCollectionService.js";

test("damaged-goods pickup schedules require unique SKU lines and a future pickup time", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  assert.deepEqual(normalizeDamagedGoodsCollectionLines([
    { inventorySkuId: "sku-b", scheduledQuantity: "2" },
    { inventorySkuId: "sku-a", scheduledQuantity: 1 },
  ]), [
    { inventorySkuId: "sku-a", scheduledQuantity: 1 },
    { inventorySkuId: "sku-b", scheduledQuantity: 2 },
  ]);
  assert.equal(normalizeDamagedGoodsCollectionSchedule({
    scheduledFor: "2026-12-15T12:00:00.000Z",
    lines: [{ inventorySkuId: "sku-a", scheduledQuantity: 1 }],
    idempotencyKey: "pickup-1",
  }, now).scheduledFor.toISOString(), "2026-12-15T12:00:00.000Z");
  assert.throws(
    () => normalizeDamagedGoodsCollectionSchedule({
      scheduledFor: "2026-12-12T12:00:00.000Z",
      lines: [{ inventorySkuId: "sku-a", scheduledQuantity: 1 }],
      idempotencyKey: "pickup-2",
    }, now),
    { code: "INVALID_DAMAGED_GOODS_SCHEDULE" },
  );
  assert.throws(
    () => normalizeDamagedGoodsCollectionLines([
      { inventorySkuId: "sku-a", scheduledQuantity: 1 },
      { inventorySkuId: "sku-a", scheduledQuantity: 2 },
    ]),
    { code: "INVALID_DAMAGED_GOODS_LINES" },
  );
});

test("damaged-goods pickup receipt records partial handovers without exceeding scheduled units", () => {
  const collectionLines = [
    { id: "line-a", scheduledQuantity: 3 },
    { id: "line-b", scheduledQuantity: 2 },
  ];
  assert.deepEqual(normalizeDamagedGoodsCollectionReceipt({
    idempotencyKey: "pickup-receipt-1",
    notes: "Admin collected available damaged stock.",
    evidence: ["https://example.test/handover.jpg"],
    lines: [
      { collectionLineId: "line-a", collectedQuantity: 2 },
      { collectionLineId: "line-b", collectedQuantity: 0 },
    ],
  }, collectionLines).lines, [
    { collectionLineId: "line-a", collectedQuantity: 2 },
    { collectionLineId: "line-b", collectedQuantity: 0 },
  ]);
  assert.throws(
    () => normalizeDamagedGoodsCollectionReceipt({
      idempotencyKey: "pickup-receipt-2",
      lines: [
        { collectionLineId: "line-a", collectedQuantity: 4 },
        { collectionLineId: "line-b", collectedQuantity: 0 },
      ],
    }, collectionLines),
    { code: "INVALID_DAMAGED_GOODS_RECEIPT" },
  );
});
