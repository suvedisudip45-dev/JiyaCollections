import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { effectiveOrderPricingSnapshot, pricingSnapshotAmounts } from "./checkoutPricingService.js";

const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const fail = (message, code = "INVALID_DELIVERY_ITEMS") =>
  Object.assign(new Error(message), { statusCode: 400, code });
const decimal = (value) => new Prisma.Decimal(String(value ?? 0));
const cents = (value) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const skuKey = ({ productId, size, color }) =>
  `${productId}|${normalizeSkuKey(size)}|${normalizeSkuKey(color)}`;
const parseItems = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export const normalizeDeliveredItems = (items) => {
  if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
    throw fail("Select at least one item and quantity to confirm this delivery.");
  }
  const quantities = new Map();
  for (const item of items) {
    const productId = String(item?.productId || item?._id || item?.id || "").trim();
    const quantity = Number(item?.quantity);
    if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("Each delivered item needs a product and a positive whole-number quantity.");
    }
    const normalized = {
      productId,
      size: String(item?.size || "Standard").trim(),
      color: String(item?.color || "Standard").trim(),
      quantity,
    };
    const key = skuKey(normalized);
    const total = (quantities.get(key)?.quantity || 0) + quantity;
    if (!Number.isSafeInteger(total)) throw fail("Delivered item quantity is too large.");
    quantities.set(key, { ...normalized, quantity: total });
  }
  return [...quantities.values()];
};

export const hashDistributorDeliveryAttemptRequest = ({
  deliveredItems,
  collectionAmount,
  paymentMethod,
} = {}) => crypto.createHash("sha256").update(JSON.stringify({
  deliveredItems: normalizeDeliveredItems(deliveredItems),
  collectionAmount: collectionAmount == null ? null : String(collectionAmount),
  paymentMethod: String(paymentMethod || "CASH").trim().toUpperCase(),
})).digest("hex");

const itemQuantityMap = (items) => {
  const quantities = new Map();
  for (const item of items) {
    const normalized = {
      productId: String(item?.productId || item?._id || item?.id || "").trim(),
      size: String(item?.size || "Standard").trim(),
      color: String(item?.color || "Standard").trim(),
    };
    const quantity = Number(item?.quantity ?? item?.qty);
    if (!normalized.productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("The accepted order contains invalid item quantities.", "ORDER_ITEMS_INVALID");
    }
    const key = skuKey(normalized);
    quantities.set(key, (quantities.get(key) || 0) + quantity);
  }
  return quantities;
};

const getOrderTotals = (order) => {
  const pricingSnapshot = effectiveOrderPricingSnapshot(order);
  const snapshotTotals = pricingSnapshot?.totals;
  const deliveryFee = decimal(snapshotTotals?.deliveryFee ?? order.deliveryFee ?? 0);
  const finalTotal = pricingSnapshot
    ? decimal(snapshotTotals.finalPayableTotal)
    : decimal(pricingSnapshotAmounts(order).finalPayableTotal).plus(deliveryFee);
  const merchandiseTotal = finalTotal.minus(deliveryFee);
  if (!finalTotal.isFinite() || finalTotal.isNegative() || !deliveryFee.isFinite() ||
    deliveryFee.isNegative() || merchandiseTotal.isNegative()) {
    throw fail("Accepted order pricing cannot be allocated to delivery attempts.", "ORDER_PRICING_INVALID");
  }
  return { pricingSnapshot, finalTotal: cents(finalTotal), deliveryFee: cents(deliveryFee), merchandiseTotal: cents(merchandiseTotal) };
};

const getSkuWeights = (order, orderedItems, pricingSnapshot, merchandiseTotal) => {
  const weights = new Map();
  const snapshotLines = Array.isArray(pricingSnapshot?.lines) ? pricingSnapshot.lines : [];
  if (snapshotLines.length) {
    for (const line of snapshotLines) {
      const key = skuKey({
        productId: line.productId,
        size: line.variant?.size,
        color: line.variant?.color,
      });
      weights.set(key, (weights.get(key) || new Prisma.Decimal(0)).plus(decimal(line.acceptedLineTotal)));
    }
  } else {
    for (const item of orderedItems) {
      const productId = String(item.productId || item._id || item.id || "");
      const key = skuKey({ productId, size: item.size, color: item.color });
      const quantity = Number(item.quantity ?? item.qty);
      const unitPrice = item.purchasedUnitPrice ?? item.price ?? item.calculatedPrice ?? item.sellingPrice;
      if (unitPrice === undefined || unitPrice === null || !decimal(unitPrice).isFinite() ||
        decimal(unitPrice).isNegative()) {
        if (orderedItems.length !== 1) {
          throw fail("This order is missing line-level accepted pricing required for partial billing.", "ORDER_PRICING_UNAVAILABLE");
        }
        weights.set(key, merchandiseTotal);
        continue;
      }
      const discount = decimal(item.discountAmount ?? item.discount ?? 0);
      const gross = decimal(unitPrice).mul(quantity).minus(discount);
      const weight = gross.isNegative() ? new Prisma.Decimal(0) : gross;
      weights.set(key, (weights.get(key) || new Prisma.Decimal(0)).plus(weight));
    }
  }
  if (weights.size !== orderedItems.length) {
    const expectedKeys = new Set(orderedItems.map((item) =>
      skuKey({ productId: item.productId || item._id || item.id, size: item.size, color: item.color })));
    if ([...expectedKeys].some((key) => !weights.has(key))) {
      throw fail("Accepted pricing does not match the order's product and variant lines.", "ORDER_PRICING_UNAVAILABLE");
    }
  }
  const totalWeight = [...weights.values()].reduce((sum, amount) => sum.plus(amount), new Prisma.Decimal(0));
  if (!totalWeight.greaterThan(0)) {
    if (weights.size !== 1) {
      throw fail("Partial billing requires a positive accepted price for every order line.", "ORDER_PRICING_UNAVAILABLE");
    }
    return new Map([[weights.keys().next().value, merchandiseTotal]]);
  }
  const result = new Map();
  const entries = [...weights.entries()];
  let allocated = new Prisma.Decimal(0);
  entries.forEach(([key, weight], index) => {
    const amount = index === entries.length - 1
      ? merchandiseTotal.minus(allocated)
      : cents(merchandiseTotal.mul(weight).div(totalWeight));
    result.set(key, amount);
    allocated = allocated.plus(amount);
  });
  return result;
};

