export const parseProductVariants = (input) => {
  let variants = input;

  if (typeof variants === "string") {
    try {
      variants = JSON.parse(variants);
    } catch {
      return {
        valid: false,
        code: "PRODUCT_VARIANTS_INVALID",
        message: "Product varieties must be valid JSON.",
      };
    }
  }

  if (!Array.isArray(variants) || variants.length === 0) {
    return {
      valid: false,
      code: "PRODUCT_VARIANTS_REQUIRED",
      message: "Add at least one size and color variety before saving the product.",
    };
  }

  const normalizedVariants = [];
  for (const variant of variants) {
    if (!variant || typeof variant !== "object" || Array.isArray(variant)) {
      return {
        valid: false,
        code: "PRODUCT_VARIANTS_INCOMPLETE",
        message: "Every product variety must include both a size and a color.",
      };
    }

    const size = typeof variant.size === "string" || typeof variant.size === "number"
      ? String(variant.size).trim()
      : "";
    const color = typeof variant.color === "string" || typeof variant.color === "number"
      ? String(variant.color).trim()
      : "";

    if (!size || !color) {
      return {
        valid: false,
        code: "PRODUCT_VARIANTS_INCOMPLETE",
        message: "Every product variety must include both a size and a color.",
      };
    }

    normalizedVariants.push({ ...variant, size, color });
  }

  return { valid: true, variants: normalizedVariants };
};
