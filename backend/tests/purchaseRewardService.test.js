import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import {
  addPurchaseRewardVoucherCodes,
  decryptPurchaseRewardCode,
  encryptPurchaseRewardCode,
  preparePurchaseRewardOutcomesForCheckout,
  reconcilePurchaseRewardsForOrderChange,
  resolvePurchaseRewardOutcomesForOrder,
  savePurchaseRewardCampaign,
} from "../services/purchaseRewardService.js";

const testSecret = "purchase-reward-test-secret-with-at-least-32-chars";
const order = (overrides = {}) => ({
  id: "order-1",
  userId: "customer-1",
  checkoutGroupId: null,
  date: BigInt(new Date("2026-12-23T01:00:00.000Z").getTime()),
  status: "Order Placed",
  payment: false,
  items: [{ productId: "product-1", quantity: 1, lineTotal: "1500.00" }],
  ...overrides,
});

const campaign = (overrides = {}) => ({
  id: "campaign-1",
  name: "Ticket promotion",
  description: null,
  terms: "One code per qualifying checkout.",
  triggerType: "ORDER_VALUE",
  minimumSpend: new Prisma.Decimal("1000.00"),
  productIds: [],
  minimumProductQuantity: 1,
  loyaltyTierName: null,
  rewardMode: "GUARANTEED",
  winProbabilityBps: null,
  rewardTitle: "Movie ticket",
  rewardDescription: "One digital ticket.",
  startsAt: new Date("2026-12-22T00:00:00.000Z"),
  endsAt: new Date("2026-12-30T00:00:00.000Z"),
  isActive: true,
  maxAwards: null,
  awardsReserved: 0,
  ...overrides,
});

const makePrepareClient = (activeCampaign = campaign()) => {
  const calls = { outcomeCreates: 0, voucherClaims: 0, campaignDeactivations: 0 };
  return {
    calls,
    purchaseRewardCampaign: {
      findMany: async () => [activeCampaign],
      updateMany: async ({ data }) => {
        if (data?.isActive === false) calls.campaignDeactivations += 1;
        return { count: 1 };
      },
      findUnique: async () => ({ maxAwards: activeCampaign.maxAwards, awardsReserved: 1 }),
    },
    purchaseRewardOutcome: {
      findUnique: async () => null,
      create: async ({ data }) => {
        calls.outcomeCreates += 1;
        return { id: "outcome-1", ...data };
      },
    },
    purchaseRewardVoucher: {
      findFirst: async () => ({ id: "voucher-1" }),
      updateMany: async () => {
        calls.voucherClaims += 1;
        return { count: 1 };
      },
      count: async () => 1,
    },
  };
};

test("digital reward codes are authenticated-encrypted and reject the wrong secret", () => {
  const encrypted = encryptPurchaseRewardCode("TICKET-ABCD-1234", testSecret);
  assert.notEqual(encrypted.ciphertext, "TICKET-ABCD-1234");
  assert.equal(decryptPurchaseRewardCode(encrypted, testSecret), "TICKET-ABCD-1234");
  assert.throws(
    () => decryptPurchaseRewardCode(encrypted, "different-secret-with-more-than-32-characters"),
    /could not be decrypted/i,
  );
});

test("a guaranteed spend promotion reserves one voucher for a qualifying checkout", async () => {
  const client = makePrepareClient();
  const result = await preparePurchaseRewardOutcomesForCheckout({
    client,
    orders: [order()],
    customerTierName: "Silver",
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].status, "PENDING_DELIVERY");
  assert.equal(result[0].isWinner, true);
  assert.equal(result[0].snapshot.customerTierAtPurchase, "Silver");
  assert.equal(client.calls.outcomeCreates, 1);
  assert.equal(client.calls.voucherClaims, 2);
});

test("non-qualifying purchases do not create an outcome or reserve a code", async () => {
  const client = makePrepareClient(campaign({
    minimumSpend: new Prisma.Decimal("2000.00"),
  }));
  const result = await preparePurchaseRewardOutcomesForCheckout({
    client,
    orders: [order()],
  });

  assert.deepEqual(result, []);
  assert.equal(client.calls.outcomeCreates, 0);
  assert.equal(client.calls.voucherClaims, 0);
});

test("product and loyalty promotions match their server-side purchase snapshots", async () => {
  const productClient = makePrepareClient(campaign({
    triggerType: "PRODUCT_PURCHASE",
    productIds: ["product-1"],
    minimumProductQuantity: 2,
  }));
  const productResult = await preparePurchaseRewardOutcomesForCheckout({
    client: productClient,
    orders: [order({ items: [{ productId: "product-1", quantity: 2, lineTotal: "100.00" }] })],
  });
  assert.equal(productResult.length, 1);

  const loyaltyClient = makePrepareClient(campaign({
    triggerType: "LOYALTY_TIER",
    loyaltyTierName: "Silver",
  }));
  const loyaltyResult = await preparePurchaseRewardOutcomesForCheckout({
    client: loyaltyClient,
    orders: [order()],
    customerTierName: "Silver",
  });
  assert.equal(loyaltyResult.length, 1);
  assert.equal(loyaltyResult[0].snapshot.customerTierAtPurchase, "Silver");
});

