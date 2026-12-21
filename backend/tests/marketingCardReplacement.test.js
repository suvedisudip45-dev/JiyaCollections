import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "../config/db.js";
import {
  attachRandomCardToOrder,
  campaignMeetsMinimumOrderValue,
  ensureOrderCardAttached,
  isMarketingCardAttachable,
} from "../services/marketingCardService.js";
import { withOrderPricingSnapshot } from "../services/checkoutPricingService.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

const createHarness = (t, replacementCards = [], {
  currentLink,
  productRules = [],
  assignmentStatus = "ASSIGNED",
  fulfillmentStatus = "ASSIGNED",
  deliveryOrder = null,
} = {}) => {
  const now = Date.now();
  const releasedCards = [];
  const events = [];
  const cardStatuses = new Map(replacementCards.map((card) => [card.id, "AVAILABLE"]));
  cardStatuses.set("expired-card", "ATTACHED");
  const order = {
    id: "order-1",
    amount: 1000,
    items: [{ productId: "product-1", name: "T-shirt" }],
    address: { province: "Bagmati Province", district: "Kathmandu" },
    marketingCardRequired: true,
    manufacturerId: null,
    distributorId: null,
    fulfillmentStatus,
  };
  const assignment = { manufacturerId: null, distributorId: "distributor-1", status: assignmentStatus };
  const oldLink = {
    id: "old-link",
    cardId: "expired-card",
    orderId: order.id,
    card: {
      id: "expired-card",
      physicalStatus: "ATTACHED",
      assignedDistributorId: "distributor-1",
      campaignId: "expired-campaign",
      campaign: {
        status: "ACTIVE",
        endsAt: new Date(now - 60_000),
        cardExpiresAt: new Date(now + 86_400_000),
      },
    },
  };
  let orderLink = currentLink === undefined ? oldLink : currentLink;

  const tx = {
    marketingCard: {
      findMany: async ({ where }) => where.physicalStatus?.in
        ? []
        : replacementCards.filter((card) => cardStatuses.get(card.id) === "AVAILABLE"),
      updateMany: async ({ where, data }) => {
        releasedCards.push({ id: where.id, data });
        if (cardStatuses.has(where.id)) cardStatuses.set(where.id, data.physicalStatus);
        return { count: 1 };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
    marketingCardOrder: {
      delete: async () => {
        orderLink = null;
        return {};
      },
      create: async ({ data }) => {
        cardStatuses.set(data.cardId, "ATTACHED");
        orderLink = {
          id: "replacement-link",
          ...data,
          card: replacementCards.find((card) => card.id === data.cardId),
        };
        return orderLink;
      },
      findUnique: async ({ where }) => where.id === orderLink?.id ? orderLink : null,
    },
    order: {
      findUnique: async () => ({ ...order, deliveryOrder, marketingCardOrder: orderLink }),
      updateMany: async ({ data }) => {
        Object.assign(order, data);
        return { count: 1 };
      },
    },
    orderAssignment: {
      findUnique: async () => assignment,
    },
    marketingCampaignProductRule: {
      findMany: async () => productRules,
    },
    marketingCampaign: {
      findMany: async () => {
        const byCampaign = new Map();
        const eligibleCards = replacementCards.filter((card) => (
          cardStatuses.get(card.id) === "AVAILABLE" &&
          !events.some((event) => (
            event.cardId === card.id &&
            event.referenceId === order.id &&
            event.eventType === "CARD_RELEASED_FOR_ORDER_REFRESH"
          ))
        ));
        for (const card of eligibleCards) {
          const campaign = card.campaign;
          if (!byCampaign.has(campaign.id)) byCampaign.set(campaign.id, { ...campaign, cards: [] });
          byCampaign.get(campaign.id).cards.push(card);
        }
        return [...byCampaign.values()].map((campaign) => ({
          ...campaign,
          cards: campaign.cards
            .slice()
            .sort((left, right) => left.serialNumber - right.serialNumber)[0]
            ? [campaign.cards.slice().sort((left, right) => left.serialNumber - right.serialNumber)[0]]
            : [],
        }));
      },
    },
    platformFeatureConfig: {
      findUnique: async () => ({ marketingCardsEnabled: true }),
    },
  };

  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));
  return { events, releasedCards, getOrderLink: () => orderLink, getOrder: () => order, tx };
};

