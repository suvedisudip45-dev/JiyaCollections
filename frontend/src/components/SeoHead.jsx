/* eslint-disable react/prop-types */
import { useContext, useEffect } from "react";
import { ShopContext } from "../context/ShopContext";
import { DEFAULT_STORE_NAME, getStorefrontName } from "../constants/storefrontContent";
import { cleanSeoText, getAbsoluteSiteUrl } from "../utils/seo";

const upsertMeta = (attribute, key, content) => {
  const selector = `meta[${attribute}="${key}"]`;
  let element = document.head.querySelector(selector);
  if (!content) {
    element?.remove();
    return;
  }
  if (!element) {
    element = document.createElement("meta");
    element.setAttribute(attribute, key);
    document.head.appendChild(element);
  }
  element.setAttribute("content", content);
};

const SeoHead = ({
  title,
  description,
  path,
  image = "",
  noindex = false,
  pageType = "website",
  structuredData = null,
}) => {
  const storefrontContent = useContext(ShopContext)?.storefrontContent;
  const storeName = getStorefrontName(storefrontContent);
  const legacyStoreNames = [DEFAULT_STORE_NAME, "Haven", "Aashrit Corner", "Aama Clothings Inc."];
  const escapedStoreNames = legacyStoreNames
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const replaceLegacyStoreName = (value) => (
    typeof value === "string"
      ? value.replace(new RegExp(escapedStoreNames, "gi"), () => storeName)
      : value
  );
  const resolvedTitle = replaceLegacyStoreName(title);
  const resolvedDescription = cleanSeoText(replaceLegacyStoreName(description), 320);
  const structuredDataJson = structuredData
    ? replaceLegacyStoreName(JSON.stringify(structuredData)).replace(/</g, "\\u003c")
    : "";

  useEffect(() => {
    const canonicalUrl = getAbsoluteSiteUrl(
      path || `${window.location.pathname}${window.location.search}`
    );
    const imageUrl = image ? getAbsoluteSiteUrl(image) : "";

    document.title = resolvedTitle;
    upsertMeta("name", "description", resolvedDescription);
    upsertMeta(
      "name",
      "robots",
      noindex ? "noindex,nofollow" : "index,follow,max-image-preview:large"
    );
    upsertMeta("property", "og:type", pageType);
    upsertMeta("property", "og:site_name", storeName);
    upsertMeta("property", "og:locale", "en_NP");
    upsertMeta("property", "og:title", resolvedTitle);
    upsertMeta("property", "og:description", resolvedDescription);
    upsertMeta("property", "og:url", canonicalUrl);
    upsertMeta("property", "og:image", imageUrl);
    upsertMeta("name", "twitter:card", imageUrl ? "summary_large_image" : "summary");
    upsertMeta("name", "twitter:title", resolvedTitle);
    upsertMeta("name", "twitter:description", resolvedDescription);
    upsertMeta("name", "twitter:image", imageUrl);

    let canonical = document.head.querySelector('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement("link");
      canonical.rel = "canonical";
      document.head.appendChild(canonical);
    }
    canonical.href = canonicalUrl;

    let structuredDataElement = document.getElementById("storefront-structured-data");
    if (structuredDataJson) {
      if (!structuredDataElement) {
        structuredDataElement = document.createElement("script");
        structuredDataElement.id = "storefront-structured-data";
        structuredDataElement.type = "application/ld+json";
        document.head.appendChild(structuredDataElement);
      }
      structuredDataElement.textContent = structuredDataJson;
    } else {
      structuredDataElement?.remove();
    }
  }, [image, noindex, pageType, path, resolvedDescription, resolvedTitle, storeName, structuredDataJson]);

  return null;
};

export default SeoHead;
