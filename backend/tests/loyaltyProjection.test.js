import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertLoyaltyRewardStillAvailable,
  buildPublicLoyaltySummary,
  calculateUserLoyalty,
} from '../controllers/loyaltyController.js';
import { prisma } from '../config/db.js';
import { withOrderPricingSnapshot } from '../services/checkoutPricingService.js';

test('buildPublicLoyaltySummary keeps customer-visible values and strips sensitive/internal fields', () => {
  const summary = buildPublicLoyaltySummary({
    totalSpend: 1110,
    totalOrders: 1,
    currentLevel: {
      id: 'lvl-1',
      levelNumber: 1,
      name: 'Bronze Explorer',
      badgeIcon: '🥉',
      color: '#CD7F32',
      minSpend: 0,
      minOrders: 0,
      rewardTitle: 'Entry Level',
      rewardDescription: 'Welcome',
      freeShipping: false,
      discountAmount: 0,
      giftAmount: 0,
      giftDescription: '',
      letterIncluded: false,
      customPerk: '',
      productTier: 'S',
      rewardOrderLimit: 1,
      createdAt: 'internal',
      updatedAt: 'internal',
    },
    nextLevel: {
      id: 'lvl-2',
      levelNumber: 2,
      name: 'Silver VIP',
      badgeIcon: '🥈',
      color: '#94A3B8',
      minSpend: 3000,
      minOrders: 2,
      rewardTitle: 'Rs. 100 Off',
      rewardDescription: 'Upgrade',
      freeShipping: false,
      discountAmount: 100,
      giftAmount: 0,
      giftDescription: '',
      letterIncluded: true,
      customPerk: '',
      rewardOrderLimit: 3,
      createdAt: 'internal',
      updatedAt: 'internal',
    },
    progressPercentage: 44,
    remainingSpend: 1890,
    remainingOrders: 1,
    activeReward: {
      freeShipping: false,
      discountAmount: 0,
      giftAmount: 0,
      title: 'Entry Level',
      description: 'Welcome',
      orderLimit: 1,
      remainingUses: 0,
      perkTags: ['No perks'],
      isEligible: false,
      productTier: 'S',
    },
    allLevels: [
      {
        id: 'lvl-1',
        levelNumber: 1,
        name: 'Bronze Explorer',
        badgeIcon: '🥉',
        color: '#CD7F32',
        minSpend: 0,
        minOrders: 0,
        rewardTitle: 'Entry Level',
        rewardDescription: 'Welcome',
        createdAt: 'internal',
      },
      {
        id: 'lvl-2',
        levelNumber: 2,
        name: 'Silver VIP',
        badgeIcon: '🥈',
        color: '#94A3B8',
        minSpend: 3000,
        minOrders: 2,
        rewardTitle: 'Rs. 100 Off',
        rewardDescription: 'Upgrade',
        createdAt: 'internal',
      },
    ],
  });

  assert.equal(summary.currentLevel.name, 'Bronze Explorer');
  assert.equal(summary.nextLevel.name, 'Silver VIP');
  assert.equal(summary.allLevels.length, 2);
  assert.equal(summary.currentLevel.createdAt, undefined);
  assert.equal(summary.nextLevel.createdAt, undefined);
  assert.equal(summary.allLevels[0].createdAt, undefined);
  assert.equal(summary.activeReward.isEligible, false);
  assert.equal(summary.currentLevel.productTier, 'S');
  assert.equal(summary.activeReward.productTier, 'S');
});

