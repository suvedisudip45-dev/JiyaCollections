export const getAudienceTargets = (categories) => {
  const targets = [];
  const seen = new Set();
  categories.forEach((category) => {
    const normalized = String(category || "").trim().toLowerCase();
    const key = ["men", "man"].includes(normalized)
      ? "men"
      : ["women", "woman"].includes(normalized)
        ? "women"
        : "";
    if (!key || seen.has(key)) return;
    seen.add(key);
    targets.push({ key, label: key === "men" ? "Shop Men" : "Shop Women" });
  });
  return targets;
};

export const buildCategoryImagePayload = (categories, selections, resolveImage = (value) => value) => {
  const payload = {};
  getAudienceTargets(categories).forEach(({ key }) => {
    const selection = selections?.[key] || {};
    const cover = selection.cover ? resolveImage(selection.cover) : "";
    const hover = selection.hover ? resolveImage(selection.hover) : "";
    if (cover || hover) payload[key] = { cover, hover };
  });
  return payload;
};