test("campaign cards cannot be attached when inactive or outside their campaign/card dates", () => {
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 60_000);

  assert.equal(isMarketingCardAttachable({ campaign: { status: "ACTIVE", endsAt: future, cardExpiresAt: future } }), true);
  assert.equal(isMarketingCardAttachable({ campaign: { status: "PAUSED", endsAt: future, cardExpiresAt: future } }), false);
  assert.equal(isMarketingCardAttachable({ campaign: { status: "ACTIVE", endsAt: past, cardExpiresAt: future } }), false);
  assert.equal(isMarketingCardAttachable({ campaign: { status: "ACTIVE", endsAt: future, cardExpiresAt: past } }), false);
});

test("marketing card minimum spend compares the accepted order snapshot", () => {
  const order = {
    amount: 5000,
    locationPricingSnapshot: withOrderPricingSnapshot(null, {
      version: 2,
      currency: "NPR",
      totals: { finalPayableTotal: "1000", deliveryFee: "0" },
      lines: [],
    }),
  };
  assert.equal(campaignMeetsMinimumOrderValue({ minOrderValue: 1001 }, order), false);
  assert.equal(campaignMeetsMinimumOrderValue({ minOrderValue: 999 }, order), true);
});

test("attaching to an order releases an ended-campaign card and attaches an active replacement", async (t) => {
  const replacement = {
    id: "active-card",
    campaignId: "active-campaign",
    serialNumber: 1,
    campaign: {
      id: "active-campaign",
      status: "ACTIVE",
      endsAt: new Date(Date.now() + 86_400_000),
      cardExpiresAt: new Date(Date.now() + 172_800_000),
      targetScopeType: "NATIONWIDE",
      minOrderValue: 0,
      targetCategories: [],
    },
  };
  const harness = createHarness(t, [replacement]);

  const link = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
  });

  assert.equal(link.cardId, replacement.id);
  assert.equal(harness.getOrderLink().cardId, replacement.id);
  const invalidCardUpdate = harness.releasedCards.find(({ id }) => id === "expired-card");
  assert.equal(invalidCardUpdate.data.physicalStatus, "CANCELLED");
  assert.equal(harness.events[0].metadata.reason, "CAMPAIGN_ENDED_BEFORE_ORDER_PLACEMENT");
});

test("product campaign priority wins when the distributor has eligible serial stock", async (t) => {
  const preferred = {
    id: "preferred-card",
    campaignId: "preferred-campaign",
    serialNumber: 7,
    campaign: {
      id: "preferred-campaign",
      status: "ACTIVE",
      endsAt: new Date(Date.now() + 86_400_000),
      cardExpiresAt: new Date(Date.now() + 172_800_000),
      targetScopeType: "DISTRICT",
      targetDistrict: "Pokhara",
      minOrderValue: 5000,
      targetCategories: [],
    },
  };
  const fallback = {
    ...preferred,
    id: "fallback-card",
    campaignId: "fallback-campaign",
    campaign: {
      ...preferred.campaign,
      id: "fallback-campaign",
      targetScopeType: "NATIONWIDE",
      targetDistrict: null,
      minOrderValue: 0,
    },
  };
  const harness = createHarness(t, [fallback, preferred], {
    currentLink: null,
    productRules: [{ campaignId: "preferred-campaign" }],
  });

  const link = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
  });

  assert.equal(link.cardId, preferred.id);
});

test("card attachment falls back when no product-preferred campaign stock is available", async (t) => {
  const fallback = {
    id: "fallback-card",
    campaignId: "fallback-campaign",
    serialNumber: 1,
    campaign: {
      id: "fallback-campaign",
      status: "ACTIVE",
      endsAt: new Date(Date.now() + 86_400_000),
      cardExpiresAt: new Date(Date.now() + 172_800_000),
      targetScopeType: "NATIONWIDE",
      minOrderValue: 0,
      targetCategories: [],
    },
  };
  const harness = createHarness(t, [fallback], {
    currentLink: null,
    productRules: [{ campaignId: "preferred-campaign" }],
  });

  const link = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
  });

  assert.equal(link.cardId, fallback.id);
  assert.equal(harness.getOrderLink().cardId, fallback.id);
});

