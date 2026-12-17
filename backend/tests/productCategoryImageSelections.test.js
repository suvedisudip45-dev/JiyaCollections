import test from "node:test";
import assert from "node:assert/strict";
import { resolveCategoryImageSelections } from "../utils/categoryImageSelections.js";

test("resolves Men and Women photos to uploaded gallery URLs", () => {
  const result = resolveCategoryImageSelections({
    selections: JSON.stringify({
      men: { cover: "upload:image1", hover: "upload:image2" },
      women: { cover: "upload:image3", hover: "upload:image4" },
    }),
    categories: ["Men", "Women"],
    uploadedUrlsByFieldname: {
      image1: "https://images.test/men-cover.jpg",
      image2: "https://images.test/men-hover.jpg",
      image3: "https://images.test/women-cover.jpg",
      image4: "https://images.test/women-hover.jpg",
    },
    galleryUrls: [
      "https://images.test/men-cover.jpg",
      "https://images.test/men-hover.jpg",
      "https://images.test/women-cover.jpg",
      "https://images.test/women-hover.jpg",
    ],
  });

  assert.deepEqual(result, {
    valid: true,
    value: {
      men: {
        cover: "https://images.test/men-cover.jpg",
        hover: "https://images.test/men-hover.jpg",
      },
      women: {
        cover: "https://images.test/women-cover.jpg",
        hover: "https://images.test/women-hover.jpg",
      },
    },
  });
});

test("rejects images outside the gallery and categories not assigned to the product", () => {
  const common = {
    categories: ["Men"],
    uploadedUrlsByFieldname: {},
    galleryUrls: ["https://images.test/men.jpg"],
  };

  assert.equal(resolveCategoryImageSelections({
    ...common,
    selections: { men: { cover: "https://images.test/other.jpg" } },
  }).valid, false);
  assert.equal(resolveCategoryImageSelections({
    ...common,
    selections: { women: { cover: "https://images.test/men.jpg" } },
  }).valid, false);
});

test("preserves unchanged existing category images that predate gallery validation", () => {
  const legacyImage = "https://images.test/legacy-category-photo.jpg";
  const existingSelections = {
    men: { cover: "https://images.test/men.jpg", hover: legacyImage },
  };
  const common = {
    categories: ["Men"],
    uploadedUrlsByFieldname: {},
    galleryUrls: ["https://images.test/men.jpg"],
    existingSelections,
  };

  const unchanged = resolveCategoryImageSelections({
    ...common,
    selections: existingSelections,
  });
  const changed = resolveCategoryImageSelections({
    ...common,
    selections: { men: { cover: "https://images.test/men.jpg", hover: "https://images.test/other.jpg" } },
  });

  assert.deepEqual(unchanged, {
    valid: true,
    value: existingSelections,
  });
  assert.equal(changed.valid, false);
});
