export const REWARD_PRODUCT_TIERS = Object.freeze(["ALL", "S", "A", "B"]);

export const normalizeRewardProductTier = (value) => {
  const tier = String(value ?? "ALL").trim().toUpperCase() || "ALL";
  if (!REWARD_PRODUCT_TIERS.includes(tier)) {
    return { valid: false, tier: "ALL", message: "Reward product tier must be All, S, A, or B." };
  }
  return { valid: true, tier };
};

export const rewardProductTierMatches = (productTier, rewardProductTier = "ALL") => (
  rewardProductTier === "ALL" ||
  String(productTier || "").trim().toUpperCase() === rewardProductTier
);

export const getRewardProductTierItems = (items, rewardProductTier) => (
  (Array.isArray(items) ? items : []).filter((item) => (
    rewardProductTierMatches(item?.productTier, rewardProductTier)
  ))
);
