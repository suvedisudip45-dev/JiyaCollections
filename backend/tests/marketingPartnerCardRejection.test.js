import assert from "node:assert/strict";
import test from "node:test";
import {
  claimCustomerReward,
} from "../services/marketingCardCustomerService.js";
import {
  rejectPartnerCard,
  redeemPartnerBenefit,
  resolvePartnerCardRejection,
} from "../services/marketingPartnerService.js";
import {
  assertMarketingCardNotRejected,
  isMarketingCardRejected,
} from "../services/marketingCardService.js";

test("partner can reject an unlinked card without creating a customer redemption", async () => {
  const events = [];
  let redemptionCreated = false;
  const tx = {
    marketingCard: {
      findFirst: async () => ({
        id: "card-1",
        cardCode: "CARD-1",
        events: events.map(({ id, eventType, createdAt }) => ({ id, eventType, createdAt })),
      }),
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        const event = { id: `event-${events.length + 1}`, ...data };
        events.push(event);
        return event;
      },
    },
    marketingBenefitRedemption: {
      create: async () => {
        redemptionCreated = true;
        throw new Error("A rejection must not create a customer redemption.");
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  const firstResult = await rejectPartnerCard(
    { partnerId: "partner-1", cardCode: "CARD-1", reason: "Suspicious" },
    { client, expireCards: async () => {} },
  );
  const secondResult = await rejectPartnerCard(
    { partnerId: "partner-1", cardCode: "CARD-1", reason: "Suspicious" },
    { client, expireCards: async () => {} },
  );

  assert.equal(firstResult.status, "REJECTED");
  assert.equal(secondResult.status, "REJECTED");
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, "CARD_REJECTED_BY_PARTNER");
  assert.equal(redemptionCreated, false);
  assert.equal(isMarketingCardRejected({ events }), true);
  assert.equal(isMarketingCardRejected({ benefitRedemptions: [{ status: "REJECTED" }] }), true);
});

test("card-scoped partner rejection blocks customer claims and partner redemption", async () => {
  const rejectedCard = {
    id: "card-1",
    events: [{ eventType: "CARD_REJECTED_BY_PARTNER" }],
  };

  assert.throws(
    () => assertMarketingCardNotRejected(rejectedCard),
    (error) => error.code === "MARKETING_CARD_REJECTED" && error.statusCode === 409,
  );

  const customerClient = {
    $transaction: async (callback) => callback({
      marketingCard: { findUnique: async () => rejectedCard },
    }),
  };
  await assert.rejects(
    claimCustomerReward({ customerId: "customer-1", cardId: rejectedCard.id, client: customerClient }),
    (error) => error.code === "MARKETING_CARD_REJECTED" && error.statusCode === 409,
  );

  const partnerClient = {
    $transaction: async (callback) => callback({
      marketingCard: { findFirst: async () => rejectedCard },
    }),
  };
  await assert.rejects(
    redeemPartnerBenefit(
      { partnerId: "partner-1", cardCode: "CARD-1", benefitId: "benefit-1" },
      { client: partnerClient, expireCards: async () => {} },
    ),
    (error) => error.code === "MARKETING_CARD_REJECTED" && error.statusCode === 409,
  );
});

test("Admin can clear a partner rejection with an audited resolution event", async () => {
  const resolvedAt = new Date();
  let deletedLegacyRejections = false;
  let createdEvent;
  const tx = {
    marketingCard: {
      findUnique: async () => ({
        id: "card-1",
        cardCode: "CARD-1",
        events: [{
          id: "rejection-event",
          eventType: "CARD_REJECTED_BY_PARTNER",
          createdAt: new Date(resolvedAt.getTime() - 1_000),
        }],
        benefitRedemptions: [{ status: "REJECTED" }],
      }),
    },
    marketingBenefitRedemption: {
      deleteMany: async ({ where }) => {
        assert.deepEqual(where, { cardId: "card-1", status: "REJECTED" });
        deletedLegacyRejections = true;
        return { count: 1 };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        createdEvent = data;
        return { ...data, createdAt: resolvedAt };
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  const result = await resolvePartnerCardRejection(
    { cardId: "card-1", actorId: "admin-1", reason: "Verified with the customer and original card record." },
    { client },
  );

  assert.equal(result.status, "ACTIVE");
  assert.equal(result.cardCode, "CARD-1");
  assert.equal(deletedLegacyRejections, true);
  assert.equal(createdEvent.eventType, "CARD_REJECTION_REVERSED");
  assert.equal(createdEvent.actorId, "admin-1");
  assert.equal(createdEvent.referenceId, "rejection-event");
  assert.equal(isMarketingCardRejected({
    events: [
      { id: "reversal-event", eventType: "CARD_REJECTION_REVERSED", referenceId: "rejection-event", createdAt: resolvedAt },
      { id: "rejection-event", eventType: "CARD_REJECTED_BY_PARTNER", createdAt: resolvedAt },
    ],
    benefitRedemptions: [{ status: "REJECTED" }],
  }), false);
});

test("Admin can clear a legacy rejection and cannot resolve it a second time", async () => {
  const events = [];
  let legacyRejections = [{ status: "REJECTED" }];
  const tx = {
    marketingCard: {
      findUnique: async () => ({
        id: "legacy-card",
        cardCode: "LEGACY-1",
        events: events.slice(-1).reverse(),
        benefitRedemptions: legacyRejections,
      }),
    },
    marketingBenefitRedemption: {
      deleteMany: async ({ where }) => {
        assert.deepEqual(where, { cardId: "legacy-card", status: "REJECTED" });
        const count = legacyRejections.length;
        legacyRejections = [];
        return { count };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        const event = { id: "reversal-1", ...data, createdAt: new Date() };
        events.push(event);
        return event;
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  const result = await resolvePartnerCardRejection(
    { cardId: "legacy-card", actorId: "admin-1", reason: "Confirmed the card is valid." },
    { client },
  );
  assert.equal(result.status, "ACTIVE");
  assert.deepEqual(legacyRejections, []);
  assert.equal(events[0].eventType, "CARD_REJECTION_REVERSED");

  await assert.rejects(
    resolvePartnerCardRejection(
      { cardId: "legacy-card", actorId: "admin-1", reason: "Duplicate resolution." },
      { client },
    ),
    (error) => error.code === "MARKETING_CARD_REJECTION_NOT_ACTIVE",
  );
});

test("Admin rejection resolution requires a non-empty note and an active rejection", async () => {
  const client = {
    $transaction: async (callback) => callback({
      marketingCard: {
        findUnique: async () => ({
          id: "card-1",
          events: [{ id: "reversal", eventType: "CARD_REJECTION_REVERSED" }],
          benefitRedemptions: [],
        }),
      },
    }),
  };

  await assert.rejects(
    resolvePartnerCardRejection({ cardId: "card-1", actorId: "admin-1", reason: " " }, { client }),
    (error) => error.code === "INVALID_INPUT" && error.statusCode === 400,
  );
  await assert.rejects(
    resolvePartnerCardRejection({ cardId: "card-1", actorId: "admin-1", reason: "x".repeat(501) }, { client }),
    (error) => error.code === "INVALID_INPUT" && error.statusCode === 400,
  );
  await assert.rejects(
    resolvePartnerCardRejection({ cardId: "card-1", actorId: "admin-1", reason: "Not active." }, { client }),
    (error) => error.code === "MARKETING_CARD_REJECTION_NOT_ACTIVE" && error.statusCode === 409,
  );
});

test("partner can flag a card again after Admin clears an earlier rejection", async () => {
  const events = [{
    id: "rejection-0",
    eventType: "CARD_REJECTED_BY_PARTNER",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  }, {
    id: "reversal-1",
    eventType: "CARD_REJECTION_REVERSED",
    referenceId: "rejection-0",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  }];
  let nextId = 1;
  const tx = {
    marketingCard: {
      findFirst: async () => ({
        id: "card-1",
        cardCode: "CARD-1",
        events: [...events].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)),
      }),
    },
    marketingCardEvent: {
      create: async ({ data }) => {
        const event = {
          id: `event-${nextId++}`,
          ...data,
          createdAt: new Date(`2026-01-0${nextId}T00:00:00Z`),
        };
        events.push(event);
        return event;
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  await rejectPartnerCard(
    { partnerId: "partner-1", cardCode: "CARD-1", reason: "Presented again." },
    { client, expireCards: async () => {} },
  );
  await rejectPartnerCard(
    { partnerId: "partner-1", cardCode: "CARD-1", reason: "Presented again." },
    { client, expireCards: async () => {} },
  );

  assert.deepEqual(events.map((event) => event.eventType), [
    "CARD_REJECTED_BY_PARTNER",
    "CARD_REJECTION_REVERSED",
    "CARD_REJECTED_BY_PARTNER",
  ]);
  assert.equal(isMarketingCardRejected({ events }), true);
});
