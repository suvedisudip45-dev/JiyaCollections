import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../config/db.js";
import {
  campaignMatchesOrder,
  cardTokenHash,
  getMarketingCardQrTokensForPrint,
  isCardOrderAssignmentOwner,
  marketingCardQrTokenForCard,
  normalizeMaxScansPerCustomer,
  replaceLegacyMarketingCardQrTokens,
} from "../services/marketingCardService.js";
import {
  assertCardOrderEligibility,
  assertCardCanBeScanned,
  assertCardNotPreviouslyScanned,
  assertOwnStoreScanQuota,
  getOwnStoreScanLimits,
  isDistributorOrderRewardCard,
  scanQuotaFor,
  getScanWeekIndex,
  getScanLocationSnapshot,
  isCustomerCardRewardRevealed,
  isCustomerCardScanResumable,
  isCardOrderEligible,
} from "../services/marketingCardCustomerService.js";
import { createMarketingCardRateLimiter } from "../middleware/marketingCardRateLimit.js";

const responseDouble = () => {
  const response = {
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) { response.headers[name] = value; return response; },
    status(code) { response.statusCode = code; return response; },
    json(body) { response.body = body; return response; },
  };
  return response;
};

test("campaign geography matches nationwide, province, and district rules", () => {
  const order = { address: { province: "Bagmati Province", district: "Kathmandu" } };
  assert.equal(campaignMatchesOrder({ targetScopeType: "NATIONWIDE" }, order), true);
  assert.equal(campaignMatchesOrder({ targetScopeType: "PROVINCE", targetProvince: "Bagmati Province" }, order), true);
  assert.equal(campaignMatchesOrder({ targetScopeType: "PROVINCE", targetProvince: "Gandaki Province" }, order), false);
  assert.equal(campaignMatchesOrder({ targetScopeType: "DISTRICT", targetDistrict: "Kathmandu" }, order), true);
  assert.equal(campaignMatchesOrder({ targetScopeType: "DISTRICT", targetDistrict: "Parbat" }, order), false);
});

test("card token hashing is deterministic and one-way shaped", () => {
  const token = "a".repeat(64);
  const hash = cardTokenHash(token);
  assert.equal(hash, cardTokenHash(token));
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.notEqual(hash, token);
});

test("marketing card QR tokens are deterministic per card", () => {
  const first = marketingCardQrTokenForCard("card-1", "a".repeat(32));
  const second = marketingCardQrTokenForCard("card-1", "a".repeat(32));
  const otherCard = marketingCardQrTokenForCard("card-2", "a".repeat(32));

  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.notEqual(first, otherCard);
  assert.notEqual(first, marketingCardQrTokenForCard("card-1", "b".repeat(32)));
});