test("chance-based rewards cannot be configured for spend or loyalty triggers", async () => {
  await assert.rejects(
    savePurchaseRewardCampaign({
      name: "Guaranteed spend",
      rewardTitle: "Movie ticket",
      triggerType: "ORDER_VALUE",
      rewardMode: "CHANCE",
      winProbabilityBps: 5000,
      minimumSpend: "1000",
      startsAt: "2026-12-22T00:00:00.000Z",
      endsAt: "2026-12-30T00:00:00.000Z",
    }, {}),
    /only for specific-product promotions/i,
  );
});

test("a checkout reward waits for every active order in its split checkout", async () => {
  const orders = [
    order({ id: "order-1", checkoutGroupId: "checkout-1", status: "Delivered", payment: true }),
    order({ id: "order-2", checkoutGroupId: "checkout-1", status: "Order Placed", payment: false }),
  ];
  const calls = { issued: 0 };
  const client = {
    order: {
      findUnique: async () => orders[0],
      findMany: async () => orders,
    },
    purchaseRewardOutcome: {
      findMany: async () => [{
        id: "outcome-1",
        campaignId: "campaign-1",
        isWinner: true,
        status: "PENDING_DELIVERY",
      }],
      updateMany: async () => ({ count: 1 }),
    },
    purchaseRewardVoucher: {
      findFirst: async () => ({ id: "voucher-1" }),
      updateMany: async () => {
        calls.issued += 1;
        return { count: 1 };
      },
    },
  };

  assert.deepEqual(await resolvePurchaseRewardOutcomesForOrder(client, "order-1"), []);
  assert.equal(calls.issued, 0);

  orders[1].status = "Delivered";
  orders[1].payment = true;
  assert.deepEqual(await resolvePurchaseRewardOutcomesForOrder(client, "order-1"), ["outcome-1"]);
  assert.equal(calls.issued, 1);
});

test("cancelling a qualifying checkout releases its reserved code", async () => {
  const calls = { voucherReleased: 0, capReleased: 0, outcomeRevoked: 0 };
  const client = {
    order: {
      findUnique: async () => ({ id: "order-1", checkoutGroupId: null }),
      findMany: async () => [],
    },
    purchaseRewardOutcome: {
      findMany: async () => [{
        id: "outcome-1",
        campaignId: "campaign-1",
        orderId: "order-1",
        isWinner: true,
        status: "PENDING_DELIVERY",
        snapshot: {
          triggerType: "ORDER_VALUE",
          minimumSpend: "1000",
        },
      }],
      updateMany: async () => {
        calls.outcomeRevoked += 1;
        return { count: 1 };
      },
    },
    purchaseRewardVoucher: {
      findFirst: async () => ({ id: "voucher-1" }),
      updateMany: async () => {
        calls.voucherReleased += 1;
        return { count: 1 };
      },
    },
    purchaseRewardCampaign: {
      updateMany: async () => {
        calls.capReleased += 1;
        return { count: 1 };
      },
    },
  };

  await reconcilePurchaseRewardsForOrderChange(client, "order-1");
  assert.equal(calls.voucherReleased, 1);
  assert.equal(calls.capReleased, 1);
  assert.equal(calls.outcomeRevoked, 1);
});

test("a returned qualifying order revokes an already-issued reward locally", async () => {
  let voucherRevoked = 0;
  let outcomeRevoked = 0;
  const client = {
    order: {
      findUnique: async () => ({ id: "order-1", checkoutGroupId: null }),
      findMany: async () => [order({ status: "Returned" })],
    },
    purchaseRewardOutcome: {
      findMany: async () => [{
        id: "outcome-1",
        campaignId: "campaign-1",
        orderId: "order-1",
        isWinner: true,
        status: "ISSUED",
        snapshot: {
          triggerType: "ORDER_VALUE",
          minimumSpend: "1000",
        },
      }],
      updateMany: async () => {
        outcomeRevoked += 1;
        return { count: 1 };
      },
    },
    purchaseRewardVoucher: {
      updateMany: async ({ data }) => {
        if (data.status === "REVOKED") voucherRevoked += 1;
        return { count: 1 };
      },
    },
  };

  await reconcilePurchaseRewardsForOrderChange(client, "order-1");
  assert.equal(voucherRevoked, 1);
  assert.equal(outcomeRevoked, 1);
});

