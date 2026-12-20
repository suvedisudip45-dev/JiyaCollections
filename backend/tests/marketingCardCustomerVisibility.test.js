import test from "node:test";
import assert from "node:assert/strict";
import {
  listClaimedCustomerRewards,
  listCustomerCards,
} from "../services/marketingCardCustomerService.js";

const makeLink = ({
  id,
  status = "ACTIVE",
  physicalStatus = "AVAILABLE",
  cardExpiresAt = null,
  rewardExpiresAt = null,
}) => ({
  id: `link-${id}`,
  status,
  linkedAt: new Date(),
  card: {
    id,
    cardCode: id,
    physicalStatus,
    hasBenefit: Boolean(rewardExpiresAt),
    isPublic: true,
    benefit: rewardExpiresAt
      ? {
          id: "benefit",
          name: "Test reward",
          status: "ACTIVE",
          benefitType: "DISCOUNT",
          value: 10,
          rewardValidityDays: 14,
          redemptions: [{
            status: "CLAIMED",
            claimedAt: new Date(),
            rewardExpiresAt,
          }],
        }
      : null,
    campaign: {
      id: "campaign",
      name: "Test campaign",
      status: "ACTIVE",
      isOwnStore: true,
      minOrderValue: 1200,
      cardExpiresAt,
      endsAt: null,
    },
    events: [],
  },
});

test("customer card list retains an expired card with an independently valid claimed reward", async () => {
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 60_000);
  const links = [
    makeLink({ id: "valid", cardExpiresAt: future }),
    makeLink({ id: "expired-claimed", cardExpiresAt: past, rewardExpiresAt: future }),
    makeLink({ id: "admin-cancelled", physicalStatus: "CANCELLED" }),
    makeLink({ id: "customer-cancelled", status: "CANCELLED" }),
  ];
  const client = {
    marketingCardCustomer: {
      findMany: async () => links,
    },
  };

  const cards = await listCustomerCards("customer-id", client);

  assert.deepEqual(cards.map((card) => card.id), ["valid", "expired-claimed"]);
  assert.equal(cards[1].benefits[0].rewardExpiresAt.toISOString(), future.toISOString());
  assert.equal(cards[1].isCardExpired, true);
  assert.equal(cards[0].campaign.minOrderValue, 1200);
});

test("claimed reward expiry is independent of legacy benefit and card expiration", async () => {
  const rewardExpiry = new Date(Date.now() + 2 * 60_000);
  const past = new Date(Date.now() - 60_000);
  const client = {
    marketingBenefitRedemption: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.OR[0], { rewardExpiresAt: null });
        assert.ok(where.OR[1].rewardExpiresAt.gte instanceof Date);
        return [{
          id: "redemption",
          claimedAt: new Date(),
          rewardExpiresAt: rewardExpiry,
          benefit: {
            id: "benefit",
            name: "Test reward",
            status: "INACTIVE",
            benefitType: "DISCOUNT",
            value: 10,
            legacyExpiresAt: past,
            rewardValidityDays: 2,
          },
          card: {
            id: "card",
            cardCode: "CARD-1",
            isPublic: true,
            campaign: {
              id: "campaign",
              name: "Test campaign",
              isOwnStore: true,
              minOrderValue: 1500,
              targetScopeType: "DISTRICT",
              targetDistrict: "Kathmandu",
              targetProvince: "Bagmati Province",
              cardExpiresAt: past,
              endsAt: past,
            },
          },
        }];
      },
    },
  };

  const [reward] = await listClaimedCustomerRewards("customer-id", client);

  assert.equal(reward.rewardExpiresAt.toISOString(), rewardExpiry.toISOString());
  assert.equal(reward.benefit.rewardValidityDays, 2);
  assert.deepEqual(reward.campaign, {
    minOrderValue: 1500,
    targetScopeType: "DISTRICT",
    targetProvince: "Bagmati Province",
    targetDistrict: "Kathmandu",
  });
});