const previousQuantities = (attempts) => {
  const quantities = new Map();
  for (const attempt of attempts || []) {
    for (const item of normalizeDeliveredItems(attempt.deliveredItems)) {
      const key = skuKey(item);
      quantities.set(key, (quantities.get(key) || 0) + item.quantity);
    }
  }
  return quantities;
};

export const quoteDistributorDeliveryAttempt = ({
  order,
  deliveredItems,
  attempts = [],
} = {}) => {
  const acceptedItems = parseItems(order?.items);
  if (!acceptedItems.length) throw fail("The accepted order has no fulfillable item lines.", "ORDER_ITEMS_INVALID");
  const requested = normalizeDeliveredItems(deliveredItems);
  const orderedQuantities = itemQuantityMap(acceptedItems);
  const completedQuantities = previousQuantities(attempts);
  const thisAttemptQuantities = new Map(requested.map((item) => [skuKey(item), item.quantity]));
  for (const [key, quantity] of thisAttemptQuantities) {
    const ordered = orderedQuantities.get(key);
    const completed = completedQuantities.get(key) || 0;
    if (ordered === undefined || quantity > ordered - completed) {
      throw fail("Delivered quantity exceeds the remaining accepted quantity for a product or variant.");
    }
  }
  const totalOrdered = [...orderedQuantities.values()].reduce((sum, quantity) => sum + quantity, 0);
  const totalPreviouslyDelivered = [...completedQuantities.values()].reduce((sum, quantity) => sum + quantity, 0);
  const deliveredThisAttempt = requested.reduce((sum, item) => sum + item.quantity, 0);
  if (!Number.isSafeInteger(totalOrdered) || totalPreviouslyDelivered + deliveredThisAttempt > totalOrdered) {
    throw fail("Delivered quantities exceed the remaining order quantity.");
  }

  const { pricingSnapshot, deliveryFee, merchandiseTotal } = getOrderTotals(order);
  const merchandiseBySku = getSkuWeights(order, acceptedItems, pricingSnapshot, merchandiseTotal);
  const merchandiseAmount = requested.reduce((sum, item) => {
    const key = skuKey(item);
    const orderedQuantity = orderedQuantities.get(key);
    const previousQuantity = completedQuantities.get(key) || 0;
    const totalLineValue = merchandiseBySku.get(key);
    const cumulativeTarget = previousQuantity + item.quantity === orderedQuantity
      ? totalLineValue.minus(totalLineValue.mul(previousQuantity).div(orderedQuantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP))
      : totalLineValue.mul(previousQuantity + item.quantity).div(orderedQuantity)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .minus(totalLineValue.mul(previousQuantity).div(orderedQuantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP));
    return sum.plus(cumulativeTarget);
  }, new Prisma.Decimal(0));

  const feeAlreadyAllocated = deliveryFee.mul(totalPreviouslyDelivered).div(totalOrdered)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const feeCumulativeTarget = totalPreviouslyDelivered + deliveredThisAttempt === totalOrdered
    ? deliveryFee
    : deliveryFee.mul(totalPreviouslyDelivered + deliveredThisAttempt).div(totalOrdered)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const deliveryFeeAmount = feeCumulativeTarget.minus(feeAlreadyAllocated);
  const complete = totalPreviouslyDelivered + deliveredThisAttempt === totalOrdered;
  return {
    deliveredItems: requested,
    deliveredQuantity: deliveredThisAttempt,
    complete,
    merchandiseAmount: cents(merchandiseAmount),
    deliveryFeeAmount: cents(deliveryFeeAmount),
    totalAmount: cents(merchandiseAmount.plus(deliveryFeeAmount)),
  };
};
