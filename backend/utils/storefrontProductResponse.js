import { buildActiveStorefrontCollectionWhere } from "../services/storefrontCollectionService.js";

const publicCollectionSelect = {
  id: true,
  name: true,
  slug: true,
  type: true,
  description: true,
  cardImage: true,
  bannerImage: true,
};

const collectionMembershipSelect = (now) => ({
  where: { collection: buildActiveStorefrontCollectionWhere(now) },
  orderBy: { sortOrder: "asc" },
  select: {
    sortOrder: true,
    collection: { select: publicCollectionSelect },
  },
});

const productFields = {
  id: true,
  name: true,
  nepaliName: true,
  description: true,
  price: true,
  image: true,
  categoryImages: true,
  category: true,
  subCategory: true,
  tier: true,
  pros: true,
  cons: true,
  returnExchangeWindowDays: true,
  sizes: true,
  colors: true,
  colorImages: true,
  variants: true,
  lowStockAlert: true,
  bestseller: true,
  newInStore: true,
  isUnisex: true,
  discount: true,
  stockQuantity: true,
  date: true,
};

export const getStorefrontProductSelect = (now = new Date()) => ({
  ...productFields,
  collectionMemberships: collectionMembershipSelect(now),
});

export const getStorefrontProductCardSelect = (now = new Date()) => ({
  id: true,
  name: true,
  price: true,
  image: true,
  categoryImages: true,
  tier: true,
  variants: true,
  bestseller: true,
  newInStore: true,
  discount: true,
  stockQuantity: true,
  collectionMemberships: collectionMembershipSelect(now),
});

export const getVisibleStorefrontOfferProducts = (productIds, productsById) =>
  productIds
    .map((productId) => productsById.get(productId))
    .filter(Boolean)
    .slice(0, 10);

export const toStorefrontProductCard = (product) => ({
  _id: product.id,
  name: product.name,
  price: Number(product.price),
  image: toJsonArray(product.image),
  categoryImages: product.categoryImages || {},
  tier: product.tier || null,
  variants: toJsonArray(product.variants).map((variant) => ({
    quantity: variant?.quantity,
  })),
  bestseller: Boolean(product.bestseller),
  newInStore: Boolean(product.newInStore),
  discount: Number(product.discount || 0),
  stockQuantity: Number(product.stockQuantity || 0),
  collections: toPublicCollections(product.collectionMemberships),
});

const toJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const normalizeCategories = (value) => {
  if (Array.isArray(value)) return value.map((category) => String(category).trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((category) => String(category).trim()).filter(Boolean);
    } catch {
      return trimmed.split(",").map((category) => category.trim()).filter(Boolean);
    }
  }
  return trimmed.split(",").map((category) => category.trim()).filter(Boolean);
};

export const toStorefrontProduct = (product, { rating = 0, reviewCount = 0 } = {}) => ({
  _id: product.id,
  name: product.name,
  nepaliName: product.nepaliName || "",
  description: product.description,
  price: Number(product.price),
  image: toJsonArray(product.image),
  categoryImages: product.categoryImages || {},
  category: normalizeCategories(product.category).join(", "),
  subCategory: product.subCategory,
  tier: product.tier || null,
  pros: Array.isArray(product.pros) ? product.pros : [],
  cons: Array.isArray(product.cons) ? product.cons : [],
  returnExchangeWindowDays: Number(product.returnExchangeWindowDays ?? 7),
  sizes: product.sizes,
  colors: product.colors,
  colorImages: product.colorImages,
  variants: product.variants,
  lowStockAlert: Boolean(product.lowStockAlert),
  bestseller: Boolean(product.bestseller),
  newInStore: Boolean(product.newInStore),
  isUnisex: Boolean(product.isUnisex),
  discount: Number(product.discount || 0),
  stockQuantity: Number(product.stockQuantity || 0),
  date: Number(product.date),
  collections: toPublicCollections(product.collectionMemberships),
  rating,
  reviewCount,
});

const toPublicCollections = (memberships) => (Array.isArray(memberships)
  ? memberships
    .map((membership) => membership?.collection)
    .filter(Boolean)
    .map((collection) => ({
      id: collection.id,
      name: collection.name,
      slug: collection.slug,
      type: collection.type,
      description: collection.description,
      cardImage: collection.cardImage,
      bannerImage: collection.bannerImage,
    }))
  : []);
