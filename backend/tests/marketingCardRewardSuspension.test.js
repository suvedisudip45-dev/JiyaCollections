import assert from "node:assert/strict";
import test from "node:test";
import {
  getMarketingCardRewardSnapshot,
  releaseMarketingCardExchangeLock,
  restoreMarketingCardRewardAfterReturnRejection,
  suspendMarketingCardRewardForReturn,
} from "../services/marketingCardRewardSuspensionService.js";

const card = {
  id: "card-1",
  cardCode: "CARD-1",
  physicalStatus: "ATTACHED",
  hasBenefit: true,
  benefitId: "benefit-1",
  benefit: { id: "benefit-1", name: "Store discount", benefitType: "DISCOUNT", status: "ACTIVE" },
  campaign: { name: "Partner campaign", isOwnStore: false },
};

const makeClient = (initialRedemption = null) => {
  let redemption = initialRedemption;
  const events = [];
  const client = {
    marketingCardOrder: {
      findFirst: async () => ({ cardId: card.id }),
    },
    marketingCard: {
      findUnique: async () => card,
      updateMany: async ({ where, data }) => {
        if (where.id !== card.id || data.exchangeLockRequestId !== null) return { count: 0 };
        client.exchangeLockRequestId = null;
        return { count: 1 };
      },
    },
    marketingBenefitRedemption: {
      findUnique: async () => redemption,
      updateMany: async ({ where, data }) => {
        if (!redemption || where.id !== redemption.id || where.status !== redemption.status) return { count: 0 };
        redemption = { ...redemption, ...data };
        return { count: 1 };
      },
      create: async ({ data }) => {
        redemption = {
          id: "redemption-1",
          claimedAt: null,
          redeemedAt: null,
          suspendedFromStatus: null,
          ...data,
        };
        return redemption;
      },
      deleteMany: async ({ where }) => {
        if (!redemption || where.id !== redemption.id || redemption.suspendedForReturnId !== where.suspendedForReturnId) {
          return { count: 0 };
        }
        redemption = null;
        return { count: 1 };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
    getRedemption: () => redemption,
    events,
  };
  return client;
};

test("return requests suspend redeemed partner benefits and rejection restores the prior redemption", async () => {
  const redemption = {
    id: "redemption-1",
    status: "REDEEMED",
    claimedAt: null,
    redeemedAt: new Date("2026-12-01T10:00:00.000Z"),
    suspendedFromStatus: null,
    suspendedAt: null,
    suspensionReason: null,
    suspendedForReturnId: null,
  };
  const client = makeClient(redemption);

  const snapshot = await suspendMarketingCardRewardForReturn({
    client,
    orderId: "order-1",
    customerId: "customer-1",
    returnId: "return-1",
    now: new Date("2026-12-03T10:00:00.000Z"),
  });

  assert.equal(client.getRedemption().status, "SUSPENDED");
  assert.equal(client.getRedemption().suspendedFromStatus, "REDEEMED");
  assert.equal(snapshot.rewardSuspended, true);
  assert.equal(snapshot.previousRewardStatus, "REDEEMED");
  assert.equal(snapshot.partnerBenefitProvided, true);
  assert.equal(snapshot.benefitProvidedAt, "2026-12-01T10:00:00.000Z");
  assert.equal(client.events[0].eventType, "CARD_REWARD_SUSPENDED_AFTER_RETURN_REQUEST");

  const restored = await restoreMarketingCardRewardAfterReturnRejection({
    client,
    rewardSnapshot: snapshot,
    returnId: "return-1",
  });
  assert.equal(restored, true);
  assert.equal(client.getRedemption().status, "REDEEMED");
  assert.equal(client.getRedemption().suspendedForReturnId, null);
  assert.equal(client.events[1].eventType, "CARD_REWARD_RESTORED_AFTER_RETURN_REJECTION");
});

test("return rejection removes a suspension-only record so an unclaimed reward becomes available again", async () => {
  const client = makeClient();
  const snapshot = await suspendMarketingCardRewardForReturn({
    client,
    orderId: "order-1",
    customerId: "customer-1",
    returnId: "return-2",
  });

  assert.equal(client.getRedemption().status, "SUSPENDED");
  assert.equal(client.getRedemption().redeemedAt, null);
  assert.equal(snapshot.createdSuspensionRecord, true);
  assert.equal(snapshot.partnerBenefitProvided, false);

  const restored = await restoreMarketingCardRewardAfterReturnRejection({
    client,
    rewardSnapshot: snapshot,
    returnId: "return-2",
  });
  assert.equal(restored, true);
  assert.equal(client.getRedemption(), null);
});

test("return suspension records and preserves a claimed reward's original expiry", async () => {
  const rewardExpiresAt = new Date("2026-12-30T10:00:00.000Z");
  const client = makeClient({
    id: "redemption-1",
    status: "CLAIMED",
    claimedAt: new Date("2026-12-16T10:00:00.000Z"),
    rewardExpiresAt,
    redeemedAt: null,
    suspendedFromStatus: null,
    suspendedAt: null,
    suspensionReason: null,
    suspendedForReturnId: null,
  });
  client.marketingCard.findUnique = async () => ({
    ...card,
    campaign: { name: "Own Store campaign", isOwnStore: true },
  });

  const snapshot = await suspendMarketingCardRewardForReturn({
    client,
    orderId: "order-1",
    customerId: "customer-1",
    returnId: "return-expiry",
  });

  assert.equal(client.getRedemption().rewardExpiresAt, rewardExpiresAt);
  assert.equal(snapshot.rewardExpiresAt, rewardExpiresAt.toISOString());
});

test("exchange snapshots expose a suspended redeemed reward without changing its historical state", async () => {
  const client = makeClient({
    id: "redemption-1",
    status: "SUSPENDED",
    redeemedAt: new Date("2026-12-01T10:00:00.000Z"),
    suspendedFromStatus: "REDEEMED",
    suspendedAt: new Date("2026-12-02T10:00:00.000Z"),
    suspensionReason: "CUSTOMER_RETURN_REQUESTED",
    suspendedForReturnId: "return-3",
  });

  const snapshot = await getMarketingCardRewardSnapshot({ client, cardId: card.id });
  assert.equal(snapshot.rewardStatus, "SUSPENDED");
  assert.equal(snapshot.partnerBenefitProvided, true);
  assert.equal(client.getRedemption().status, "SUSPENDED");
});

test("exchange completion releases only the exchange lock and retains physical card status", async () => {
  const client = makeClient();
  client.marketingCard.findUnique = async () => ({
    id: card.id,
    physicalStatus: "ATTACHED",
    exchangeLockRequestId: "exchange-1",
  });
  client.marketingCard.updateMany = async ({ where, data }) => {
    assert.equal(where.exchangeLockRequestId, "exchange-1");
    client.exchangeLockRequestId = data.exchangeLockRequestId;
    return { count: 1 };
  };

  const released = await releaseMarketingCardExchangeLock({
    client,
    cardId: card.id,
    exchangeRequestId: "exchange-1",
    reason: "EXCHANGE_COMPLETED",
  });

  assert.equal(released, true);
  assert.equal(client.exchangeLockRequestId, null);
  assert.equal(client.events[0].eventType, "CARD_EXCHANGE_LOCK_RELEASED");
  assert.equal(client.events[0].fromStatus, "ATTACHED");
  assert.equal(client.events[0].toStatus, "ATTACHED");
  assert.equal(client.events[0].metadata.rewardRetained, true);
});
