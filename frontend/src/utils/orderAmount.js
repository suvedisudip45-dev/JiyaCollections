export const roundOrderTotal = (value) => {
  const wholeAmount = Math.round(Number(value));
  const tens = Math.floor(wholeAmount / 10) * 10;
  const lastDigit = wholeAmount - tens;

  if (lastDigit <= 3) return tens;
  if (lastDigit <= 7) return tens + 5;
  return tens + 10;
};

const toMoneyCents = (value) => {
  if (value === null || value === undefined ||
    (typeof value === "string" && value.trim() === "")) return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
};

const firstMoneyCents = (...values) => {
  for (const value of values) {
    const cents = toMoneyCents(value);
    if (cents !== null) return cents;
  }
  return null;
};

const getReward = (order) => {
  const reward = order?.parsedReward || order?.rewardApplied;
  if (typeof reward !== "string") return reward || {};
  try {
    return JSON.parse(reward);
  } catch {
    return {};
  }
};

const getDiscountLabel = (source) => {
  if (source === "LOYALTY") return "Loyalty reward";
  if (source === "MARKETING_CARD") return "Marketing card discount";
  return "Reward discount";
};

const makeDiscountLine = (source, amountCents, key = source || "order-discount") => ({
  key,
  label: getDiscountLabel(source),
  amount: amountCents / 100,
});

const getOrderLineSubtotalCents = (items) => items.reduce((total, item) => {
  const lineTotal = toMoneyCents(item?.lineTotal);
  if (lineTotal !== null) return total + lineTotal;
  const unitPrice = firstMoneyCents(item?.purchasedUnitPrice, item?.price, item?.unitPrice) || 0;
  const quantity = Number(item?.quantity || 1);
  return total + Math.round(unitPrice * (Number.isFinite(quantity) ? quantity : 1));
}, 0);

const isOrderDiscountAmount = (amountCents) => Number.isInteger(amountCents) && amountCents > 0;
// Checkout rounds to whole NPR and then to the nearest five.
const MAX_ORDER_TOTAL_ROUNDING_CENTS = 350;

