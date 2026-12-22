export const getMarketingCardExpiry = (...values) => {
  const dates = values
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((date) => Number.isFinite(date.getTime()));

  return dates.length
    ? new Date(Math.min(...dates.map((date) => date.getTime())))
    : null;
};

export const formatMarketingCardExpiry = (date) => new Date(date).toLocaleString();

export const formatMarketingCardTimeLeft = (date, now = Date.now()) => {
  const expiry = date instanceof Date ? date : new Date(date);
  const expiryTime = expiry.getTime();
  if (!Number.isFinite(expiryTime)) return "Expiry unavailable";

  const remainingMinutes = Math.ceil((expiryTime - now) / 60_000);
  if (remainingMinutes <= 0) return "Expired";

  const days = Math.floor(remainingMinutes / (24 * 60));
  const hours = Math.floor((remainingMinutes % (24 * 60)) / 60);
  const minutes = remainingMinutes % 60;

  if (days > 0) return `${days}d ${hours}h left`;
  if (hours > 0) return `${hours}h ${minutes}m left`;
  return `${minutes}m left`;
};
