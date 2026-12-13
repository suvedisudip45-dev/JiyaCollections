import { prisma } from "../config/db.js";
import { normalizeVariantKey } from "./stockSyncService.js";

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

const parseLegacyVariants = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const buildManufacturerFactoryInventoryReconciliation = ({
  inventories = [],
  balances = [],
  incompleteInventoryIds = [],
} = {}) => {
  const balancesByInventory = new Map();
  const incompleteIds = new Set(incompleteInventoryIds);

  for (const balance of balances) {
    const manufacturerId = balance.location?.manufacturerId;
    const productId = balance.inventorySku?.productId;
    if (!manufacturerId || !productId) continue;
    const key = JSON.stringify([manufacturerId, productId]);
    const productBalances = balancesByInventory.get(key) || [];
    productBalances.push(balance);
    balancesByInventory.set(key, productBalances);
  }

  return inventories.map((inventory) => {
    const issues = new Set();
    if (incompleteIds.has(inventory.id)) issues.add("FACTORY_BALANCE_SCAN_TRUNCATED");

    const inventoryBalances = balancesByInventory.get(
      JSON.stringify([inventory.manufacturerId, inventory.productId]),
    ) || [];
    const legacyVariants = parseLegacyVariants(inventory.variantsStock);
    const legacyByKey = new Map();
    const canonicalByKey = new Map();
    let legacyVariantsInvalid = false;
    let canonicalBalancesInvalid = false;
    let nonPlatformBalanceCount = 0;
    let inactiveLocationStockCount = 0;

    const legacyQuantity = nonNegativeSafeInteger(inventory.quantity);
    const legacyReservedQuantity = nonNegativeSafeInteger(inventory.reservedQty);
    if (legacyQuantity === null) issues.add("INVALID_LEGACY_QUANTITY");
    if (legacyReservedQuantity === null || (legacyQuantity !== null && legacyReservedQuantity > legacyQuantity)) {
      issues.add("INVALID_LEGACY_RESERVED_QUANTITY");
    }

    if (legacyVariants === null) {
      issues.add("INVALID_LEGACY_VARIANTS");
      legacyVariantsInvalid = true;
    } else {
      for (const variant of legacyVariants) {
        if (!variant || typeof variant !== "object" || Array.isArray(variant)) {
          issues.add("INVALID_LEGACY_VARIANT");
          legacyVariantsInvalid = true;
          continue;
        }
        const quantity = nonNegativeSafeInteger(variant.quantity);
        const reservedQuantity = nonNegativeSafeInteger(variant.reservedQty);
        if (quantity === null || reservedQuantity === null || reservedQuantity > quantity) {
          issues.add("INVALID_LEGACY_VARIANT_QUANTITY");
          legacyVariantsInvalid = true;
          continue;
        }
        const key = normalizeVariantKey(variant.size, variant.color);
        const current = legacyByKey.get(key) || {
          size: String(variant.size || "Standard").trim() || "Standard",
          color: String(variant.color || "Standard").trim() || "Standard",
          quantity: 0,
          reservedQuantity: 0,
          rowCount: 0,
        };
        current.quantity += quantity;
        current.reservedQuantity += reservedQuantity;
        current.rowCount += 1;
        legacyByKey.set(key, current);
      }
    }

    for (const balance of inventoryBalances) {
      const isPlatformOwned = balance.location.inventoryOwner === "PLATFORM";
      if (!isPlatformOwned) {
        nonPlatformBalanceCount += 1;
        issues.add("NON_PLATFORM_FACTORY_BALANCE");
      }
      const onHand = nonNegativeSafeInteger(balance.quantityOnHand);
      const reserved = nonNegativeSafeInteger(balance.reservedQuantity);
      if (onHand === null || reserved === null || reserved > onHand) {
        issues.add("INVALID_FACTORY_LEDGER_BALANCE");
        canonicalBalancesInvalid = true;
        continue;
      }
      if (!isPlatformOwned) continue;
      if (!balance.location.isActive && onHand > 0) {
        inactiveLocationStockCount += 1;
        issues.add("INACTIVE_FACTORY_LOCATION_HAS_STOCK");
      }
      const sku = balance.inventorySku;
      const key = normalizeVariantKey(sku.sizeKey || sku.size, sku.colorKey || sku.color);
      const current = canonicalByKey.get(key) || {
        size: String(sku.size || "Standard").trim() || "Standard",
        color: String(sku.color || "Standard").trim() || "Standard",
        quantity: 0,
        rowCount: 0,
      };
      current.quantity += onHand;
      current.rowCount += 1;
      canonicalByKey.set(key, current);
    }

    const legacyVariantQuantity = [...legacyByKey.values()].reduce((sum, item) => sum + item.quantity, 0);
    const legacyVariantReservedQuantity = [...legacyByKey.values()].reduce((sum, item) => sum + item.reservedQuantity, 0);
    if (!legacyVariantsInvalid && legacyVariants !== null) {
      if (legacyQuantity !== null && legacyVariantQuantity !== legacyQuantity) {
        issues.add("LEGACY_VARIANT_TOTAL_MISMATCH");
      }
      if (legacyReservedQuantity !== null && legacyVariantReservedQuantity !== legacyReservedQuantity) {
        issues.add("LEGACY_RESERVED_TOTAL_MISMATCH");
      }
    }

    const canonicalQuantity = [...canonicalByKey.values()].reduce((sum, item) => sum + item.quantity, 0);
    if (!inventoryBalances.length) issues.add("NO_FACTORY_LEDGER_BALANCES");
    const quantityVariance = legacyQuantity !== null
      && !canonicalBalancesInvalid
      && nonPlatformBalanceCount === 0
      && !incompleteIds.has(inventory.id)
      ? legacyQuantity - canonicalQuantity
      : null;
    if (quantityVariance !== null && quantityVariance !== 0) {
      issues.add("FACTORY_LEDGER_QUANTITY_MISMATCH");
    }

    const variantMismatches = [];
    if (
      legacyVariants !== null
      && !legacyVariantsInvalid
      && !canonicalBalancesInvalid
      && nonPlatformBalanceCount === 0
      && !incompleteIds.has(inventory.id)
    ) {
      const variantKeys = new Set([...legacyByKey.keys(), ...canonicalByKey.keys()]);
      for (const key of variantKeys) {
        const legacyVariant = legacyByKey.get(key);
        const canonicalVariant = canonicalByKey.get(key);
        const legacyVariantQuantity = legacyVariant?.quantity || 0;
        const canonicalVariantQuantity = canonicalVariant?.quantity || 0;
        const duplicateLegacyRows = (legacyVariant?.rowCount || 0) > 1;
        if (legacyVariantQuantity !== canonicalVariantQuantity || duplicateLegacyRows) {
          variantMismatches.push({
            size: legacyVariant?.size || canonicalVariant?.size || "Unknown",
            color: legacyVariant?.color || canonicalVariant?.color || "Unknown",
            legacyQuantity: legacyVariant ? legacyVariantQuantity : null,
            factoryLedgerQuantity: canonicalVariantQuantity,
            variance: legacyVariant ? legacyVariantQuantity - canonicalVariantQuantity : null,
            duplicateLegacyRows,
          });
        }
      }
      if (variantMismatches.length) issues.add("FACTORY_LEDGER_VARIANT_MISMATCH");
    }

    return {
      manufacturerId: inventory.manufacturerId,
      manufacturerName: inventory.manufacturer?.name || "Unknown manufacturer",
      productId: inventory.productId,
      productName: inventory.product?.name || inventory.productName || "Unknown product",
      legacyInventoryId: inventory.id,
      legacyQuantity,
      legacyReservedQuantity,
      legacyVariantQuantity: legacyVariantsInvalid ? null : legacyVariantQuantity,
      legacyVariantReservedQuantity: legacyVariantsInvalid ? null : legacyVariantReservedQuantity,
      factoryLedgerQuantity: canonicalBalancesInvalid ? null : canonicalQuantity,
      quantityVariance,
      factoryLocationCount: new Set(inventoryBalances.map((balance) => balance.location.id)).size,
      factoryBalanceRowCount: inventoryBalances.length,
      nonPlatformBalanceCount,
      inactiveLocationStockCount,
      variantCoverageStatus: legacyVariants === null ? "INVALID" : legacyVariants.length ? "CHECKED" : "NOT_CONFIGURED",
      variantMismatches,
      issues: [...issues],
      status: issues.size ? "REVIEW" : "MATCH",
    };
  });
};

