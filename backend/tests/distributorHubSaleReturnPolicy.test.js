import test from "node:test";
import assert from "node:assert/strict";
import {
  assertHubSaleReturnWithinWindow,
  isOnlineSelfDeliveryOrder,
  resolveHubSaleReturnWindow,
} from "../services/distributorHubSaleReturnPolicy.js";

const order = (snapshot) => ({
  orderType: "DIRECT_DISTRIBUTOR",
  directOrderType: "HUB_VISIT",
  distributorId: "dist-1",
  date: BigInt(new Date("2026-01-01T10:00:00.000Z").getTime()),
  hubSaleReturnWindowDaysSnapshot: snapshot,
});

test("return service charge eligibility is limited to online self-delivery orders", () => {
  assert.equal(isOnlineSelfDeliveryOrder(
    { deliveryType: "SELF_DELIVERY" },
    { orderType: "ONLINE_STORE", directOrderType: null },
  ), true);
  assert.equal(isOnlineSelfDeliveryOrder(
    { deliveryType: "SELF_DELIVERY" },
    { orderType: "DIRECT_DISTRIBUTOR", directOrderType: "HUB_VISIT" },
  ), false);
  assert.equal(isOnlineSelfDeliveryOrder(
    { deliveryType: "SELF_DELIVERY" },
    { orderType: "DIRECT_DISTRIBUTOR", directOrderType: "PHONE_ORDER" },
  ), false);
  assert.equal(isOnlineSelfDeliveryOrder(
    { deliveryType: "NCM" },
    { orderType: "ONLINE_STORE", directOrderType: null },
  ), false);
});

test("hub-sale return window includes its exact deadline and rejects later physical receipt", async () => {
  const sale = order(7);
  const policy = await resolveHubSaleReturnWindow({ order: sale });

  assert.equal(policy.deadline.toISOString(), "2026-01-08T10:00:00.000Z");
  await assertHubSaleReturnWithinWindow({ order: sale, at: policy.deadline });
  await assert.rejects(
    assertHubSaleReturnWithinWindow({
      order: sale,
      at: new Date(policy.deadline.getTime() + 1),
    }),
    { code: "HUB_SALE_RETURN_WINDOW_EXPIRED" },
  );
});

test("admin-created return requests bypass the hub-sale policy window", async () => {
  const sale = order(0);
  const policy = await assertHubSaleReturnWithinWindow({
    order: sale,
    at: new Date("2026-02-01T10:00:00.000Z"),
    allowAdminOverride: true,
  });

  assert.equal(policy.deadline.toISOString(), "2026-01-01T10:00:00.000Z");
});

test("legacy hub sales use the distributor's current setting and zero disables returns", async () => {
  const client = {
    distributor: {
      findUnique: async () => ({ hubSaleReturnWindowDays: 0 }),
    },
  };
  await assert.rejects(
    assertHubSaleReturnWithinWindow({
      order: order(null),
      at: new Date("2026-01-02T10:00:00.000Z"),
      client,
    }),
    { code: "HUB_SALE_RETURN_WINDOW_EXPIRED" },
  );
});
