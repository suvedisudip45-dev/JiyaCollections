import { allocatePricingAmount, effectiveOrderPricingSnapshot } from "./checkoutPricingService.js";
import {
  accountingDecimal,
  addDecimals,
  quantizeCurrencyAmount,
  serializeAccountingDecimal,
  subtractDecimals,
} from "./accountingDecimal.js";
import { normalizeRewardProductTier, rewardProductTierMatches } from "../utils/rewardProductTier.js";

const REWARD_DISCOUNT_SOURCES = new Set(["LOYALTY", "MARKETING_CARD", "REWARD"]);

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const parseObject = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const fail = (message, code) => Object.assign(new Error(message), { code, statusCode: 409 });
const getRewardTier = (value) => {
  const normalized = normalizeRewardProductTier(value ?? "ALL");
  if (!normalized.valid) {
    throw fail("The saved reward product tier is invalid; reconcile the order before processing its return or exchange.", "ORDER_REWARD_TIER_INVALID");
  }
  return normalized.tier;
};

const getLineTotal = (item) => {
  const storedLineTotal = item?._pricingDecimal?.lineTotal ?? item?.lineTotal;
  if (storedLineTotal !== undefined && storedLineTotal !== null && storedLineTotal !== "") {
    return accountingDecimal(String(storedLineTotal), "Accepted order line total");
  }
  const quantity = accountingDecimal(String(item?.quantity ?? 1), "Order line quantity");
  const unitPrice = accountingDecimal(
    String(item?.purchasedUnitPrice ?? item?.price ?? 0),
    "Accepted order unit price",
  );
  return quantizeCurrencyAmount(quantity.mul(unitPrice), "NPR");
};

const getLineQuantity = (item) => accountingDecimal(String(item?.quantity ?? 1), "Order line quantity");

const normalizeDiscounts = (discounts) => discounts.map((discount) => {
  const amount = quantizeCurrencyAmount(
    accountingDecimal(String(discount.amount ?? 0), "Order discount allocation"),
    "NPR",
  );
  const source = String(discount.source || "UNCLASSIFIED_ORDER_DISCOUNT").trim().toUpperCase();
  if (amount.isNegative()) throw fail("Order discount allocations cannot be negative.", "ORDER_DISCOUNT_ALLOCATION_INVALID");
  return {
    source,
    amount,
    ...(discount.sourceId ? { sourceId: String(discount.sourceId) } : {}),
    ...(discount.productTier ? { productTier: getRewardTier(discount.productTier) } : {}),
  };
});

export const allocateOrderLineAdjustments = ({
  items,
  discounts = [],
  rewardProductTier = "ALL",
  commercialRoundingAdjustment = "0",
}) => {
  if (!Array.isArray(items) || items.length === 0) {
    if (discounts.some((discount) => !accountingDecimal(String(discount.amount ?? 0)).isZero()) ||
      !accountingDecimal(String(commercialRoundingAdjustment)).isZero()) {
      throw fail("Order adjustments cannot be allocated without merchandise lines.", "ORDER_LINE_ALLOCATION_MISSING");
    }
    return [];
  }

  const lineTotals = items.map(getLineTotal);
  const allocations = items.map(() => []);
  const normalizedDiscounts = normalizeDiscounts(discounts);
  const defaultRewardTier = getRewardTier(rewardProductTier);

  for (const discount of normalizedDiscounts) {
    if (discount.amount.isZero()) continue;
    const tier = discount.productTier || defaultRewardTier;
    const eligibleIndexes = items.reduce((indexes, item, index) => {
      const sourceTier = REWARD_DISCOUNT_SOURCES.has(discount.source) ? tier : "ALL";
      if (rewardProductTierMatches(item?.productTier, sourceTier)) indexes.push(index);
      return indexes;
    }, []);
    if (!eligibleIndexes.length) {
      throw fail("A positive order discount has no eligible merchandise line.", "ORDER_DISCOUNT_ALLOCATION_MISSING");
    }
    const eligibleSubtotal = addDecimals(...eligibleIndexes.map((index) => lineTotals[index]));
    if (discount.amount.greaterThan(eligibleSubtotal)) {
      throw fail("An order discount exceeds its eligible merchandise lines.", "ORDER_DISCOUNT_ALLOCATION_EXCEEDS_SUBTOTAL");
    }
    const split = allocatePricingAmount(
      discount.amount.toString(),
      eligibleIndexes.map((index) => lineTotals[index].toString()),
    );
    eligibleIndexes.forEach((lineIndex, allocationIndex) => {
      const amount = accountingDecimal(split[allocationIndex].toString());
      if (amount.isZero()) return;
      allocations[lineIndex].push({
        source: discount.source,
        ...(discount.sourceId ? { sourceId: discount.sourceId } : {}),
        amount: serializeAccountingDecimal(amount),
      });
    });
  }

  const roundingAdjustment = quantizeCurrencyAmount(
    accountingDecimal(String(commercialRoundingAdjustment), "Commercial rounding adjustment"),
    "NPR",
  );
  const roundingAllocations = roundingAdjustment.isZero()
    ? items.map(() => accountingDecimal("0"))
    : allocatePricingAmount(
        roundingAdjustment.toString(),
        lineTotals.map((amount) => amount.toString()),
      ).map((amount) => accountingDecimal(amount.toString()));

  return items.map((item, index) => {
    const lineDiscount = addDecimals(...allocations[index].map((allocation) => allocation.amount));
    const netLineTotal = addDecimals(
      subtractDecimals(lineTotals[index], lineDiscount),
      roundingAllocations[index],
    );
    if (netLineTotal.isNegative()) {
      throw fail("Order adjustments reduce a merchandise line below zero.", "ORDER_LINE_ALLOCATION_NEGATIVE");
    }
    return {
      ...item,
      orderDiscountAllocations: allocations[index],
      commercialRoundingAllocation: serializeAccountingDecimal(roundingAllocations[index]),
      returnableNetLineTotal: serializeAccountingDecimal(netLineTotal),
    };
  });
};