test('loyalty tier spend uses the accepted decimal order snapshot', async (t) => {
  const originalCount = prisma.customerLevel.count;
  const originalFindLevels = prisma.customerLevel.findMany;
  const originalFindOrders = prisma.order.findMany;
  const originalFindReturns = prisma.customerReturn.findMany;
  prisma.customerLevel.count = async () => 1;
  prisma.customerLevel.findMany = async () => [
    { levelNumber: 1, name: 'Base', minSpend: 0, minOrders: 0, rewardOrderLimit: 1 },
    { levelNumber: 2, name: 'Threshold', minSpend: 10, minOrders: 1, rewardOrderLimit: 1 },
  ];
  prisma.order.findMany = async () => [{
    id: 'order-1',
    status: 'Delivered',
    payment: true,
    amount: 0,
    rewardApplied: '{"source":"LOYALTY","levelNumber":2}',
    items: [{ price: 10.005, quantity: 1, returnableNetLineTotal: '10.005' }],
    locationPricingSnapshot: withOrderPricingSnapshot(null, {
      version: 2,
      currency: 'NPR',
      totals: { finalPayableTotal: '10.005', deliveryFee: '0' },
      lines: [],
    }),
  }];
  prisma.customerReturn.findMany = async () => [];
  t.after(() => {
    prisma.customerLevel.count = originalCount;
    prisma.customerLevel.findMany = originalFindLevels;
    prisma.order.findMany = originalFindOrders;
    prisma.customerReturn.findMany = originalFindReturns;
  });

  const loyalty = await calculateUserLoyalty('user-1');
  assert.equal(loyalty.currentLevel.name, 'Threshold');
  assert.equal(loyalty.totalSpendDecimal, '10.005');
});

test('loyalty progress reverses a full accepted product return', async (t) => {
  const originalCount = prisma.customerLevel.count;
  const originalFindLevels = prisma.customerLevel.findMany;
  const originalFindOrders = prisma.order.findMany;
  const originalFindReturns = prisma.customerReturn.findMany;
  prisma.customerLevel.count = async () => 1;
  prisma.customerLevel.findMany = async () => [
    { levelNumber: 1, name: 'Base', minSpend: 0, minOrders: 0, rewardOrderLimit: 1 },
    { levelNumber: 2, name: 'Threshold', minSpend: 50, minOrders: 1, rewardOrderLimit: 1 },
  ];
  prisma.order.findMany = async () => [{
    id: 'order-returned',
    status: 'Delivered',
    payment: true,
    items: [{ productId: 'product-1', size: 'M', color: 'Black', price: 100, quantity: 2, returnableNetLineTotal: '200.00' }],
    rewardApplied: '{"source":"LOYALTY","levelNumber":2}',
    locationPricingSnapshot: withOrderPricingSnapshot(null, {
      version: 2,
      currency: 'NPR',
      totals: { finalPayableTotal: '110.00', deliveryFee: '10.00' },
      lines: [],
    }),
  }];
  prisma.customerReturn.findMany = async () => [{
    orderId: 'order-returned',
    lifecycleStatus: 'REFUND_PENDING',
    refundStatus: 'PENDING',
    items: [
      { productId: 'product-1', size: 'M', color: 'Black', quantity: 1, condition: 'GOOD', returnableNetAmount: '200.00' },
      { productId: 'product-1', size: 'M', color: 'Black', quantity: 1, condition: 'DAMAGED', returnableNetAmount: '200.00' },
    ],
    totalRefundAmount: 200,
  }];
  t.after(() => {
    prisma.customerLevel.count = originalCount;
    prisma.customerLevel.findMany = originalFindLevels;
    prisma.order.findMany = originalFindOrders;
    prisma.customerReturn.findMany = originalFindReturns;
  });

  const loyalty = await calculateUserLoyalty('user-1');
  assert.equal(loyalty.totalSpend, 0);
  assert.equal(loyalty.totalOrders, 0);
  assert.equal(loyalty.currentLevel.name, 'Base');
  assert.equal(loyalty.activeReward.remainingUses, 1);
});

