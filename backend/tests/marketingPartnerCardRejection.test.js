import assert from "node:assert/strict";
import test from "node:test";
import {
  claimCustomerReward,
} from "../services/marketingCardCustomerService.js";
import {
  rejectPartnerCard,
  redeemPartnerBenefit,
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
        events: events.map(({ id }) => ({ id })),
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
