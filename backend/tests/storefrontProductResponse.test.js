import test from "node:test";
import assert from "node:assert/strict";

import {
  getVisibleStorefrontOfferProducts,
  toStorefrontProductCard,
  toStorefrontProduct,
} from "../utils/storefrontProductResponse.js";

test("storefront product response contains only customer-facing fields", () => {
  const product = toStorefrontProduct({
    id: "product-1",
    name: "Shirt",
    nepaliName: "सर्ट",
    description: "Cotton",
    price: 1200,
    image: '["front.jpg"]',
    category: '["Men","New"]',
    subCategory: "Casual",
    sizes: ["M", "L"],
    colors: ["Blue"],
    colorImages: [],
    variants: [{ size: "M", color: "Blue", quantity: 3 }],
    lowStockAlert: true,
    bestseller: true,
    newInStore: false,
    isUnisex: false,
    discount: 10,
    stockQuantity: 3,
    date: 1700000000000n,
    costPrice: 500,
    lowStockThreshold: 2,
    updatedAt: new Date(),
  }, { rating: 4.5, reviewCount: 2 });

  assert.deepEqual(product, {
    _id: "product-1",
    name: "Shirt",
    nepaliName: "सर्ट",
    description: "Cotton",
    price: 1200,
    image: ["front.jpg"],
    categoryImages: {},
    category: "Men, New",
    subCategory: "Casual",
    tier: null,
    pros: [],
    cons: [],
    returnExchangeWindowDays: 7,
    sizes: ["M", "L"],
    colors: ["Blue"],
    colorImages: [],
    variants: [{ size: "M", color: "Blue", quantity: 3 }],
    lowStockAlert: true,
    bestseller: true,
    newInStore: false,
    isUnisex: false,
    discount: 10,
    stockQuantity: 3,
    date: 1700000000000,
    rating: 4.5,
    reviewCount: 2,
    collections: [],
  });
  assert.equal("id" in product, false);
  assert.equal("categories" in product, false);
  assert.equal("costPrice" in product, false);
  assert.equal("lowStockThreshold" in product, false);
  assert.equal("updatedAt" in product, false);
});

test("active storefront offers only return products rendered by the customer portal", () => {
  const productsById = new Map(
    Array.from({ length: 12 }, (_, index) => [`product-${index}`, { id: `product-${index}` }]),
  );
  const productIds = [
    "product-0",
    "missing-product",
    ...Array.from({ length: 11 }, (_, index) => `product-${index + 1}`),
  ];

  assert.deepEqual(
    getVisibleStorefrontOfferProducts(productIds, productsById).map((product) => product.id),
    Array.from({ length: 10 }, (_, index) => `product-${index}`),
  );
});

test("storefront product cards omit detail and internal product fields", () => {
  const product = toStorefrontProductCard({
    id: "product-1",
    name: "Shirt",
    price: 1200,
    image: '["front.jpg"]',
    variants: [{
      size: "M",
      color: "Blue",
      quantity: 3,
      image: "variant-image.jpg",
      internalCost: 500,
    }],
    bestseller: true,
    newInStore: false,
    discount: 10,
    stockQuantity: 3,
    description: "Cotton",
    costPrice: 500,
    lowStockThreshold: 2,
  });

  assert.deepEqual(product, {
    _id: "product-1",
    name: "Shirt",
    price: 1200,
    image: ["front.jpg"],
    categoryImages: {},
    tier: null,
    variants: [{ quantity: 3 }],
    bestseller: true,
    newInStore: false,
    discount: 10,
    stockQuantity: 3,
    collections: [],
  });
});

test("storefront product responses expose collection labels without internal licensing data", () => {
  const product = toStorefrontProduct({
    id: "product-1",
    name: "Handmade jacket",
    price: 2500,
    image: ["jacket.jpg"],
    category: "Men",
    collectionMemberships: [{
      collection: {
        id: "collection-1",
        name: "Studio Collaboration",
        slug: "studio-collaboration",
        type: "COLLABORATION",
        description: "Limited collaboration",
        cardImage: "collection.jpg",
        bannerImage: "banner.jpg",
        rightsHolderName: "Internal rights holder",
        rightsReference: "LICENSE-123",
      },
    }],
  });

  assert.deepEqual(product.collections, [{
    id: "collection-1",
    name: "Studio Collaboration",
    slug: "studio-collaboration",
    type: "COLLABORATION",
    description: "Limited collaboration",
    cardImage: "collection.jpg",
    bannerImage: "banner.jpg",
  }]);
  assert.equal(JSON.stringify(product).includes("LICENSE-123"), false);
});
