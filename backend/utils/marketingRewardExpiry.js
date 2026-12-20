const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const MAX_VALIDITY_DAYS = 2_147_483_647;

export const normalizeRewardValidityDays = (value) => {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return null;
  if (!["number", "string"].includes(typeof value)) {
    throw new Error("Reward validity must be a positive whole number of days, or blank for no expiry.");
  }

  const days = Number(value);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_VALIDITY_DAYS) {
    throw new Error("Reward validity must be a positive whole number of days, or blank for no expiry.");
  }
  return days;
};

export const getRewardExpiresAt = (claimedAt, validityDays) => {
  const days = normalizeRewardValidityDays(validityDays);
  if (days === null) return null;

  const claimedAtTime = new Date(claimedAt).getTime();
  const expiryTime = claimedAtTime + days * DAY_IN_MILLISECONDS;
  const expiresAt = new Date(expiryTime);
  if (!Number.isFinite(claimedAtTime) || !Number.isFinite(expiryTime) || !Number.isFinite(expiresAt.getTime())) {
    throw new Error("Unable to calculate the reward expiration timestamp.");
  }
  return expiresAt;
};

export const isMarketingBenefitClaimable = (benefit, now = new Date()) => Boolean(
  benefit &&
  benefit.status === "ACTIVE" &&
  (!benefit.startsAt || new Date(benefit.startsAt) <= now) &&
  (!benefit.legacyExpiresAt || new Date(benefit.legacyExpiresAt) >= now)
);
