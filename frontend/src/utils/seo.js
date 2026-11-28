const getSiteOrigin = () => {
  const configuredUrl = import.meta.env.VITE_SITE_URL?.trim();
  return configuredUrl ? new URL(configuredUrl).origin : window.location.origin;
};

export const getAbsoluteSiteUrl = (path = "/") =>
  new URL(path, `${getSiteOrigin()}/`).href;

export const cleanSeoText = (value, maxLength = 160) => {
  const plainText = String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();

  if (plainText.length <= maxLength) return plainText;
  return `${plainText.slice(0, maxLength - 1).trimEnd()}…`;
};
