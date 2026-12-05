import test from "node:test";
import assert from "node:assert/strict";
import {
  getOwnStoreMarketingCardAnalytics,
  getPartnerCardAnalytics,
  parseMarketingCardAnalyticsFilters,
  summarizeMarketingCardAnalytics,
} from "../services/marketingCardAnalyticsService.js";

test("marketing analytics date filters include complete end dates and reject invalid ranges", () => {
  const filters = parseMarketingCardAnalyticsFilters({
    from: "2026-12-01",
    to: "2026-12-03",
    province: "Bagmati",
    district: "Kathmandu",
  });

  assert.equal(filters.scannedAt.gte.toISOString(), "2026-11-30T18:15:00.000Z");
  assert.equal(filters.scannedAt.lt.toISOString(), "2026-12-03T18:15:00.000Z");
  assert.equal(filters.orderDate.gte, BigInt(Date.parse("2026-11-30T18:15:00.000Z")));
  assert.equal(filters.orderDate.lt, BigInt(Date.parse("2026-12-03T18:15:00.000Z")));
  assert.equal(filters.range.from, "2026-12-01");
  assert.throws(
    () => parseMarketingCardAnalyticsFilters({ from: "2026-12-04", to: "2026-12-03" }),
    /on or before/,
  );
  assert.throws(
    () => parseMarketingCardAnalyticsFilters({ from: "2026-02-30" }),
    /valid date/,
  );
});

test("marketing analytics counts unique scanners, campaign scans, future rewards, and gifts", () => {
  const campaign = { id: "campaign-1", name: "Winter" };
  const metrics = summarizeMarketingCardAnalytics({
    scans: [
      {
        customerId: "customer-1",
        scannedAt: new Date("2026-12-01T12:00:00Z"),
        scannedProvince: "Bagmati",
        scannedDistrict: "Kathmandu",
        card: { campaign },
      },
      {
        customerId: "customer-1",
        scannedAt: new Date("2026-12-01T13:00:00Z"),
        scannedProvince: "Bagmati",
        scannedDistrict: "Kathmandu",
        card: { campaign },
      },
      {
        customerId: "customer-2",
        scannedAt: new Date("2026-12-02T12:00:00Z"),
        scannedProvince: "Koshi",
        scannedDistrict: "Morang",
        card: { campaign: { id: "campaign-2", name: "Spring" } },
      },
    ],
    redemptions: [
      {
        benefit: { id: "benefit-1", name: "Ten percent", benefitType: "DISCOUNT" },
        card: { campaign },
      },
      {
        benefit: { id: "benefit-2", name: "Gift", benefitType: "GIFT" },
        card: { campaign },
      },
      {
        benefit: { id: "benefit-3", name: "Future perk", benefitType: "EXPERIENCE" },
        card: { campaign },
      },
    ],
    giftFulfillments: [{
      marketingBenefitRedemption: {
        benefit: { id: "benefit-2", name: "Gift" },
        card: { campaign },
      },
    }],
    includeGiftFulfillment: true,
  });

  assert.equal(metrics.scannedCards, 3);
  assert.equal(metrics.uniqueScanners, 2);
  assert.equal(metrics.rewardsRedeemed, 3);
  assert.equal(metrics.discountRewardsRedeemed, 1);
  assert.equal(metrics.giftsRedeemed, 1);
  assert.equal(metrics.giftsFulfilled, 1);
  assert.equal(metrics.otherRewardsRedeemed, 1);
  assert.equal(metrics.campaigns.find((row) => row.campaignId === "campaign-1").scannedCards, 2);
  assert.equal(metrics.campaigns.find((row) => row.campaignId === "campaign-1").uniqueScanners, 1);
  assert.equal(metrics.campaigns.find((row) => row.campaignId === "campaign-1").giftsFulfilled, 1);
  assert.equal(metrics.benefits.find((row) => row.benefitId === "benefit-3").redeemed, 1);
  assert.equal(metrics.benefits.find((row) => row.benefitId === "benefit-2").giftsFulfilled, 1);
  assert.equal(metrics.geography.districts[0].scannedCards, 2);
  assert.equal(JSON.stringify(metrics).includes("customer-1"), false);
});