const legacyRewardDiscountAmount = (order, rewardApplied) => {
  const rewardAmount = quantizeCurrencyAmount(
    accountingDecimal(String(rewardApplied.discountAmount ?? 0), "Applied reward discount"),
    "NPR",
  );
  const loyaltyDiscount = quantizeCurrencyAmount(
    accountingDecimal(String(order?.loyaltyDiscount ?? 0), "Legacy loyalty discount"),
    "NPR",
  );
  return rewardAmount.greaterThan(loyaltyDiscount) ? rewardAmount : loyaltyDiscount;
};

const orderDiscountsFromSnapshot = (snapshot, order, rewardApplied) => {
  if (snapshot.version === 3 && Array.isArray(snapshot.adjustments)) {
    return snapshot.adjustments
      .filter((adjustment) => String(adjustment.kind || "").toUpperCase() === "DISCOUNT")
      .map((adjustment) => ({
        source: adjustment.source,
        sourceId: adjustment.sourceId,
        amount: adjustment.amount,
      }));
  }

  const totalDiscount = quantizeCurrencyAmount(
    accountingDecimal(String(snapshot.totals.discountTotal ?? 0), "Snapshot order discounts"),
    "NPR",
  );
  if (totalDiscount.isZero()) return [];
  const rewardAmount = legacyRewardDiscountAmount(order, rewardApplied);
  const discounts = [];
  if (rewardAmount.greaterThan(0)) {
    const amount = rewardAmount.greaterThan(totalDiscount) ? totalDiscount : rewardAmount;
    discounts.push({
      source: rewardApplied.source || "REWARD",
      sourceId: rewardApplied.benefitId || rewardApplied.campaignId,
      amount: amount.toString(),
    });
  }
  const classifiedTotal = addDecimals(...discounts.map((discount) => discount.amount));
  const remainder = subtractDecimals(totalDiscount, classifiedTotal);
  if (remainder.greaterThan(0)) {
    discounts.push({ source: "UNCLASSIFIED_ORDER_DISCOUNT", amount: remainder.toString() });
  }
  return discounts;
};

const isLineSnapshotAligned = (items, lines) => items.length === lines.length && items.every((item, index) => {
  const line = lines[index];
  const productId = String(item?.productId || item?._id || item?.id || "");
  const size = String(item?.size || "");
  const color = String(item?.color || "");
  const quantity = getLineQuantity(item);
  return productId === String(line.productId || "") &&
    size === String(line.variant?.size || "") &&
    color === String(line.variant?.color || "") &&
    quantity.equals(accountingDecimal(String(line.quantity ?? line.quantityMeasure?.value ?? 0)));
});