export const getOrderFinancialSummary = (order) => {
  const pricingSnapshot = order?.pricingSnapshot || {};
  const totals = pricingSnapshot.totals || {};
  const items = Array.isArray(order?.displayItems)
    ? order.displayItems
    : Array.isArray(order?.items)
      ? order.items
      : [];
  const snapshotSubtotalCents = toMoneyCents(totals.subtotal);
  const itemsSubtotalCents = items.length
    ? getOrderLineSubtotalCents(items)
    : snapshotSubtotalCents || 0;
  const deliveryFeeCents = firstMoneyCents(
    order?.deliveryFeeDecimal,
    order?.deliveryFee,
    totals.deliveryFee,
  ) || 0;
  const finalPayableCents = firstMoneyCents(
    order?.amountDecimal,
    order?.amount,
    totals.finalPayableTotal,
  ) || 0;
  const otherAdjustmentCents = toMoneyCents(totals.otherAdjustments) || 0;
  const preCommercialRoundingCents = toMoneyCents(totals.preCommercialRoundingTotal);
  const snapshotRoundingCents = toMoneyCents(totals.commercialRoundingAdjustment);
  const reward = getReward(order);
  const loyaltyDiscountCents = toMoneyCents(order?.loyaltyDiscount) || 0;
  const rewardDiscountCents = toMoneyCents(reward.discountAmount) || 0;
  const rewardSource = reward.source;
  const snapshotDiscountCents = firstMoneyCents(
    totals.orderDiscountTotal,
    totals.discountTotal,
  );
  const snapshotDiscountLines = Array.isArray(pricingSnapshot.adjustments)
    ? pricingSnapshot.adjustments
      .filter((adjustment) => adjustment?.kind === "DISCOUNT")
      .map((adjustment, index) => ({
        source: adjustment.source,
        sourceId: adjustment.sourceId,
        amountCents: toMoneyCents(adjustment.amount),
        key: `${adjustment.source || "discount"}-${adjustment.sourceId || index}`,
      }))
      .filter((adjustment) => isOrderDiscountAmount(adjustment.amountCents))
    : [];
  const snapshotAdjustmentTotalCents = snapshotDiscountLines.reduce(
    (total, adjustment) => total + adjustment.amountCents,
    0,
  );
  const exactDiscountCents = preCommercialRoundingCents === null
    ? null
    : itemsSubtotalCents + deliveryFeeCents + otherAdjustmentCents - preCommercialRoundingCents;

  let discountTotalCents = 0;
  let discountLines = [];

  if (exactDiscountCents !== null) {
    discountTotalCents = Math.max(0, exactDiscountCents);
    if (isOrderDiscountAmount(discountTotalCents)) {
      if (snapshotAdjustmentTotalCents === discountTotalCents) {
        discountLines = snapshotDiscountLines.map((adjustment) => ({
          key: adjustment.key,
          label: getDiscountLabel(adjustment.source),
          amount: adjustment.amountCents / 100,
        }));
      } else if (rewardSource === "MARKETING_CARD" &&
        loyaltyDiscountCents + rewardDiscountCents === discountTotalCents) {
        if (loyaltyDiscountCents > 0) {
          discountLines.push(makeDiscountLine("LOYALTY", loyaltyDiscountCents));
        }
        if (rewardDiscountCents > 0) {
          discountLines.push(makeDiscountLine("MARKETING_CARD", rewardDiscountCents));
        }
      } else if (loyaltyDiscountCents === discountTotalCents) {
        discountLines = [makeDiscountLine("LOYALTY", discountTotalCents)];
      } else if (rewardDiscountCents === discountTotalCents) {
        discountLines = [makeDiscountLine(rewardSource, discountTotalCents)];
      } else {
        discountLines = [makeDiscountLine("ORDER_DISCOUNT", discountTotalCents)];
      }
    }
  } else {
    const candidates = [];
    const addCandidate = (amountCents, lines) => {
      if (!isOrderDiscountAmount(amountCents) ||
        candidates.some((candidate) => candidate.amountCents === amountCents)) return;
      candidates.push({ amountCents, lines });
    };
    if (snapshotAdjustmentTotalCents > 0) {
      addCandidate(snapshotAdjustmentTotalCents, snapshotDiscountLines.map((adjustment) => ({
        key: adjustment.key,
        label: getDiscountLabel(adjustment.source),
        amount: adjustment.amountCents / 100,
      })));
    }
    addCandidate(snapshotDiscountCents, []);
    if (rewardSource === "MARKETING_CARD") {
      addCandidate(loyaltyDiscountCents + rewardDiscountCents, [
        ...(loyaltyDiscountCents > 0 ? [makeDiscountLine("LOYALTY", loyaltyDiscountCents)] : []),
        ...(rewardDiscountCents > 0 ? [makeDiscountLine("MARKETING_CARD", rewardDiscountCents)] : []),
      ]);
    }
    if (rewardSource === "LOYALTY") {
      addCandidate(Math.max(loyaltyDiscountCents, rewardDiscountCents), [
        makeDiscountLine("LOYALTY", Math.max(loyaltyDiscountCents, rewardDiscountCents)),
      ]);
    }
    addCandidate(loyaltyDiscountCents, [makeDiscountLine("LOYALTY", loyaltyDiscountCents)]);
    addCandidate(rewardDiscountCents, [makeDiscountLine(rewardSource, rewardDiscountCents)]);
    addCandidate(loyaltyDiscountCents + rewardDiscountCents, [
      ...(loyaltyDiscountCents > 0 ? [makeDiscountLine("LOYALTY", loyaltyDiscountCents)] : []),
      ...(rewardDiscountCents > 0 ? [makeDiscountLine(rewardSource, rewardDiscountCents)] : []),
    ]);
    addCandidate(Math.max(loyaltyDiscountCents, rewardDiscountCents), [
      makeDiscountLine(loyaltyDiscountCents >= rewardDiscountCents ? "LOYALTY" : rewardSource,
        Math.max(loyaltyDiscountCents, rewardDiscountCents)),
    ]);

    const hasSnapshotRounding = snapshotRoundingCents !== null;
    const matchesAcceptedTotal = ({ amountCents }) => {
      const beforeRounding = itemsSubtotalCents + deliveryFeeCents + otherAdjustmentCents - amountCents;
      if (hasSnapshotRounding) {
        return beforeRounding + snapshotRoundingCents === finalPayableCents;
      }
      return toMoneyCents(roundOrderTotal(beforeRounding / 100)) === finalPayableCents;
    };
    const matchingCandidates = candidates.filter(matchesAcceptedTotal);

    if (matchingCandidates.length === 1) {
      const [matchedCandidate] = matchingCandidates;
      discountTotalCents = matchedCandidate.amountCents;
      discountLines = matchedCandidate.lines.length
        ? matchedCandidate.lines
        : [makeDiscountLine(rewardSource || (loyaltyDiscountCents > 0 ? "LOYALTY" : null), discountTotalCents)];
    } else {
      const netReductionCents = itemsSubtotalCents + deliveryFeeCents +
        otherAdjustmentCents - finalPayableCents;
      if (netReductionCents > MAX_ORDER_TOTAL_ROUNDING_CENTS) {
        discountTotalCents = netReductionCents;
        discountLines = [{
          key: "unclassified-order-adjustment",
          label: "Discount / rounding adjustment",
          amount: netReductionCents / 100,
        }];
      }
    }
  }

  const roundingAdjustmentCents = finalPayableCents -
    (itemsSubtotalCents + deliveryFeeCents + otherAdjustmentCents - discountTotalCents);
  const hasUnclassifiedCharge = exactDiscountCents === null &&
    discountTotalCents === 0 &&
    roundingAdjustmentCents > MAX_ORDER_TOTAL_ROUNDING_CENTS;

  return {
    itemsSubtotal: itemsSubtotalCents / 100,
    deliveryFee: deliveryFeeCents / 100,
    discountLines,
    otherAdjustment: otherAdjustmentCents / 100,
    roundingAdjustment: hasUnclassifiedCharge ? 0 : roundingAdjustmentCents / 100,
    unclassifiedCharge: hasUnclassifiedCharge ? roundingAdjustmentCents / 100 : 0,
    finalPayable: finalPayableCents / 100,
  };
};