test('loyalty progress nets returns and split checkouts while reward uses track active eligible orders', async (t) => {
  const originalCount = prisma.customerLevel.count;
  const originalFindLevels = prisma.customerLevel.findMany;
  const originalFindOrders = prisma.order.findMany;
  const originalFindReturns = prisma.customerReturn.findMany;
  let orderQuery;
  prisma.customerLevel.count = async () => 1;
  prisma.customerLevel.findMany = async () => [
    { levelNumber: 1, name: 'Base', minSpend: 0, minOrders: 0, rewardOrderLimit: 1 },
    { levelNumber: 2, name: 'Threshold', minSpend: 60, minOrders: 1, rewardOrderLimit: 3 },
  ];
  prisma.order.findMany = async (args) => {
    orderQuery = args;
    return [
      {
        id: 'split-1',
        checkoutGroupId: 'checkout-1',
        status: 'Delivered',
        payment: true,
        items: [{ price: 100, quantity: 1, returnableNetLineTotal: '100.00' }],
        rewardApplied: '{}',
        locationPricingSnapshot: withOrderPricingSnapshot(null, {
          version: 2,
          currency: 'NPR',
          totals: { finalPayableTotal: '110.00', deliveryFee: '10.00' },
          lines: [],
        }),
      },
      {
        id: 'split-2',
        checkoutGroupId: 'checkout-1',
        status: 'Delivered',
        payment: true,
        items: [{ price: 50, quantity: 1, returnableNetLineTotal: '50.00' }],
        rewardApplied: '{"source":"LOYALTY","levelNumber":2}',
        locationPricingSnapshot: withOrderPricingSnapshot(null, {
          version: 2,
          currency: 'NPR',
          totals: { finalPayableTotal: '55.00', deliveryFee: '5.00' },
          lines: [],
        }),
      },
      {
        id: 'pending-order',
        status: 'Processing',
        payment: true,
        items: [{ price: 500, quantity: 1 }],
        rewardApplied: '{"applied":true,"source":"Distributor Direct (PHONE)","levelNumber":2}',
      },
      {
        id: 'unpaid-order',
        status: 'Delivered',
        payment: false,
        items: [{ price: 500, quantity: 1 }],
        rewardApplied: '{}',
      },
      {
        id: 'excluded-order',
        status: 'Delivered',
        payment: true,
        items: [{ price: 500, quantity: 1 }],
        rewardApplied: '{"loyaltyExcluded":true}',
      },
      {
        id: 'cancelled-order',
        status: 'Cancelled',
        payment: false,
        items: [{ price: 500, quantity: 1 }],
        rewardApplied: '{"source":"LOYALTY","levelNumber":2}',
      },
    ];
  };
  prisma.customerReturn.findMany = async () => [{
    orderId: 'split-1',
    lifecycleStatus: 'DISTRIBUTOR_REFUND_REVIEW',
    refundStatus: 'PROCESSING',
    items: [{ returnableNetAmount: '50.00' }],
    totalRefundAmount: 50,
  }];
  t.after(() => {
    prisma.customerLevel.count = originalCount;
    prisma.customerLevel.findMany = originalFindLevels;
    prisma.order.findMany = originalFindOrders;
    prisma.customerReturn.findMany = originalFindReturns;
  });

  const loyalty = await calculateUserLoyalty('user-1');
  assert.equal(orderQuery.where.userId, 'user-1');
  assert.equal(loyalty.totalOrders, 1);
  assert.equal(loyalty.totalSpend, 115);
  assert.equal(loyalty.activeReward.remainingUses, 1);
});

test('checkout rechecks a loyalty reward under a customer-row lock', async () => {
  let lockedUserId = null;
  const client = {
    $queryRaw: async (_query, userId) => {
      lockedUserId = userId;
      return [{ id: userId }];
    },
    customerLevel: {
      count: async () => 1,
      findMany: async () => [
        { levelNumber: 1, name: 'Base', minSpend: 0, minOrders: 0, rewardOrderLimit: 1 },
        { levelNumber: 2, name: 'Threshold', minSpend: 0, minOrders: 0, rewardOrderLimit: 1, discountAmount: 10 },
      ],
    },
    order: {
      findMany: async () => [{
        id: 'existing-reward-order',
        status: 'Processing',
        payment: false,
        amount: 100,
        deliveryFee: 0,
        items: [],
        rewardApplied: '{"source":"LOYALTY","levelNumber":2}',
      }],
    },
    customerReturn: { findMany: async () => [] },
  };

  await assert.rejects(
    () => assertLoyaltyRewardStillAvailable({
      client,
      userId: 'customer-1',
      rewardApplied: { levelNumber: 2, levelName: 'Threshold' },
    }),
    (error) => error.code === 'LOYALTY_REWARD_NO_LONGER_ELIGIBLE',
  );
  assert.equal(lockedUserId, 'customer-1');
});