export const getManufacturerFactoryInventoryReconciliation = async ({
  cursor = null,
  limit = DEFAULT_PAGE_SIZE,
  client = prisma,
} = {}) => {
  const pageSize = Number(limit);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw fail(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
  }
  const normalizedCursor = cursor ? String(cursor).trim() : "";
  if (normalizedCursor.length > 191) throw fail("cursor must not exceed 191 characters.");

  const readPage = async (tx) => {
    const fetchedInventories = await tx.manufacturerInventory.findMany({
      select: {
        id: true,
        manufacturerId: true,
        productId: true,
        productName: true,
        quantity: true,
        reservedQty: true,
        variantsStock: true,
        manufacturer: { select: { name: true } },
        product: { select: { name: true } },
      },
      orderBy: { id: "asc" },
      take: pageSize + 1,
      ...(normalizedCursor ? { cursor: { id: normalizedCursor }, skip: 1 } : {}),
    });
    const hasNextPage = fetchedInventories.length > pageSize;
    const inventories = fetchedInventories.slice(0, pageSize);
    const manufacturerProductPairs = inventories.map(({ manufacturerId, productId }) => ({
      manufacturerId,
      productId,
    }));
    const balances = manufacturerProductPairs.length
      ? await tx.inventoryBalance.findMany({
        where: {
          OR: manufacturerProductPairs.map(({ manufacturerId, productId }) => ({
            location: { kind: "FACTORY", manufacturerId },
            inventorySku: { productId },
          })),
        },
        orderBy: [{ inventorySkuId: "asc" }, { locationId: "asc" }],
        take: MAX_BALANCE_ROWS_PER_PAGE + 1,
        select: {
          locationId: true,
          inventorySkuId: true,
          quantityOnHand: true,
          reservedQuantity: true,
          location: { select: { id: true, manufacturerId: true, inventoryOwner: true, isActive: true } },
          inventorySku: { select: { productId: true, size: true, color: true, sizeKey: true, colorKey: true } },
        },
      })
      : [];
    const balanceScanTruncated = balances.length > MAX_BALANCE_ROWS_PER_PAGE;
    const scannedBalances = balances.slice(0, MAX_BALANCE_ROWS_PER_PAGE);
    const items = buildManufacturerFactoryInventoryReconciliation({
      inventories,
      balances: scannedBalances,
      incompleteInventoryIds: balanceScanTruncated ? inventories.map(({ id }) => id) : [],
    });
    return {
      source: "MANUFACTURER_INVENTORY_VS_FACTORY_LEDGER",
      readOnly: true,
      reconciledAt: new Date().toISOString(),
      pageSize,
      coverageStatus: balanceScanTruncated ? "TRUNCATED" : "LEGACY_ROWS_PAGE",
      balanceRowsRead: scannedBalances.length,
      balanceScanTruncated,
      hasNextPage,
      nextCursor: hasNextPage ? inventories[inventories.length - 1]?.id || null : null,
      varianceCount: items.filter((item) => item.status !== "MATCH").length,
      items,
      coverageNote: "Compares paged ManufacturerInventory rows with all matching factory-location InventoryBalance quantities. It does not compare reserved quantities across models, prove physical stock or legal ownership, repair either source, or discover factory-ledger rows with no ManufacturerInventory row. Inactive locations and non-platform-owned balances are shown as review reasons.",
    };
  };

  return typeof client.$transaction === "function"
    ? client.$transaction(readPage)
    : readPage(client);
};