test("partner analytics scopes queries to the authenticated partner and returns aggregate-only data", async () => {
  let scanQuery;
  let redemptionQuery;
  const client = {
    marketingCardCustomer: {
      findMany: async ({ where }) => {
        scanQuery = where;
        return [{
          customerId: "private-customer-id",
          scannedAt: new Date("2026-12-02T10:00:00Z"),
          scannedProvince: "Bagmati",
          scannedDistrict: "Kathmandu",
          card: { id: "card-1", campaign: { id: "campaign-1", name: "Winter" } },
        }];
      },
    },
    marketingBenefitRedemption: {
      findMany: async ({ where }) => {
        redemptionQuery = where;
        return [];
      },
    },
  };

  const result = await getPartnerCardAnalytics({
    partnerId: "partner-1",
    from: "2026-12-01",
    to: "2026-12-03",
    district: "Kathmandu",
  }, client);

  assert.equal(scanQuery.card.partnerId, "partner-1");
  assert.equal(scanQuery.scannedDistrict, "Kathmandu");
  assert.equal(scanQuery.scannedAt.lt.toISOString(), "2026-12-03T18:15:00.000Z");
  assert.deepEqual(redemptionQuery.OR, [
    { status: "REDEEMED" },
    { status: "SUSPENDED", suspendedFromStatus: "REDEEMED" },
  ]);
  assert.equal(result.metrics.scannedCards, 1);
  assert.equal(result.metrics.uniqueScanners, 1);
  assert.equal(Object.hasOwn(result.metrics, "actualDiscountAmount"), false);
  assert.equal(JSON.stringify(result).includes("private-customer-id"), false);
});

test("Own Store analytics sums only recorded discount amounts for redeemed card benefits", async () => {
  let orderQuery;
  const client = {
    marketingCardCustomer: {
      findMany: async () => [{
        customerId: "private-customer-id",
        scannedAt: new Date("2026-12-02T10:00:00Z"),
        scannedProvince: "Bagmati",
        scannedDistrict: "Kathmandu",
        card: {
          id: "card-1",
          cardCode: "OWN-1",
          campaign: { id: "campaign-1", name: "Own Store" },
          benefit: { id: "benefit-1", name: "Discount", benefitType: "DISCOUNT" },
        },
      }],
    },
    giftRewardEntitlement: { findMany: async () => [] },
    marketingBenefitRedemption: {
      findMany: async () => [{
        benefit: { id: "benefit-1", name: "Discount", benefitType: "DISCOUNT" },
        card: { id: "card-1", campaign: { id: "campaign-1", name: "Own Store" } },
      }],
    },
    order: {
      findMany: async ({ where }) => {
        orderQuery = where;
        return [
          { rewardApplied: { source: "MARKETING_CARD", campaignId: "campaign-1", cardId: "card-1", benefitId: "benefit-1", discountAmount: 12.5 } },
          { rewardApplied: { source: "MARKETING_CARD", campaignId: "campaign-1", cardId: "card-1", benefitId: "benefit-1", discountAmount: 2.25 } },
          { rewardApplied: { source: "MARKETING_CARD", campaignId: "campaign-1", cardId: "cancelled-card", benefitId: "benefit-1", discountAmount: 99 } },
        ];
      },
    },
  };

  const result = await getOwnStoreMarketingCardAnalytics({}, client);
  assert.deepEqual(orderQuery.status, { not: "Cancelled" });
  assert.equal(orderQuery.cancelledAt, null);
  assert.equal(result.metrics.actualDiscountAmount, 14.75);
  assert.equal(result.metrics.giftsFulfilled, 0);
  assert.equal(result.metrics.campaigns[0].actualDiscountAmount, 14.75);
  assert.equal(result.metrics.scanRecords[0].actualDiscountAmount, 14.75);
  assert.equal(result.metrics.scanRecords[0].redeemedInPeriod, true);
  assert.equal(JSON.stringify(result).includes("private-customer-id"), false);
});