test("refresh attaches the next serial card and returns the previous card to available stock", async (t) => {
  const campaign = {
    id: "campaign-1",
    status: "ACTIVE",
    endsAt: new Date(Date.now() + 86_400_000),
    cardExpiresAt: new Date(Date.now() + 172_800_000),
    targetScopeType: "NATIONWIDE",
    minOrderValue: 0,
    targetCategories: [],
  };
  const currentLink = {
    id: "current-link",
    cardId: "card-001",
    orderId: "order-1",
    card: {
      id: "card-001",
      physicalStatus: "ATTACHED",
      cardCode: "AAMA-NATW-OWN-0001B00001",
      campaignId: campaign.id,
      serialNumber: 1,
      campaign: { ...campaign },
    },
  };
  const nextCard = {
    id: "card-002",
    cardCode: "AAMA-NATW-OWN-0001B00002",
    campaignId: campaign.id,
    serialNumber: 2,
    campaign: { ...campaign },
  };
  const laterCard = {
    ...nextCard,
    id: "card-003",
    cardCode: "AAMA-NATW-OWN-0001B00003",
    serialNumber: 3,
  };
  const harness = createHarness(t, [laterCard, nextCard], {
    currentLink,
    productRules: [{ campaignId: campaign.id }],
  });

  const link = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
    refreshExisting: true,
  });

  assert.equal(link.cardId, nextCard.id);
  assert.equal(harness.getOrderLink().cardId, nextCard.id);
  const previousCardUpdate = harness.releasedCards.find(({ id }) => id === currentLink.cardId);
  assert.equal(previousCardUpdate.data.physicalStatus, "AVAILABLE");
  assert.equal(harness.events.some(({ eventType }) => eventType === "CARD_RELEASED_FOR_ORDER_REFRESH"), true);
});

test("repeated refreshes do not recycle a lower-serial card already released from this order", async (t) => {
  const campaign = {
    id: "campaign-1",
    status: "ACTIVE",
    endsAt: new Date(Date.now() + 86_400_000),
    cardExpiresAt: new Date(Date.now() + 172_800_000),
    targetScopeType: "NATIONWIDE",
    minOrderValue: 0,
    targetCategories: [],
  };
  const currentLink = {
    id: "current-link",
    cardId: "card-000",
    orderId: "order-1",
    card: { id: "card-000", physicalStatus: "ATTACHED", campaignId: campaign.id, serialNumber: 0, campaign },
  };
  const cards = [1, 2, 3].map((serialNumber) => ({
    id: `card-00${serialNumber}`,
    campaignId: campaign.id,
    serialNumber,
    campaign,
  }));
  const harness = createHarness(t, cards, {
    currentLink,
    productRules: [{ campaignId: campaign.id }],
  });

  const firstReplacement = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
    refreshExisting: true,
  });
  const secondReplacement = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
    refreshExisting: true,
  });

  assert.equal(firstReplacement.cardId, "card-001");
  assert.equal(secondReplacement.cardId, "card-002");
  assert.equal(harness.getOrderLink().cardId, "card-002");
});

