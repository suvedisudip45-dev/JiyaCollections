/* eslint-disable react/prop-types */
import { useEffect } from "react";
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
  const structuredDataJson = structuredData
    ? JSON.stringify(structuredData).replace(/</g, "\\u003c")
    : "";

  useEffect(() => {
    const canonicalUrl = getAbsoluteSiteUrl(
      path || `${window.location.pathname}${window.location.search}`
    );
    const normalizedDescription = cleanSeoText(description, 320);
    const imageUrl = image ? getAbsoluteSiteUrl(image) : "";

    document.title = title;
    upsertMeta("name", "description", normalizedDescription);
    upsertMeta(
      "name",
      "robots",
      noindex ? "noindex,nofollow" : "index,follow,max-image-preview:large"
    );
    upsertMeta("property", "og:type", pageType);
    upsertMeta("property", "og:site_name", "Aashrit Corner");
    upsertMeta("property", "og:locale", "en_NP");
    upsertMeta("property", "og:title", title);
    upsertMeta("property", "og:description", normalizedDescription);
    upsertMeta("property", "og:url", canonicalUrl);
    upsertMeta("property", "og:image", imageUrl);
    upsertMeta("name", "twitter:card", imageUrl ? "summary_large_image" : "summary");
    upsertMeta("name", "twitter:title", title);
    upsertMeta("name", "twitter:description", normalizedDescription);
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
  }, [description, image, noindex, pageType, path, structuredDataJson, title]);

  return null;
};

export default SeoHead;