test("voucher import encrypts codes and rejects activation without available codes", async (t) => {
  const previousSecret = process.env.PURCHASE_REWARD_VOUCHER_SECRET;
  process.env.PURCHASE_REWARD_VOUCHER_SECRET = testSecret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.PURCHASE_REWARD_VOUCHER_SECRET;
    else process.env.PURCHASE_REWARD_VOUCHER_SECRET = previousSecret;
  });

  let insertedCodes = [];
  const uploadClient = {
    purchaseRewardCampaign: { findUnique: async () => ({ id: "campaign-1", isActive: false }) },
    purchaseRewardVoucher: {
      createMany: async ({ data }) => {
        insertedCodes = data;
        return { count: data.length };
      },
    },
    systemAuditOutbox: { create: async () => ({ id: "audit-1" }) },
  };
  const uploaded = await addPurchaseRewardVoucherCodes({
    campaignId: "campaign-1",
    codes: ["TICKET-SECRET", "ticket-secret"],
    client: uploadClient,
  });
  assert.equal(uploaded.insertedCount, 1);
  assert.equal(uploaded.duplicatesSkipped, 1);
  assert.equal(JSON.stringify(insertedCodes).includes("TICKET-SECRET"), false);

  const activationPayload = {
    id: "campaign-1",
    name: "Ticket promotion",
    rewardTitle: "Movie ticket",
    triggerType: "ORDER_VALUE",
    rewardMode: "GUARANTEED",
    minimumSpend: "1000",
    startsAt: "2026-12-22T00:00:00.000Z",
    endsAt: "2026-12-30T00:00:00.000Z",
    isActive: true,
  };
  const activeCampaign = campaign({ isActive: false });
  await assert.rejects(
    savePurchaseRewardCampaign(activationPayload, {
      purchaseRewardCampaign: { findUnique: async () => ({ ...activeCampaign, id: "campaign-1", awardsReserved: 0 }) },
      purchaseRewardVoucher: { count: async () => 0 },
    }),
    /at least one available/i,
  );
  await assert.rejects(
    savePurchaseRewardCampaign({ ...activationPayload, maxAwards: 1 }, {
      purchaseRewardCampaign: {
        findUnique: async () => ({
          ...activeCampaign,
          id: "campaign-1",
          awardsReserved: 1,
        }),
      },
      purchaseRewardVoucher: { count: async () => 1 },
    }),
    /increase the award cap/i,
  );
});

test("delivery issues a reserved voucher only after all checkout orders are delivered and paid", async () => {
  const deliveredOrder = order({ status: "Delivered", payment: true });
  const calls = { voucherIssued: 0, outcomeResolved: 0 };
  const client = {
    order: { findUnique: async () => deliveredOrder },
    purchaseRewardOutcome: {
      findMany: async () => [{
        id: "outcome-1",
        campaignId: "campaign-1",
        isWinner: true,
        status: "PENDING_DELIVERY",
      }],
      updateMany: async () => {
        calls.outcomeResolved += 1;
        return { count: 1 };
      },
    },
    purchaseRewardVoucher: {
      findFirst: async () => ({ id: "voucher-1" }),
      updateMany: async () => {
        calls.voucherIssued += 1;
        return { count: 1 };
      },
    },
  };

  const resolved = await resolvePurchaseRewardOutcomesForOrder(client, deliveredOrder.id);

  assert.deepEqual(resolved, ["outcome-1"]);
  assert.equal(calls.voucherIssued, 1);
  assert.equal(calls.outcomeResolved, 1);
});

test("an unpaid delivered order does not reveal a reward", async () => {
  let outcomeRead = false;
  const unpaidOrder = order({ status: "Delivered", payment: false });
  const client = {
    order: { findUnique: async () => unpaidOrder },
    purchaseRewardOutcome: {
      findMany: async () => {
        outcomeRead = true;
        return [];
      },
    },
  };

  const resolved = await resolvePurchaseRewardOutcomesForOrder(client, unpaidOrder.id);

  assert.deepEqual(resolved, []);
  assert.equal(outcomeRead, false);
});

test("single-order reward resolution uses the initial order query without a duplicate lookup", async () => {
  let findUniqueCalls = 0;
  const deliveredOrder = order({ status: "Delivered", payment: true });
  const client = {
    order: {
      findUnique: async () => {
        findUniqueCalls += 1;
        return deliveredOrder;
      },
    },
    purchaseRewardOutcome: {
      findMany: async () => [],
    },
  };

  assert.deepEqual(await resolvePurchaseRewardOutcomesForOrder(client, deliveredOrder.id), []);
  assert.equal(findUniqueCalls, 1);
});