export const resolveOrderLineFinancialValues = (order) => {
  const items = parseArray(order?.items);
  if (!items.length) return [];

  const rewardApplied = parseObject(order?.rewardApplied);
  const snapshot = effectiveOrderPricingSnapshot(order);
  const rawPricingSource = parseObject(order?.locationPricingSnapshot ?? order?.pricingSnapshot);
  const rawPricingSnapshot = rawPricingSource.pricingSnapshot || rawPricingSource;
  if (Number(rawPricingSnapshot.version) === 3 && !snapshot) {
    throw fail(
      "The saved order pricing snapshot is invalid; reconcile its financial values before returning or exchanging items.",
      "ORDER_PRICING_SNAPSHOT_INVALID",
    );
  }
  if (snapshot) {
    if (!isLineSnapshotAligned(items, snapshot.lines)) {
      const hasAdjustments = snapshot.version === 3
        ? !accountingDecimal(String(snapshot.totals.orderDiscountTotal ?? 0)).isZero() ||
          !accountingDecimal(String(snapshot.totals.commercialRoundingAdjustment ?? 0)).isZero()
        : !accountingDecimal(String(snapshot.totals.discountTotal ?? 0)).isZero() ||
          !subtractDecimals(
            snapshot.totals.finalPayableTotal,
            snapshot.totals.preCommercialRoundingTotal,
          ).isZero();
      if (hasAdjustments) {
        throw fail(
          "The saved order lines no longer match their accepted pricing snapshot; reconcile before returning or exchanging items.",
          "ORDER_LINE_PRICING_SNAPSHOT_MISMATCH",
        );
      }
    } else {
      const snapshotLines = snapshot.lines.map((line, index) => ({
        ...items[index],
        _pricingDecimal: {
          ...(items[index]?._pricingDecimal || {}),
          lineTotal: String(line.acceptedLineTotal ?? line.lineTotal),
        },
      }));
      const roundingAdjustment = snapshot.version === 3
        ? snapshot.totals.commercialRoundingAdjustment
        : subtractDecimals(
          snapshot.totals.finalPayableTotal,
          snapshot.totals.preCommercialRoundingTotal,
        ).toString();
      return allocateOrderLineAdjustments({
        items: snapshotLines,
        discounts: orderDiscountsFromSnapshot(snapshot, order, rewardApplied),
        rewardProductTier: getRewardTier(rewardApplied.productTier || "ALL"),
        commercialRoundingAdjustment: roundingAdjustment,
      });
    }
  }

  const rewardAmount = legacyRewardDiscountAmount(order, rewardApplied);
  const discounts = rewardAmount.greaterThan(0)
    ? [{
        source: rewardApplied.source || "REWARD",
        sourceId: rewardApplied.benefitId || rewardApplied.campaignId,
        amount: rewardAmount.toString(),
      }]
    : [];
  return allocateOrderLineAdjustments({
    items,
    discounts,
    rewardProductTier: getRewardTier(rewardApplied.productTier || "ALL"),
  });
};

export const allocateLineValueForQuantity = ({
  lineTotal,
  lineQuantity,
  offsetQuantity = 0,
  quantity,
}) => {
  const total = quantizeCurrencyAmount(accountingDecimal(String(lineTotal), "Returnable line value"), "NPR");
  const totalQuantity = accountingDecimal(String(lineQuantity), "Purchased line quantity");
  const offset = accountingDecimal(String(offsetQuantity), "Previously claimed quantity");
  const requested = accountingDecimal(String(quantity), "Requested quantity");
  if (
    total.isNegative() ||
    !totalQuantity.isInteger() || !totalQuantity.greaterThan(0) ||
    !offset.isInteger() || offset.isNegative() ||
    !requested.isInteger() || !requested.greaterThan(0) ||
    addDecimals(offset, requested).greaterThan(totalQuantity)
  ) {
    throw fail("Return quantities or returnable line value are invalid.", "ORDER_LINE_RETURN_VALUE_INVALID");
  }

  const totalCents = total.mul(100);
  const baseCentsPerUnit = totalCents.dividedToIntegerBy(totalQuantity);
  const residualCents = totalCents.minus(baseCentsPerUnit.mul(totalQuantity));
  const cumulativeValue = (units) => {
    const remainderUnits = units.greaterThan(residualCents) ? residualCents : units;
    return baseCentsPerUnit.mul(units).plus(remainderUnits);
  };
  const cents = cumulativeValue(addDecimals(offset, requested)).minus(cumulativeValue(offset));
  return quantizeCurrencyAmount(cents.dividedBy(100), "NPR");
};
