import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { allocateExchangeSettlementOverride } from "../services/exchangeCustomerSettlement.js";
import {
  calculateAdjustedReturnRefund,
  updateCustomerReturnApprovedRefund,
  validateExchangeSettlementAmount,
} from "../services/returnExchangeAdminAmountService.js";

test("return refund adjustments recompute VAT and policy charge while retaining snapshot fields", () => {
  const result = calculateAdjustedReturnRefund({
    returnRecord: {
      approvedRefundAmount: "1146.65",
      totalRefundAmount: 1207,
      refundPolicySnapshot: {
        version: 1,
        returnedProductValue: "1207.00",
        originalDeliveryFee: "120.00",
        originalDeliveryFeeRefunded: "0.00",
        vatRatePercent: "13.00",
      },
    },
    amount: "1000.00",
    reason: "Admin-approved refund correction",
    adminId: "admin-1",
    now: new Date("2026-12-10T00:00:00.000Z"),
  });

  assert.equal(result.approvedRefundAmount.toFixed(2), "1000.00");
  assert.equal(result.vatRefunded, 115.04);
  assert.equal(result.refundPolicySnapshot.customerReturnCharge, "207.00");
  assert.equal(result.refundPolicySnapshot.originalDeliveryFee, "120.00");
  assert.equal(result.refundPolicySnapshot.adminOverride.previousApprovedRefundAmount, "1146.65");
});

test("return refund adjustments accept Prisma Decimal values", () => {
  const result = calculateAdjustedReturnRefund({
    returnRecord: {
      approvedRefundAmount: "100.00",
      totalRefundAmount: 3100,
      refundPolicySnapshot: {
        returnedProductValue: "3100.00",
        vatRatePercent: "0.00",
      },
    },
    amount: new Prisma.Decimal("3100.00"),
    reason: "Admin-approved refund correction",
    adminId: "admin-1",
  });

  assert.equal(result.approvedRefundAmount.toFixed(2), "3100.00");
});

test("return refund adjustments allow explicit Admin settlement overrides and reject exchange-converted returns", () => {
  const base = {
    approvedRefundAmount: "100.00",
    totalRefundAmount: 100,
    refundPolicySnapshot: {
      returnedProductValue: "100.00",
      vatRatePercent: "0.00",
    },
  };
  const overridden = calculateAdjustedReturnRefund({
    returnRecord: base,
    amount: "100.01",
    reason: "NCM/Admin settlement adjustment",
    adminId: "admin-1",
  });
  assert.equal(overridden.approvedRefundAmount.toFixed(2), "100.01");
  assert.equal(overridden.refundPolicySnapshot.overRefundAmount, "0.01");
  assert.throws(
    () => calculateAdjustedReturnRefund({
      returnRecord: { ...base, refundPolicySnapshot: { ...base.refundPolicySnapshot, exchangeSettlement: {} } },
      amount: "90.00",
      reason: "Converted from exchange",
      adminId: "admin-1",
    }),
    { code: "EXCHANGE_CONVERTED_RETURN_ADJUSTMENT_REQUIRED" },
  );
});

test("NCM refund amount cannot be changed after successful pickup status", async (t) => {
  let updateAttempted = false;
  const current = {
    id: "return-ncm-adjusted",
    approvedAt: new Date(),
    approvedRefundAmount: "1700.00",
    totalRefundAmount: 1850,
    refundStatus: "PENDING",
    refundPayer: "NCM",
    ncmReturnPickupOrderId: 3001,
    lifecycleStatus: "NCM_RETURN_INITIATED",
    refundPolicySnapshot: {
      returnedProductValue: "1850.00",
      vatRatePercent: "13.00",
    },
  };
  const originalTransaction = prisma.$transaction;
  prisma.$transaction = async (callback) => callback({
    customerReturn: {
      findUnique: async () => current,
      updateMany: async () => {
        updateAttempted = true;
        return { count: 1 };
      },
    },
    accountPayable: { findFirst: async () => null },
    distributorCashEvent: { findFirst: async () => null },
    journalEntry: { findFirst: async () => null },
    ncmStatusHistory: {
      findFirst: async () => ({ status: "Pickup Complete", event: null }),
    },
  });
  t.after(() => {
    prisma.$transaction = originalTransaction;
  });

  await assert.rejects(
    updateCustomerReturnApprovedRefund({
      returnId: current.id,
      amount: "1600.00",
      reason: "NCM amount correction",
      adminId: "admin-1",
    }),
    { code: "RETURN_REFUND_ADJUSTMENT_LOCKED" },
  );
  assert.equal(updateAttempted, false);
});

