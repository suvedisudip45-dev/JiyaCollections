export const PRODUCT_TIERS = Object.freeze(["S", "A", "B"]);

export const normalizeProductTier = (value) => {
  const tier = String(value ?? "").trim().toUpperCase();
  if (!tier) return { valid: true, tier: null };
  if (!PRODUCT_TIERS.includes(tier)) {
    return { valid: false, tier: null, message: "Tier must be S, A, or B." };
  }
  return { valid: true, tier };
};

export const normalizeProductPoints = (value, label) => {
  let points = value;
  if (typeof points === "string") {
    const trimmed = points.trim();
    if (!trimmed) return { valid: true, points: [] };
    try {
      const parsed = JSON.parse(trimmed);
      points = Array.isArray(parsed) ? parsed : trimmed.split(/\r?\n/);
    } catch {
      points = trimmed.split(/\r?\n/);
    }
  }
  if (points == null) return { valid: true, points: [] };
  if (!Array.isArray(points)) {
    return { valid: false, points: [], message: `${label} must be a list of text entries.` };
  }

  const normalized = points.map((point) => String(point ?? "").trim()).filter(Boolean);
  if (normalized.length > 12) {
    return { valid: false, points: [], message: `${label} can contain at most 12 entries.` };
  }
  if (normalized.some((point) => point.length > 180)) {
    return { valid: false, points: [], message: `Each ${label.toLowerCase()} entry must be 180 characters or fewer.` };
  }
  return { valid: true, points: normalized };
};
