import assert from "node:assert/strict";
import test from "node:test";
import {
  listMarketingCampaignProductRules,
  searchMarketingCampaignProducts,
  setMarketingCampaignProductRule,
} from "../services/marketingCardService.js";

test("admin product search is bounded and ignores deleted products", async () => {
  let query;
  const client = {
    product: {
      findMany: async (args) => {
        query = args;
        return [{ id: "product-1", name: "Shirt" }];
      },
    },
  };

  assert.deepEqual(await searchMarketingCampaignProducts({ client, search: "sh" }), [
    { id: "product-1", name: "Shirt" },
  ]);
  assert.deepEqual(query.where.deletedAt, null);
  assert.equal(query.take, 20);
  assert.deepEqual(await searchMarketingCampaignProducts({ client, search: "s" }), []);
});

test("product campaign rules can be listed and updated to an active campaign", async () => {
  let upsertArgs;
  let listArgs;
  const client = {
    product: {
      findFirst: async ({ where }) => where.id === "product-1" ? { id: where.id } : null,
    },
    marketingCampaign: {
      findUnique: async ({ where }) => where.id === "campaign-1" ? { id: where.id, status: "ACTIVE" } : null,
    },
    marketingCampaignProductRule: {
      findMany: async (args) => {
        listArgs = args;
        return [{ productId: "product-1", campaignId: "campaign-1" }];
      },
      upsert: async (args) => {
        upsertArgs = args;
        return { productId: "product-1", campaignId: "campaign-1" };
      },
      deleteMany: async () => ({ count: 1 }),
    },
  };

  const rules = await listMarketingCampaignProductRules({ client });
  assert.equal(rules[0].campaignId, "campaign-1");
  assert.equal(listArgs.orderBy.updatedAt, "desc");

  const saved = await setMarketingCampaignProductRule({
    client,
    productId: "product-1",
    campaignId: "campaign-1",
  });
  assert.deepEqual(saved, { productId: "product-1", campaignId: "campaign-1" });
  assert.deepEqual(upsertArgs.where, { productId: "product-1" });
  assert.deepEqual(upsertArgs.create, { productId: "product-1", campaignId: "campaign-1" });
  assert.deepEqual(upsertArgs.update, { campaignId: "campaign-1" });

  assert.equal(await setMarketingCampaignProductRule({
    client,
    productId: "product-1",
    campaignId: null,
  }), null);
});

test("product campaign rule rejects unavailable products and inactive campaigns", async () => {
  const client = {
    product: {
      findFirst: async ({ where }) => where.id === "product-1" ? { id: where.id } : null,
    },
    marketingCampaign: {
      findUnique: async () => ({ id: "campaign-1", status: "PAUSED" }),
    },
    marketingCampaignProductRule: {
      upsert: async () => assert.fail("Inactive campaigns must not be assigned."),
    },
  };

  await assert.rejects(
    setMarketingCampaignProductRule({ client, productId: "missing-product", campaignId: "campaign-1" }),
    /Product not found/,
  );
  await assert.rejects(
    setMarketingCampaignProductRule({ client, productId: "product-1", campaignId: "campaign-1" }),
    /Select an active marketing campaign/,
  );
});