test("Admin refund amount changes keep the open customer payable synchronized after NCM receipt", async (t) => {
  const current = {
    id: "return-admin-adjusted",
    approvedAt: new Date(),
    approvedRefundAmount: "3500.00",
    totalRefundAmount: 3550,
    refundStatus: "PENDING",
    refundPayer: "ADMIN",
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    refundPolicySnapshot: {
      returnedProductValue: "3550.00",
      vatRatePercent: "13.00",
    },
  };
  const payable = {
    id: "payable-return-admin-adjusted",
    status: "UNPAID",
    paidAmount: "0.00",
    remainingBalance: "3500.00",
  };
  let payableUpdate;
  const originalTransaction = prisma.$transaction;
  prisma.$transaction = async (callback) => callback({
    customerReturn: {
      findUnique: async () => current,
      updateMany: async ({ data }) => {
        Object.assign(current, data);
        return { count: 1 };
      },
    },
    accountPayable: {
      findFirst: async () => payable,
      update: async ({ data }) => {
        payableUpdate = data;
        Object.assign(payable, data);
        return payable;
      },
    },
    distributorCashEvent: { findFirst: async () => null },
    journalEntry: { findFirst: async () => null },
    customerReturnEvent: { create: async () => ({ id: "return-event" }) },
    systemAuditOutbox: { create: async () => ({ id: "audit-event" }) },
  });
  t.after(() => {
    prisma.$transaction = originalTransaction;
  });

  await updateCustomerReturnApprovedRefund({
    returnId: current.id,
    amount: "3100.00",
    reason: "Reconciled actual customer refund",
    adminId: "admin-1",
    actorContext: { userId: "admin-1", role: "ADMIN" },
  });

  assert.equal(payableUpdate.totalAmount.toFixed(2), "3100.00");
  assert.equal(payableUpdate.remainingBalance.toFixed(2), "3100.00");
});

test("exchange settlement adjustments preserve the approved signed bounds", () => {
  assert.equal(
    validateExchangeSettlementAmount({
      amount: "90.50",
      priceDifference: "100.00",
      customerExchangeCharge: "10.50",
    }).toFixed(2),
    "90.50",
  );
  assert.equal(
    validateExchangeSettlementAmount({
      amount: "-15.00",
      priceDifference: "-20.00",
      customerExchangeCharge: "0.00",
    }).toFixed(2),
    "-15.00",
  );
  assert.throws(
    () => validateExchangeSettlementAmount({
      amount: "110.51",
      priceDifference: "100.00",
      customerExchangeCharge: "10.50",
    }),
    { code: "EXCHANGE_SETTLEMENT_OUT_OF_RANGE" },
  );
});

test("exchange settlement accounting allocates overrides without inventing revenue or reversing item value", () => {
  const reducedCollection = allocateExchangeSettlementOverride({
    itemPriceDifference: "100.00",
    customerExchangeCharge: "50.00",
    settlementAmount: "20.00",
  });
  assert.equal(reducedCollection.accountingProductDifference.toFixed(2), "0.00");
  assert.equal(reducedCollection.accountingExchangeCharge.toFixed(2), "20.00");

  const reducedDowngradeRefund = allocateExchangeSettlementOverride({
    itemPriceDifference: "-100.00",
    customerExchangeCharge: "50.00",
    settlementAmount: "-30.00",
  });
  assert.equal(reducedDowngradeRefund.accountingProductDifference.toFixed(2), "-80.00");
  assert.equal(reducedDowngradeRefund.accountingExchangeCharge.toFixed(2), "50.00");
});
