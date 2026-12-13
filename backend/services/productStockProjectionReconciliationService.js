import { prisma } from "../config/db.js";
import { aggregateDistributorStock, normalizeVariantKey } from "./stockSyncService.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_BALANCE_ROWS_PER_PAGE = 10000;
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });

const nonNegativeSafeInteger = (value) => {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

export const buildProductStockProjectionReconciliation = ({
  products = [],
  balances = [],
  incompleteProductIds = [],
} = {}) => {
  const balancesByProductId = new Map();
  const canonicalVariantLabels = new Map();
  const incompleteProducts = new Set(incompleteProductIds);
  for (const balance of balances) {
    const productId = balance.inventorySku?.productId;
    if (!productId) continue;
    const productBalances = balancesByProductId.get(productId) || [];
    productBalances.push(balance);
    balancesByProductId.set(productId, productBalances);
    const sku = balance.inventorySku;
    const key = normalizeVariantKey(sku.sizeKey || sku.size, sku.colorKey || sku.color);
    if (!canonicalVariantLabels.has(key)) {
      canonicalVariantLabels.set(key, {
        size: String(sku.size || "Standard").trim() || "Standard",
        color: String(sku.color || "Standard").trim() || "Standard",
      });
    }
  }

  return products.map((product) => {
    const issues = new Set();
    if (incompleteProducts.has(product.id)) issues.add("DISTRIBUTOR_BALANCE_SCAN_TRUNCATED");
    const productBalances = balancesByProductId.get(product.id) || [];
    const validBalances = productBalances.filter((balance) => {
      const onHand = nonNegativeSafeInteger(balance.quantityOnHand);
      const reserved = nonNegativeSafeInteger(balance.reservedQuantity);
      return onHand !== null && reserved !== null && reserved <= onHand;
    });
    const canonicalStock = aggregateDistributorStock(validBalances);
    const productStockQuantity = nonNegativeSafeInteger(product.stockQuantity);
    if (productStockQuantity === null) issues.add("INVALID_PRODUCT_STOCK_QUANTITY");

    let invalidCanonicalBalanceCount = 0;
    for (const balance of productBalances) {
      const onHand = nonNegativeSafeInteger(balance.quantityOnHand);
      const reserved = nonNegativeSafeInteger(balance.reservedQuantity);
      if (onHand === null || reserved === null || reserved > onHand) {
        invalidCanonicalBalanceCount += 1;
      }
    }
    if (invalidCanonicalBalanceCount) issues.add("INVALID_DISTRIBUTOR_BALANCE");

    let variantCoverageStatus = "NOT_CONFIGURED";
    const variantMismatches = [];
    if (product.variants !== undefined && product.variants !== null && !Array.isArray(product.variants)) {
      issues.add("INVALID_PRODUCT_VARIANTS");
      variantCoverageStatus = "INVALID";
    } else if (Array.isArray(product.variants) && product.variants.length > 0) {
      variantCoverageStatus = "CHECKED";
      const legacyByKey = new Map();
      for (const variant of product.variants) {
        if (!variant || typeof variant !== "object" || Array.isArray(variant)) {
          issues.add("INVALID_PRODUCT_VARIANT");
          continue;
        }
        const quantity = nonNegativeSafeInteger(variant.quantity);
        if (quantity === null) {
          issues.add("INVALID_PRODUCT_VARIANT_QUANTITY");
          continue;
        }
        const key = normalizeVariantKey(variant.size, variant.color);
        const existing = legacyByKey.get(key) || {
          size: String(variant.size || "Standard").trim() || "Standard",
          color: String(variant.color || "Standard").trim() || "Standard",
          quantity: 0,
          rowCount: 0,
        };
        existing.quantity += quantity;
        existing.rowCount += 1;
        legacyByKey.set(key, existing);
      }

      const variantKeys = new Set([
        ...legacyByKey.keys(),
        ...canonicalStock.variantAvailableMap.keys(),
      ]);
      for (const key of variantKeys) {
        const legacyVariant = legacyByKey.get(key);
        const canonicalLabel = canonicalVariantLabels.get(key);
        const canonicalQuantity = canonicalStock.variantAvailableMap.get(key) || 0;
        const legacyQuantity = legacyVariant?.quantity || 0;
        const duplicateVariantRows = (legacyVariant?.rowCount || 0) > 1;
        if (legacyQuantity !== canonicalQuantity || duplicateVariantRows) {
          variantMismatches.push({
            size: legacyVariant?.size || canonicalLabel?.size || "Unknown",
            color: legacyVariant?.color || canonicalLabel?.color || "Unknown",
            productVariantQuantity: legacyVariant ? legacyQuantity : null,
            distributorAvailableQuantity: canonicalQuantity,
            variance: legacyVariant ? legacyQuantity - canonicalQuantity : null,
            duplicateVariantRows,
          });
        }
      }
      if (variantMismatches.length) issues.add("PRODUCT_VARIANT_PROJECTION_VARIANCE");
    }

    const quantityVariance = productStockQuantity === null
      ? null
      : productStockQuantity - canonicalStock.stockQuantity;
    if (quantityVariance !== null && quantityVariance !== 0) {
      issues.add("PRODUCT_STOCK_PROJECTION_VARIANCE");
    }
    if (canonicalStock.stockQuantity > 2147483647) {
      issues.add("PRODUCT_STOCK_PROJECTION_OVERFLOW");
    }

    return {
      productId: product.id,
      productName: product.name,
      productStockQuantity,
      distributorAvailableQuantity: canonicalStock.stockQuantity,
      quantityVariance,
      variantCoverageStatus,
      variantMismatchCount: variantMismatches.length,
      variantMismatches,
      invalidCanonicalBalanceCount,
      issues: [...issues],
      status: issues.size ? "REVIEW" : "MATCH",
    };
  });
};

export const getProductStockProjectionReconciliation = async ({
  cursor = null,
  limit = DEFAULT_PAGE_SIZE,
  productId = null,
  client = prisma,
} = {}) => {
  const pageSize = Number(limit);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw fail(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
  }
  const normalizedProductId = productId ? String(productId).trim() : "";
  const normalizedCursor = cursor ? String(cursor).trim() : "";
  if (normalizedProductId && normalizedCursor) {
    throw fail("Use either productId or cursor, not both.");
  }
  if (normalizedProductId.length > 191 || normalizedCursor.length > 191) {
    throw fail("productId and cursor must not exceed 191 characters.");
  }

  const where = normalizedProductId ? { id: normalizedProductId } : {};
  const readPage = async (tx) => {
    const pageProducts = await tx.product.findMany({
      where,
      select: { id: true, name: true, stockQuantity: true, variants: true },
      orderBy: { id: "asc" },
      take: pageSize + 1,
      ...(normalizedCursor ? { cursor: { id: normalizedCursor }, skip: 1 } : {}),
    });
    const hasNextPage = pageProducts.length > pageSize;
    const products = pageProducts.slice(0, pageSize);
    const productIds = products.map((product) => product.id);
    const balances = productIds.length
      ? await tx.inventoryBalance.findMany({
        where: {
          inventorySku: { productId: { in: productIds }, isActive: true },
          location: {
            kind: "DISTRIBUTOR",
            inventoryOwner: "PLATFORM",
            isActive: true,
            distributor: { status: "ACTIVE", isActive: true },
          },
        },
        orderBy: [{ inventorySkuId: "asc" }, { locationId: "asc" }],
        take: MAX_BALANCE_ROWS_PER_PAGE + 1,
        select: {
        inventorySkuId: true,
        locationId: true,
          quantityOnHand: true,
          reservedQuantity: true,
          inventorySku: {
            select: { productId: true, size: true, color: true, sizeKey: true, colorKey: true },
          },
        },
      })
      : [];
    const balanceScanTruncated = balances.length > MAX_BALANCE_ROWS_PER_PAGE;
    const scannedBalances = balances.slice(0, MAX_BALANCE_ROWS_PER_PAGE);
    const items = buildProductStockProjectionReconciliation({
      products,
      balances: scannedBalances,
      incompleteProductIds: balanceScanTruncated ? productIds : [],
    });
    const varianceCount = items.filter((item) => item.status !== "MATCH").length;
    const invalidDataCount = items.filter((item) => item.issues.some((issue) => issue.startsWith("INVALID_"))).length;
    return {
      coverageStatus: balanceScanTruncated ? "TRUNCATED" : "PAGE_SCOPED",
      source: "PRODUCT_STOCK_VS_ACTIVE_DISTRIBUTOR_LEDGER",
      readOnly: true,
      reconciledAt: new Date().toISOString(),
      pageSize,
      varianceCount,
      invalidDataCount,
      balanceRowsRead: scannedBalances.length,
      balanceScanTruncated,
      hasNextPage,
      nextCursor: hasNextPage ? products[products.length - 1]?.id || null : null,
      items,
      coverageNote: "Compares Product.stockQuantity and configured Product.variants with available, platform-owned stock at active distributor locations. If the balance-row cap is reached, rows are incomplete and all products on that page are flagged for review. It does not repair stock, reconcile factory ManufacturerInventory, verify physical counts, or reconcile ledger entries against InventoryBalance; use those as separate checks.",
    };
  };

  return typeof client.$transaction === "function"
    ? client.$transaction(readPage)
    : readPage(client);
};
