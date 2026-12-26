import assert from "node:assert/strict";
import test from "node:test";
import { updateOwnStoreCampaignBenefits } from "../services/marketingCardService.js";
import { listClaimedCustomerRewards } from "../services/marketingCardCustomerService.js";

const campaignBenefits = [{
  name: "S-tier discount",
  benefitType: "DISCOUNT",
  value: 15,
  productTier: "S",
  percentage: 10,
  rewardValidityDays: 14,
}];

test("Own Store campaign rewards can be updated before cards are generated", async () => {
  const writes = [];
  let lookupCount = 0;
  const campaign = {
    id: "campaign-1",
    isOwnStore: true,
    generatedQuantity: 0,
    _count: { cards: 0, batches: 0 },
    benefits: [],
  };
  const tx = {
    marketingCampaign: {
      findUnique: async () => {
        lookupCount += 1;
        return lookupCount === 1
          ? campaign
          : { id: "campaign-1", benefits: writes.find(([type]) => type === "create")[1].data };
      },
      update: async (args) => writes.push(["campaign", args]),
    },
    marketingBenefit: {
      deleteMany: async (args) => writes.push(["delete", args]),
      createMany: async (args) => writes.push(["create", args]),
    },
  };
  const client = {
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      await callback(tx);
      return { id: "campaign-1", benefits: writes.find(([type]) => type === "create")[1].data };
    },
  };

  const updated = await updateOwnStoreCampaignBenefits({
    client,
    campaignId: "campaign-1",
    benefits: campaignBenefits,
  });

  assert.equal(updated.benefits[0].productTier, "S");
  assert.equal(updated.benefits[0].rewardValidityDays, 14);
  assert.deepEqual(writes.find(([type]) => type === "delete")[1], { where: { campaignId: "campaign-1" } });
  assert.equal(writes.find(([type]) => type === "create")[1].data[0].productTier, "S");
  assert.equal(writes.find(([type]) => type === "create")[1].data[0].rewardValidityDays, 14);
});

test("Own Store campaign rewards are locked after cards or batches are generated", async () => {
  let modified = false;
  const tx = {
    marketingCampaign: {
      findUnique: async () => ({
        id: "campaign-1",
        isOwnStore: true,
        generatedQuantity: 1,
        _count: { cards: 1, batches: 1 },
        benefits: [{ assignedQuantity: 1 }],
      }),
    },
    marketingBenefit: {
      deleteMany: async () => { modified = true; },
      createMany: async () => { modified = true; },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  await assert.rejects(
    updateOwnStoreCampaignBenefits({
      client,
      campaignId: "campaign-1",
      benefits: campaignBenefits,
    }),
    (error) => error.code === "CAMPAIGN_REWARDS_LOCKED" && error.statusCode === 409,
  );
  assert.equal(modified, false);
});

test("campaign reward updates reject unknown product tiers", async () => {
  const client = {
    $transaction: async () => assert.fail("Invalid tiers must be rejected before campaign lookup."),
  };

  await assert.rejects(
    updateOwnStoreCampaignBenefits({
      client,
      campaignId: "campaign-1",
      benefits: [{ ...campaignBenefits[0], productTier: "C" }],
    }),
    /Reward product tier must be All, S, A, or B/,
  );
});

test("campaign reward validity must be positive whole days when set", async () => {
  const client = {
    $transaction: async () => assert.fail("Invalid reward validity must be rejected before campaign lookup."),
  };

  for (const rewardValidityDays of [0, -1, 1.5, 2_147_483_648]) {
    await assert.rejects(
      updateOwnStoreCampaignBenefits({
        client,
        campaignId: "campaign-1",
        benefits: [{ ...campaignBenefits[0], rewardValidityDays }],
      }),
      /Reward validity must be a positive whole number of days/,
    );
  }
});

test("claimed Own Store rewards expose their product tier to checkout", async () => {
  const client = {
    marketingBenefitRedemption: {
      findMany: async () => [{
        id: "redemption-1",
        benefit: {
          id: "benefit-1",
          name: "S-tier discount",
          status: "ACTIVE",
          benefitType: "DISCOUNT",
          value: 15,
          productTier: "S",
        },
        card: {
          id: "card-1",
          cardCode: "OWN-1",
          isPublic: true,
          campaign: {
            id: "campaign-1",
            name: "Own Store",
            isOwnStore: true,
          },
        },
        claimedAt: new Date(),
      }],
    },
  };

  const [reward] = await listClaimedCustomerRewards("customer-1", client);

  assert.equal(reward.benefit.productTier, "S");
});