test("refresh switches to another product-matched campaign when one is available", async (t) => {
  const campaign = {
    status: "ACTIVE",
    endsAt: new Date(Date.now() + 86_400_000),
    cardExpiresAt: new Date(Date.now() + 172_800_000),
    targetScopeType: "NATIONWIDE",
    minOrderValue: 0,
    targetCategories: [],
  };
  const currentLink = {
    id: "current-link",
    cardId: "card-current",
    orderId: "order-1",
    card: { id: "card-current", physicalStatus: "ATTACHED", campaignId: "campaign-a", campaign: { ...campaign, id: "campaign-a" } },
  };
  const cardA = {
    id: "card-a-next",
    campaignId: "campaign-a",
    serialNumber: 2,
    campaign: { ...campaign, id: "campaign-a" },
  };
  const cardB = {
    id: "card-b-first",
    campaignId: "campaign-b",
    serialNumber: 1,
    campaign: { ...campaign, id: "campaign-b" },
  };
  const harness = createHarness(t, [cardA, cardB], {
    currentLink,
    productRules: [{ campaignId: "campaign-a" }, { campaignId: "campaign-b" }],
  });

  const link = await attachRandomCardToOrder({
    orderId: "order-1",
    distributorId: "distributor-1",
    refreshExisting: true,
  });

  assert.equal(link.cardId, cardB.id);
  assert.equal(harness.getOrderLink().cardId, cardB.id);
});

test("marketing card refresh is rejected after delivery handoff starts", async (t) => {
  const campaign = {
    id: "campaign-1",
    status: "ACTIVE",
    endsAt: new Date(Date.now() + 86_400_000),
    cardExpiresAt: new Date(Date.now() + 172_800_000),
  };
  const currentLink = {
    id: "current-link",
    cardId: "card-current",
    orderId: "order-1",
    card: { id: "card-current", physicalStatus: "ATTACHED", campaignId: campaign.id, campaign },
  };
  createHarness(t, [], {
    currentLink,
    assignmentStatus: "READY_FOR_PICKUP",
  });

  await assert.rejects(
    attachRandomCardToOrder({
      orderId: "order-1",
      distributorId: "distributor-1",
      refreshExisting: true,
    }),
    (error) => error.code === "MARKETING_CARD_REFRESH_LOCKED",
  );
});

test("distributor can proceed without a card when no active card is available", async (t) => {
  const harness = createHarness(t, [], { currentLink: null });

  const result = await ensureOrderCardAttached({
    tx: harness.tx,
    orderId: "order-1",
    distributorId: "distributor-1",
  });

  assert.equal(result, null);
  assert.equal(harness.getOrder().marketingCardRequired, false);
});

test("fulfillment clears an expired attached card and proceeds when the distributor has no replacement", async (t) => {
  const harness = createHarness(t, []);

  const result = await ensureOrderCardAttached({
    tx: harness.tx,
    orderId: "order-1",
    distributorId: "distributor-1",
  });

  assert.equal(result, null);
  assert.equal(harness.getOrder().marketingCardRequired, false);
  assert.equal(harness.getOrderLink(), null);
  assert.ok(harness.releasedCards.some(({ id, data }) =>
    id === "expired-card" && data.physicalStatus === "CANCELLED"
  ));
});

test("fulfillment still requires attaching an available distributor card", async (t) => {
  const activeCard = {
    id: "active-card",
    campaignId: "active-campaign",
    serialNumber: 1,
    campaign: {
      id: "active-campaign",
      status: "ACTIVE",
      endsAt: new Date(Date.now() + 86_400_000),
      cardExpiresAt: new Date(Date.now() + 172_800_000),
    },
  };
  const harness = createHarness(t, [activeCard], { currentLink: null });

  await assert.rejects(
    ensureOrderCardAttached({
      tx: harness.tx,
      orderId: "order-1",
      distributorId: "distributor-1",
    }),
    (error) => error.code === "MARKETING_CARD_REQUIRED"
  );
});

test("fulfillment requires replacing an expired attached card when replacement stock exists", async (t) => {
  const activeCard = {
    id: "active-card",
    campaignId: "active-campaign",
    serialNumber: 1,
    campaign: {
      id: "active-campaign",
      status: "ACTIVE",
      endsAt: new Date(Date.now() + 86_400_000),
      cardExpiresAt: new Date(Date.now() + 172_800_000),
    },
  };
  const harness = createHarness(t, [activeCard]);

  await assert.rejects(
    ensureOrderCardAttached({
      tx: harness.tx,
      orderId: "order-1",
      distributorId: "distributor-1",
    }),
    (error) => error.code === "MARKETING_CARD_REATTACH_REQUIRED"
  );
});
