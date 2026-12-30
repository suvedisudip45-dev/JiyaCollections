import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "../config/db.js";
import {
  getAdminMarketingPartnerDetail,
  getPartnerCards,
} from "../services/marketingPartnerService.js";
import { encryptPii } from "../utils/piiEncryption.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

const installPiiTestEnv = (t) => {
  const env = {
    PII_ENCRYPTION_ENABLED: "true",
    PII_ENCRYPTION_ACTIVE_KEY_ID: "test-v1",
    PII_ENCRYPTION_KEYS: JSON.stringify({
      "test-v1": Buffer.alloc(32, 1).toString("base64"),
    }),
    PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return env;
};

test("admin marketing partner detail decrypts and sorts raw SQL distributor names", async (t) => {
  const env = installPiiTestEnv(t);
  stubMethod(t, prisma.marketingPartner, "findUnique", async () => ({ id: "partner-1" }));
  stubMethod(t, prisma.marketingCampaign, "findMany", async () => []);
  const rawResults = [
    [],
    [],
    [],
    [
      {
        id: "distributor-z",
        name: encryptPii("Zebra Hub", { context: "Distributor.name", env }),
        province: "Bagmati",
        district: "Kathmandu",
        totalCards: 2,
      },
      {
        id: "distributor-a",
        name: encryptPii("Alpha Hub", { context: "Distributor.name", env }),
        province: "Bagmati",
        district: "Lalitpur",
        totalCards: 2,
      },
    ],
    [],
    [],
  ];
  let queryIndex = 0;
  stubMethod(t, prisma, "$queryRaw", async () => rawResults[queryIndex++]);

  const result = await getAdminMarketingPartnerDetail("partner-1");

  assert.deepEqual(result.distributors.map((distributor) => distributor.name), ["Alpha Hub", "Zebra Hub"]);
});

test("marketing partner card list filters and categorizes expired campaign cards without changing physical status", async (t) => {
  const expiredByCampaign = {
    id: "campaign-expired-card",
    physicalStatus: "AVAILABLE",
    campaign: { status: "ACTIVE", endsAt: new Date(Date.now() - 60_000), cardExpiresAt: null },
  };
  const expiredByCard = {
    id: "card-expired-card",
    physicalStatus: "ATTACHED",
    campaign: { status: "ACTIVE", endsAt: null, cardExpiresAt: new Date(Date.now() - 60_000) },
  };
  const expiredStatus = {
    id: "campaign-status-card",
    physicalStatus: "CANCELLED",
    campaign: { status: "EXPIRED", endsAt: null, cardExpiresAt: null },
  };
  let queriedWhere;

  stubMethod(t, prisma, "$transaction", async (callback) => callback(prisma));
  stubMethod(t, prisma.marketingCard, "findMany", async ({ where }) => {
    if (where.physicalStatus?.in) return [];
    queriedWhere = where;
    return [expiredByCampaign, expiredByCard, expiredStatus];
  });
  stubMethod(t, prisma.marketingCard, "count", async ({ where }) => {
    assert.deepEqual(where, queriedWhere);
    return 3;
  });

  const [cards, total] = await getPartnerCards({
    partnerId: "partner-1",
    status: "EXPIRED",
    page: 1,
    limit: 25,
  });

  assert.equal(total, 3);
  assert.deepEqual(cards.map((card) => card.dashboardCategory), ["EXPIRED", "EXPIRED", "EXPIRED"]);
  assert.deepEqual(cards.map((card) => card.physicalStatus), ["AVAILABLE", "ATTACHED", "CANCELLED"]);
  assert.equal(queriedWhere.partnerId, "partner-1");
  assert.deepEqual(queriedWhere.campaign.OR.map((condition) => Object.keys(condition)[0]), [
    "status",
    "endsAt",
    "cardExpiresAt",
  ]);
  assert.equal(queriedWhere.physicalStatus, undefined);
});
