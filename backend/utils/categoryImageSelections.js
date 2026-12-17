const parseSelections = (value) => {
  if (value === undefined || value === null || value === "") {
    return { valid: true, selections: null };
  }

  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { valid: false, message: "Category image selections must be valid JSON." };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, message: "Category image selections must be an object." };
  }

  const selections = {};
  for (const [key, selection] of Object.entries(parsed)) {
    if (!["men", "women"].includes(key) || !selection || typeof selection !== "object" || Array.isArray(selection)) {
      return { valid: false, message: "Category image selections must target Men or Women." };
    }
    const { cover = "", hover = "" } = selection;
    if (typeof cover !== "string" || typeof hover !== "string") {
      return { valid: false, message: "Category cover and hover photos must be gallery images." };
    }
    selections[key] = { cover: cover.trim(), hover: hover.trim() };
  }
  return { valid: true, selections };
};

const getAudienceKeys = (categories) => {
  const keys = new Set();
  categories.forEach((category) => {
    const normalized = String(category || "").trim().toLowerCase();
    if (["men", "man"].includes(normalized)) keys.add("men");
    if (["women", "woman"].includes(normalized)) keys.add("women");
  });
  return keys;
};

export const resolveCategoryImageSelections = ({
  selections,
  categories,
  uploadedUrlsByFieldname,
  galleryUrls,
  existingSelections,
  strict = true,
}) => {
  const parsed = parseSelections(selections);
  if (!parsed.valid) return parsed;
  if (parsed.selections === null) return { valid: true, value: null };
  const parsedExisting = parseSelections(existingSelections);
  const previousSelections = parsedExisting.valid ? parsedExisting.selections : null;

  const audienceKeys = getAudienceKeys(categories);
  const gallery = new Set(galleryUrls);
  const resolved = {};
  for (const [key, selection] of Object.entries(parsed.selections)) {
    if (!audienceKeys.has(key)) {
      if (strict) {
        return { valid: false, message: `Select the ${key === "men" ? "Men" : "Women"} category before assigning its photos.` };
      }
      continue;
    }
    const images = {};
    for (const field of ["cover", "hover"]) {
      const reference = selection[field];
      if (!reference) continue;
      const uploadedField = reference.startsWith("upload:") ? reference.slice("upload:".length) : "";
      const url = uploadedField ? uploadedUrlsByFieldname[uploadedField] : reference;
      const isUnchangedExistingSelection = url && url === previousSelections?.[key]?.[field];
      if (!url || (!gallery.has(url) && !isUnchangedExistingSelection)) {
        if (strict) {
          return { valid: false, message: "A selected category photo is no longer in the product gallery." };
        }
        continue;
      }
      images[field] = url;
    }
    if (Object.keys(images).length) resolved[key] = images;
  }
  return { valid: true, value: resolved };
};