test("QR reprinting returns the original token without changing its hash", async () => {
  const originalTransaction = prisma.$transaction;
  const originalRefreshSecret = process.env.JWT_REFRESH_SECRET;
  const secret = "static-qr-test-secret-with-at-least-32-characters";
  process.env.JWT_REFRESH_SECRET = secret;
  const token = marketingCardQrTokenForCard("card-1", secret);
  const card = {
    id: "card-1",
    cardCode: "PKR-TEST-1",
    qrTokenHash: cardTokenHash(token),
  };
  const events = [];
  const tx = {
    marketingCard: {
      findMany: async () => [card],
    },
    marketingCardEvent: {
      create: async ({ data }) => { events.push(data); },
    },
  };

  prisma.$transaction = async (operation, options) => {
    assert.deepEqual(options, { isolationLevel: "Serializable" });
    return operation(tx);
  };
  try {
    const firstPrint = await getMarketingCardQrTokensForPrint({
      cardIds: [card.id],
      actorId: "admin-1",
    });
    const secondPrint = await getMarketingCardQrTokensForPrint({
      cardIds: [card.id],
      actorId: "admin-1",
    });

    assert.equal(firstPrint.cards[0].qrToken, token);
    assert.equal(secondPrint.cards[0].qrToken, token);
    assert.equal(card.qrTokenHash, cardTokenHash(token));
    assert.equal(events.length, 2);
    assert.equal(events[0].eventType, "CARD_QR_TOKEN_PRINTED");
    assert.equal(events[0].actorId, "admin-1");
    assert.equal(JSON.stringify(events).includes(token), false);
  } finally {
    prisma.$transaction = originalTransaction;
    if (originalRefreshSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = originalRefreshSecret;
  }
});

test("legacy random QR tokens are identified without changing the stored hash", async () => {
  const originalTransaction = prisma.$transaction;
  const originalRefreshSecret = process.env.JWT_REFRESH_SECRET;
  process.env.JWT_REFRESH_SECRET = "static-qr-test-secret-with-at-least-32-characters";
  const card = {
    id: "legacy-card",
    cardCode: "AAMA-LEGACY-1",
    qrTokenHash: cardTokenHash("unrecoverable-original-token"),
  };
  let eventCreated = false;
  prisma.$transaction = async (operation) => operation({
    marketingCard: { findMany: async () => [card] },
    marketingCardEvent: { create: async () => { eventCreated = true; } },
  });
  try {
    const result = await getMarketingCardQrTokensForPrint({ cardIds: [card.id], actorId: "admin-1" });
    assert.deepEqual(result.legacyCardIds, [card.id]);
    assert.equal(result.cards[0].qrToken, null);
    assert.equal(card.qrTokenHash, cardTokenHash("unrecoverable-original-token"));
    assert.equal(eventCreated, false);
  } finally {
    prisma.$transaction = originalTransaction;
    if (originalRefreshSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = originalRefreshSecret;
  }
});

test("an explicitly replaced legacy QR remains the same on subsequent reprints", async () => {
  const originalTransaction = prisma.$transaction;
  const originalRefreshSecret = process.env.JWT_REFRESH_SECRET;
  const secret = "static-qr-test-secret-with-at-least-32-characters";
  process.env.JWT_REFRESH_SECRET = secret;
  const card = {
    id: "legacy-card",
    cardCode: "AAMA-LEGACY-1",
    qrTokenHash: cardTokenHash("unrecoverable-original-token"),
    physicalStatus: "GENERATED",
    exchangeLockRequestId: null,
    customerLinks: [],
    orderLink: null,
  };
  const events = [];
  const tx = {
    marketingCard: {
      findMany: async () => [card],
      updateMany: async ({ where, data }) => {
        assert.equal(where.qrTokenHash, cardTokenHash("unrecoverable-original-token"));
        card.qrTokenHash = data.qrTokenHash;
        return { count: 1 };
      },
    },
    marketingCardEvent: {
      create: async ({ data }) => { events.push(data); },
    },
  };
  prisma.$transaction = async (operation) => operation(tx);
  try {
    await assert.rejects(
      replaceLegacyMarketingCardQrTokens({ cardIds: [card.id], actorId: "admin-1" }),
      (error) => error.code === "MARKETING_CARD_QR_REPLACEMENT_CONFIRMATION_REQUIRED",
    );
    assert.equal(card.qrTokenHash, cardTokenHash("unrecoverable-original-token"));
    const replacement = await replaceLegacyMarketingCardQrTokens({
      cardIds: [card.id],
      actorId: "admin-1",
      confirmLegacyReplacement: true,
    });
    const reprint = await getMarketingCardQrTokensForPrint({
      cardIds: [card.id],
      actorId: "admin-1",
    });
    assert.equal(replacement.cards[0].qrToken, marketingCardQrTokenForCard(card.id, secret));
    assert.equal(reprint.cards[0].qrToken, replacement.cards[0].qrToken);
    assert.equal(card.qrTokenHash, cardTokenHash(replacement.cards[0].qrToken));
    assert.equal(events[0].eventType, "CARD_QR_TOKEN_REPLACED");
    assert.equal(events[1].eventType, "CARD_QR_TOKEN_PRINTED");
    assert.equal(JSON.stringify(events).includes(replacement.cards[0].qrToken), false);
  } finally {
    prisma.$transaction = originalTransaction;
    if (originalRefreshSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = originalRefreshSecret;
  }
});

test("distributor card attachment accepts auto-allocated orders owned by their assignment", () => {
  const distributorId = "distributor-1";
  const order = { distributorId: null };
  const assignment = { distributorId, manufacturerId: null };

  assert.equal(isCardOrderAssignmentOwner({ order, assignment, distributorId }), true);
  assert.equal(isCardOrderAssignmentOwner({
    order: { distributorId: "another-distributor" },
    assignment,
    distributorId,
  }), false);
  assert.equal(isCardOrderAssignmentOwner({
    order,
    assignment: { distributorId: "another-distributor", manufacturerId: null },
    distributorId,
  }), false);
});

test("customer scans are blocked while an exchange locks the card", () => {
  assert.doesNotThrow(() => assertCardCanBeScanned({ exchangeLockRequestId: null }));
  assert.throws(() => assertCardCanBeScanned({ exchangeLockRequestId: "exchange-1" }), (error) => {
    assert.equal(error.code, "MARKETING_CARD_EXCHANGE_LOCKED");
    return true;
  });
});

test("a scanned card cannot be scanned again by the same or a different customer", () => {
  assert.doesNotThrow(() => assertCardNotPreviouslyScanned({ customerLinks: [] }));
  for (const customerId of ["customer-1", "customer-2"]) {
    assert.throws(() => assertCardNotPreviouslyScanned({
      customerLinks: [{ customerId, status: "LINKED" }],
    }), (error) => {
      assert.equal(error.code, "MARKETING_CARD_ALREADY_SCANNED");
      return true;
    });
  }
});

test("only the customer who scanned a pending card can resume its scan", () => {
  const pendingLink = { customerId: "customer-1", status: "LINKED" };
  assert.equal(isCustomerCardScanResumable({ customerLinks: [pendingLink] }, "customer-1"), true);
  assert.equal(isCustomerCardScanResumable({ customerLinks: [pendingLink] }, "customer-2"), false);
  assert.equal(isCustomerCardScanResumable({
    customerLinks: [{ ...pendingLink, status: "CANCELLED" }],
  }, "customer-1"), false);
});

test("customer card reward details remain hidden until scratch reveal while preserving legacy reveals", () => {
  const linked = { status: "LINKED" };
  assert.equal(isCustomerCardRewardRevealed(linked, [
    { eventType: "CARD_QR_SCANNED_BY_CUSTOMER", metadata: { rewardHiddenUntilScratch: true } },
  ]), false);
  assert.equal(isCustomerCardRewardRevealed(linked, [
    { eventType: "CARD_REWARD_REVEALED", metadata: {} },
  ]), true);
  assert.equal(isCustomerCardRewardRevealed(linked, [
    { eventType: "CARD_QR_SCANNED_BY_CUSTOMER", metadata: {} },
  ]), true);
  assert.equal(isCustomerCardRewardRevealed({ status: "ACTIVE" }), true);
});

test("unassigned Own Store cards cannot be used by customers", () => {
  const card = { campaign: { isOwnStore: true }, orderLink: null };
  assert.equal(isCardOrderEligible(card, "customer-1"), false);
  assert.throws(() => assertCardOrderEligibility(card, "customer-1"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_NOT_ELIGIBLE");
    assert.match(error.message, /not been assigned/i);
    return true;
  });
});

test("public and organization-assigned Own Store cards remain customer-eligible", () => {
  for (const card of [
    { isPublic: true, campaign: { isOwnStore: true } },
    { assignedOrganization: "Partner Store", campaign: { isOwnStore: true } },
    { assignedPartnerId: "partner-1", campaign: { isOwnStore: true } },
  ]) {
    assert.equal(isCardOrderEligible(card, "customer-1"), true);
    assert.doesNotThrow(() => assertCardOrderEligibility(card, "customer-1"));
  }
});

test("distributor-assigned Own Store cards are restricted to the customer on the delivered order", () => {
  const card = {
    assignedDistributorId: "distributor-1",
    campaign: { isOwnStore: true },
    orderLink: {
      distributorId: "distributor-1",
      order: { userId: "customer-1", fulfillmentStatus: "DELIVERED" },
    },
  };
  assert.equal(isDistributorOrderRewardCard(card), true);
  assert.doesNotThrow(() => assertCardOrderEligibility(card, "customer-1"));

  assert.throws(() => assertCardOrderEligibility(card, "customer-2"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_FORBIDDEN");
    return true;
  });
  assert.throws(() => assertCardOrderEligibility({
    ...card,
    orderLink: { ...card.orderLink, order: { userId: "customer-1", fulfillmentStatus: "IN_TRANSIT" } },
  }, "customer-1"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_NOT_ELIGIBLE");
    return true;
  });
  assert.throws(() => assertCardOrderEligibility({ ...card, orderLink: null }, "customer-1"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_NOT_ELIGIBLE");
    return true;
  });
});

test("only Own Store cards attached by their assigned distributor use the repeat-order flow", () => {
  assert.equal(isDistributorOrderRewardCard({
    assignedDistributorId: "distributor-1",
    campaign: { isOwnStore: true },
    orderLink: { distributorId: "distributor-1" },
  }), true);
  assert.equal(isDistributorOrderRewardCard({
    assignedDistributorId: "distributor-1",
    campaign: { isOwnStore: true },
    orderLink: { distributorId: "distributor-2" },
  }), false);
  assert.equal(isDistributorOrderRewardCard({
    assignedDistributorId: "distributor-1",
    campaign: { isOwnStore: false },
    orderLink: { distributorId: "distributor-1" },
  }), false);
});

test("partner campaign cards remain restricted to their delivered order customer", () => {
  assert.doesNotThrow(() => assertCardOrderEligibility(
    {
      campaign: { isOwnStore: false },
      orderLink: { order: { userId: "customer-1", status: "Delivered" } },
    },
    "customer-1"
  ));
  assert.throws(() => assertCardOrderEligibility(
    { campaign: { isOwnStore: false }, orderLink: null },
    "customer-1"
  ), (error) => {
    assert.equal(error.code, "MARKETING_CARD_NOT_ELIGIBLE");
    return true;
  });
  assert.throws(() => assertCardOrderEligibility(
    {
      campaign: { isOwnStore: false },
      orderLink: { order: { userId: "customer-2", status: "Delivered" } },
    },
    "customer-1"
  ), (error) => {
    assert.equal(error.code, "MARKETING_CARD_FORBIDDEN");
    return true;
  });
});

test("Own Store scan quotas enforce weekly and per-organization thresholds", () => {
  const remaining = getOwnStoreScanLimits(4, 1);
  assert.deepEqual(remaining, {
    weekly: { used: 4, limit: 5, remaining: 1 },
    campaign: { used: 0, limit: 1, remaining: 1 },
    organization: { used: 1, limit: 2, remaining: 1 },
  });
  assert.doesNotThrow(() => assertOwnStoreScanQuota(remaining, "Test Organization"));

  const weeklyLimit = getOwnStoreScanLimits(5, 0);
  assert.throws(() => assertOwnStoreScanQuota(weeklyLimit, "Test Organization"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_SCAN_LIMIT");
    assert.equal(error.message, "You've reached the weekly Own Store scan limit for your account. Please try again next week.");
    assert.equal(error.details.limit, "WEEKLY_CAMPAIGN");
    return true;
  });

  const organizationLimit = getOwnStoreScanLimits(1, 2);
  assert.throws(() => assertOwnStoreScanQuota(organizationLimit, "Test Organization"), (error) => {
    assert.equal(error.code, "MARKETING_CARD_SCAN_LIMIT");
    assert.equal(error.message, "You've reached the scan limit for cards from Test Organization in this campaign.");
    assert.equal(error.details.limit, "ORGANIZATION_CAMPAIGN");
    return true;
  });
});

test("Own Store quota counts exclude distributor-order cards and bypass quotas for their scans", async () => {
  const queries = [];
  const client = {
    marketingCardCustomer: {
      count: async ({ where }) => {
        queries.push(where);
        return 0;
      },
    },
  };
  const quota = await scanQuotaFor({
    client,
    customerId: "customer-1",
    campaignId: "campaign-1",
    assignedOrganization: "Everyone",
    scanWeekIndex: 12,
    isPublic: true,
    maxScansPerCustomer: 2,
  });
  assert.equal(queries.length, 2);
  assert.ok(queries.every((where) => where.card.assignedDistributorId === null));
  assert.deepEqual(quota.campaign, { used: 0, limit: 2, remaining: 2 });

  queries.length = 0;
  assert.equal(await scanQuotaFor({
    client,
    customerId: "customer-1",
    campaignId: "campaign-1",
    assignedOrganization: "Pokhara Threads Own Store",
    scanWeekIndex: 12,
    isDistributorOrderReward: true,
  }), null);
  assert.equal(queries.length, 0);
});

test("public Own Store scans use the campaign-wide per-customer cap", () => {
  assert.deepEqual(getOwnStoreScanLimits(2, 0, {
    isPublic: true,
    campaignUsed: 1,
    maxScansPerCustomer: 3,
  }), {
    weekly: { used: 2, limit: 5, remaining: 3 },
    campaign: { used: 1, limit: 3, remaining: 2 },
  });
  assert.doesNotThrow(() => assertOwnStoreScanQuota(
    getOwnStoreScanLimits(2, 0, { isPublic: true, campaignUsed: 0, maxScansPerCustomer: 1 }),
    "Everyone"
  ));
  assert.throws(() => assertOwnStoreScanQuota(
    getOwnStoreScanLimits(2, 0, { isPublic: true, campaignUsed: 1, maxScansPerCustomer: 1 }),
    "Everyone"
  ), (error) => {
    assert.equal(error.code, "MARKETING_CARD_SCAN_LIMIT");
    assert.equal(error.message, "You've reached this campaign's scan limit for your account. You can scan up to 1 card from this campaign.");
    assert.equal(error.details.limit, "CAMPAIGN_CUSTOMER");
    return true;
  });
});

test("campaign public scan cap defaults to one and validates admin limits", () => {
  assert.equal(normalizeMaxScansPerCustomer(), 1);
  assert.equal(normalizeMaxScansPerCustomer("3"), 3);
  for (const invalidLimit of [0, -1, 1.5, 5001, "not-a-number"]) {
    assert.throws(() => normalizeMaxScansPerCustomer(invalidLimit), /integer between 1 and 5000/);
  }
});

test("Own Store weekly scan window changes at midnight Monday Nepal time", () => {
  const beforeMondayInNepal = new Date("2024-01-07T18:14:59.000Z");
  const mondayInNepal = new Date("2024-01-07T18:15:00.000Z");
  assert.equal(getScanWeekIndex(mondayInNepal), getScanWeekIndex(beforeMondayInNepal) + 1);
});

test("marketing card scan locations snapshot only bounded province and district values", () => {
  assert.deepEqual(getScanLocationSnapshot([
    { province: " Bagmati Province ", district: "Kathmandu", street: "Private street" },
  ]), {
    scannedProvince: "Bagmati Province",
    scannedDistrict: "Kathmandu",
  });
  assert.deepEqual(getScanLocationSnapshot(JSON.stringify([{ province: "Gandaki Province", district: "Kaski" }])), {
    scannedProvince: "Gandaki Province",
    scannedDistrict: "Kaski",
  });
  assert.deepEqual(getScanLocationSnapshot([{ province: "x".repeat(121), district: 17 }]), {
    scannedProvince: null,
    scannedDistrict: null,
  });
  assert.deepEqual(getScanLocationSnapshot("not-json"), {
    scannedProvince: null,
    scannedDistrict: null,
  });
});

test("customer card rate limit returns 429 after the operation quota", () => {
  const limiter = createMarketingCardRateLimiter({ isProduction: false })("link");
  const request = { userId: `security-test-${Date.now()}` };
  let nextCalls = 0;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = responseDouble();
    limiter(request, response, () => { nextCalls += 1; });
    assert.equal(response.statusCode, 200);
  }
  const blocked = responseDouble();
  limiter(request, blocked, () => { nextCalls += 1; });
  assert.equal(nextCalls, 10);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, "MARKETING_CARD_RATE_LIMITED");
  assert.equal(blocked.body.message, "Too many requests. Please try again in a while.");
  assert.ok(Number(blocked.headers["Retry-After"]) > 0);
});
