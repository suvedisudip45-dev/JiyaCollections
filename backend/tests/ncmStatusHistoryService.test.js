import assert from "node:assert/strict";
import test from "node:test";
import { recordNcmStatusHistory } from "../services/ncmStatusHistoryService.js";

test("raw NCM status history stores the carrier entry with leg and source metadata", async () => {
  let stored;
  const tx = {
    ncmStatusHistory: {
      createMany: async ({ data, skipDuplicates }) => {
        stored = { data, skipDuplicates };
        return { count: 1 };
      },
    },
  };

  const recorded = await recordNcmStatusHistory({
    tx,
    ncmOrderId: 8123,
    contextType: "ORDER_EXCHANGE",
    leg: "REPLACEMENT",
    source: "NCM_POLL",
    status: "Delivered",
    event: "delivery_completed",
    timestamp: "2026-12-10T12:30:00+05:45",
    rawJson: { status: "Delivered", event: "delivery_completed", added_time: "2026-12-10T12:30:00+05:45" },
    exchangeRequestId: "exchange-1",
  });

  assert.equal(recorded, true);
  assert.equal(stored.skipDuplicates, true);
  assert.equal(stored.data[0].ncmOrderId, 8123);
  assert.equal(stored.data[0].contextType, "ORDER_EXCHANGE");
  assert.equal(stored.data[0].leg, "REPLACEMENT");
  assert.equal(stored.data[0].source, "NCM_POLL");
  assert.equal(stored.data[0].exchangeRequestId, "exchange-1");
  assert.deepEqual(stored.data[0].rawJson, {
    status: "Delivered",
    event: "delivery_completed",
    added_time: "2026-12-10T12:30:00+05:45",
  });
  assert.match(stored.data[0].eventKey, /^[a-f0-9]{64}$/);
});
