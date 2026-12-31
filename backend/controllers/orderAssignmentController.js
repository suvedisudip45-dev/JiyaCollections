import { prisma } from "../config/db.js";
import { addDecimals } from "../services/accountingDecimal.js";
import { readOrderPricingSnapshot } from "../services/checkoutPricingService.js";
import { recordSystemAudit } from "../services/auditService.js";
import { validateFulfillmentTransition, parseNotes } from "../services/fulfillmentStateMachine.js";
import { getPlatformFeatures } from "../services/platformFeatureService.js";
import { syncProductStock } from "../services/stockSyncService.js";
import { ensureOrderCardAttached } from "../services/marketingCardService.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { createManufacturerCostSnapshot } from "../services/manufacturerCostSnapshot.js";
import { onOrderPacked } from "../services/giftService.js";
import {
  autoAssignGiftForCheckout,
  reconcileNonCardGiftAssignment,
  releaseUnfulfilledGiftForPackedCheckout,
} from "../services/giftService.js";
import { allocateProductionLayersForOrderItem } from "../services/manufacturerProductionService.js";
import { canonicalizeNepalLocation } from "../services/locationPricingService.js";
import { isDistributorLocalDeliveryEligible } from "../services/deliveryLocationService.js";
import { resolveLocationEntry } from "../utils/nepalLocationData.js";
import { resolveSellerTaxTreatment } from "../services/sellerTaxProfileService.js";
import { validatePaperBillChoice } from "../services/paperBillService.js";
import {
  assertDistributorOrderScansComplete,
  getDistributorOrderScanProgress,
  includeScannedOrderPickUnitIds,
  includeScannedUnitIds,
} from "../services/distributorOrderScanService.js";
import {
  createCustomerOrderNotification,
  createPortalNotificationForProfile,
} from "../services/portalNotificationService.js";

// Helper: Safely parse JSON
const parseJSON = (val, fallback = []) => {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
};

const auditActorContext = (req, fallbackRole = "MANUFACTURER") => ({
  actorId: req.auth?.accountId || null,
  actorRole: req.auth?.role || fallbackRole,
  portalSource: req.auth?.role || fallbackRole,
  ipAddress: req.ip || null,
  userAgent: req.headers["user-agent"] || null,
  correlationId: req.correlationId || null,
});

export const canAdminReassignAssignment = ({ status, hasDeliveryOrder = false } = {}) => {
  const normalized = String(status || "").toLowerCase();

  if (hasDeliveryOrder) return false;

  const lockedStatuses = new Set([
    "accepted",
    "preparing",
    "quality_check",
    "packed",
    "ready_for_pickup",
    "picked_up",
    "out_for_delivery",
    "in_transit",
    "arrived_at_destination",
    "delivered",
    "return_requested",
  ]);

  if (lockedStatuses.has(normalized)) return false;

  return ["assigned", "pending_acceptance", "pending_assignment", "rejected"].includes(normalized) || normalized === "";
};

export const canAdminReassignBeforeDispatch = ({
  status,
  hasCarrierHandoff = false,
  dispatchedAt = null,
} = {}) => {
  const normalized = String(status || "").trim().toLowerCase();
  if (hasCarrierHandoff || dispatchedAt) return false;
  if ([
    "dispatched",
    "on_the_way",
    "out_for_delivery",
    "customer_not_found",
    "undelivered",
    "picked_up",
    "in_transit",
    "arrived_at_destination",
    "delivered",
    "returned",
    "return_requested",
  ].includes(normalized)) return false;
  return [
    "assigned",
    "pending_acceptance",
    "pending_assignment",
    "rejected",
    "accepted",
    "preparing",
    "quality_check",
    "letter_ready",
    "checklist_complete",
    "packed",
    "package_details_complete",
    "ready_for_pickup",
    "on_hold",
  ].includes(normalized) || normalized === "";
};

const ncmHandoffAttemptWhere = (deliveryOrderId) => ({
  deliveryOrderId,
  OR: [
    { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
    { result: "FAILED", OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }] },
  ],
});

const hasNcmCarrierHandoff = ({ delivery, attempt }) => Boolean(
  delivery?.ncmOrderId ||
  attempt ||
  ["NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED", "RETURN_REQUESTED"]
    .includes(String(delivery?.state || "").toUpperCase()),
);

export const canManufacturerRejectAssignment = ({ status, hasDeliveryOrder = false } = {}) => {
  const normalized = String(status || "").toLowerCase();

  if (hasDeliveryOrder) return false;
  if (["accepted", "preparing", "quality_check", "packed", "ready_for_pickup", "picked_up", "out_for_delivery", "in_transit", "arrived_at_destination", "delivered", "return_requested"].includes(normalized)) {
    return false;
  }

  return ["assigned", "pending_acceptance", "pending_assignment"].includes(normalized) || normalized === "";
};

export const buildFulfillmentBenefits = (order, items = []) => {
  const reward = parseJSON(order?.rewardApplied, {}) || {};
  const pricingSnapshot = readOrderPricingSnapshot(order?.locationPricingSnapshot);
  const legacyProductDiscount = items.reduce((total, item) => {
    const original = Number(item.originalUnitPrice || 0);
    const purchased = Number(item.purchasedUnitPrice ?? item.price ?? 0);
    return total + Math.max(0, (original - purchased) * Number(item.quantity || 1));
  }, 0);
  const snapshotDiscountBySource = (source) => addDecimals(
    ...(pricingSnapshot?.version === 3
      ? pricingSnapshot.adjustments
        .filter((adjustment) => adjustment.kind === "DISCOUNT" && adjustment.source === source)
        .map((adjustment) => adjustment.amount)
      : []),
  ).toString();
  const productDiscountDecimal = pricingSnapshot?.version === 3
    ? pricingSnapshot.totals.lineDiscountTotal
    : legacyProductDiscount.toFixed(2);
  const loyaltyDiscountDecimal = pricingSnapshot?.version === 3
    ? snapshotDiscountBySource("LOYALTY")
    : String(order?.loyaltyDiscount || (reward.source === "LOYALTY" ? reward.discountAmount : 0) || 0);
  const marketingCardDiscountDecimal = pricingSnapshot?.version === 3
    ? snapshotDiscountBySource("MARKETING_CARD")
    : String(reward.source === "MARKETING_CARD" ? reward.discountAmount || 0 : 0);
  const orderDiscountDecimal = pricingSnapshot?.version === 3
    ? pricingSnapshot.totals.orderDiscountTotal
    : addDecimals(loyaltyDiscountDecimal, marketingCardDiscountDecimal).toString();
  const totalDiscountDecimal = addDecimals(productDiscountDecimal, orderDiscountDecimal).toString();
  const productDiscount = Number(productDiscountDecimal);
  const loyaltyDiscount = Number(loyaltyDiscountDecimal);
  const marketingCardDiscount = Number(marketingCardDiscountDecimal);
  const offerItems = items
    .filter((item) => Number(item.discountPercentage || 0) > 0 || item.offerTag || item.offerTitle)
    .map((item) => ({
      name: item.name,
      discountPercentage: Number(item.discountPercentage || 0),
      offerTag: item.offerTag || item.offerTitle || "Product offer",
      quantity: Number(item.quantity || 1),
    }));

  return {
    loyaltyTier: reward.levelName || "Standard customer",
    rewardTitle: reward.title || "",
    rewardDescription: reward.description || "",
    rewardUsage: reward.usage || reward.usageBadge || "",
    loyaltyDiscount,
    loyaltyDiscountDecimal,
    marketingCardDiscount,
    marketingCardDiscountDecimal,
    productDiscount,
    productDiscountDecimal,
    totalDiscount: Number(totalDiscountDecimal),
    totalDiscountDecimal,
    freeShipping: Boolean(reward.freeShipping),
    giftAmount: Number(order?.assignedGift?.priceValue || 0),
    giftDescription: order?.assignedGift?.name || "",
    assignedGift: order?.assignedGift ? {
      id: order.assignedGift.id,
      name: order.assignedGift.name,
      sku: order.assignedGift.sku,
      priceValue: Number(order.assignedGift.priceValue || 0),
      status: order.giftStatus,
    } : null,
    handwrittenCard: Boolean(reward.letterIncluded),
    customPerk: reward.customPerk || "",
    offerItems,
    packingInstructions: [
      reward.letterIncluded ? "Include a handwritten thank-you card." : "",
      order?.assignedGift?.name ? `Include gift: ${order.assignedGift.name}.` : "",
      reward.customPerk || "",
    ].filter(Boolean),
  };
};

const normalizeLocationKey = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
const normalizeSkuKey = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();

const getDistributorAvailableStock = (distributor, requirement) =>
  (distributor.inventoryBalances || (distributor.stockLocations || [])
    .flatMap((location) => location.balances || []))
    .filter((balance) =>
      balance.inventorySku?.productId === requirement.productId &&
      normalizeSkuKey(balance.inventorySku?.sizeKey || balance.inventorySku?.size) === normalizeSkuKey(requirement.size) &&
      normalizeSkuKey(balance.inventorySku?.colorKey || balance.inventorySku?.color) === normalizeSkuKey(requirement.color)
    )
    .reduce((total, balance) => total + Math.max(0, balance.quantityOnHand - balance.reservedQuantity), 0);

const getStockShortages = (distributor, requirements) => requirements
  .map((requirement) => ({
    productId: requirement.productId,
    size: requirement.size,
    color: requirement.color,
    requiredQuantity: requirement.qty,
    availableQuantity: getDistributorAvailableStock(distributor, requirement),
  }))
  .filter((item) => item.availableQuantity < item.requiredQuantity);

const distributorHasStock = (distributor, requirements) =>
  getStockShortages(distributor, requirements).length === 0;

const resolveDistributorOrigins = async (distributors) => {
  const unresolved = distributors.filter((distributor) =>
    !canonicalizeNepalLocation(distributor.province, distributor.district)
  );
  if (!unresolved.length) return distributors;

  const accountIds = unresolved.map((distributor) => distributor.accountId).filter(Boolean);
  const manufacturerProfiles = accountIds.length
    ? await prisma.manufacturer.findMany({
      where: { accountId: { in: accountIds } },
      select: { accountId: true, city: true, ncmPickupBranch: true },
    })
    : [];
  const manufacturersByAccount = new Map(manufacturerProfiles.map((manufacturer) => [
    manufacturer.accountId,
    manufacturer,
  ]));
  const profiles = unresolved.map((distributor) => ({
    distributor,
    manufacturer: manufacturersByAccount.get(distributor.accountId),
  }));
  const branchNames = [...new Set(profiles
    .map(({ distributor, manufacturer }) => manufacturer?.ncmPickupBranch || distributor.ncmPickupBranch)
    .filter(Boolean))];
  const branches = branchNames.length
    ? await prisma.ncmBranch.findMany({
      where: { name: { in: branchNames } },
      select: { name: true, provinceName: true, districtName: true },
    })
    : [];
  const branchesByName = new Map(branches.map((branch) => [
    normalizeLocationKey(branch.name),
    branch,
  ]));
  const originsByDistributor = new Map();
  for (const { distributor, manufacturer } of profiles) {
    const cityEntry = resolveLocationEntry(manufacturer?.city || distributor.city);
    const cityOrigin = cityEntry?.type === "DISTRICT"
      ? canonicalizeNepalLocation(cityEntry.province, cityEntry.name)
      : null;
    const branchName = manufacturer?.ncmPickupBranch || distributor.ncmPickupBranch;
    const branch = branchesByName.get(normalizeLocationKey(branchName));
    const origin = cityOrigin || canonicalizeNepalLocation(branch?.provinceName, branch?.districtName);
    if (origin) originsByDistributor.set(distributor.id, origin);
  }

  return distributors.map((distributor) => {
    const origin = canonicalizeNepalLocation(distributor.province, distributor.district) ||
      originsByDistributor.get(distributor.id);
    return origin
      ? { ...distributor, province: origin.province, district: origin.district }
      : distributor;
  });
};

const selectDistributorForOrder = async ({
  address,
  items,
  preferredDistributorId = null,
  forcePreferredDistributorId = false,
  allowSplit = false,
}) => {
  const location = canonicalizeNepalLocation(address.province || address.state, address.district || address.city);
  if (!location) {
    return { success: false, message: "A valid customer province and district are required for distributor hub allocation." };
  }
  const lineItems = parseJSON(items, []).map((item) => ({
    productId: String(item.productId || item._id || item.id || ""),
    size: String(item.size || "Standard"),
    color: String(item.color || "Standard"),
    qty: Number(item.quantity ?? 1),
  }));
  if (!lineItems.length || lineItems.some((item) => !item.productId || !Number.isSafeInteger(item.qty) || item.qty < 1)) {
    return { success: false, message: "Order items are invalid for distributor allocation." };
  }
  const requirementsBySku = new Map();
  for (const item of lineItems) {
    const key = [item.productId, normalizeSkuKey(item.size), normalizeSkuKey(item.color)].join("\0");
    const existing = requirementsBySku.get(key);
    if (existing) existing.qty += item.qty;
    else requirementsBySku.set(key, { ...item });
  }
  const requirements = [...requirementsBySku.values()];
  const productIds = [...new Set(requirements.map((item) => item.productId))];
  const existingProducts = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true },
  });
  const existingProductIds = new Set(existingProducts.map((product) => product.id));
  const missingProductId = productIds.find((productId) => !existingProductIds.has(productId));
  if (missingProductId) {
    return {
      success: false,
      code: "PRICE_PRODUCT_NOT_FOUND",
      message: `Product not found: ${missingProductId}`,
      productId: missingProductId,
    };
  }

  const distributors = await prisma.distributor.findMany({
    where: {
      status: "ACTIVE",
      isActive: true,
    },
    include: {
      locations: { where: { isActive: true } },
    },
  });
  if (!distributors.length) {
    return {
      success: false,
      code: "NO_ACTIVE_DISTRIBUTOR",
      message: "There are no active distributors available for allocation.",
    };
  }
  const distributorsWithOrigins = await resolveDistributorOrigins(distributors);
  const routeableDistributors = distributorsWithOrigins.filter((distributor) =>
    canonicalizeNepalLocation(distributor.province, distributor.district)
  );
  if (!routeableDistributors.length) {
    return {
      success: false,
      code: "DISTRIBUTOR_LOCATION_UNAVAILABLE",
      message: "Active distributors need a valid registered province and district before they can be allocated.",
    };
  }
  const customerBranch = normalizeLocationKey(address.ncmBranch || address.ncmPickupBranch);
  const compareRating = (left, right) =>
    Number(right.qualityRating || 0) - Number(left.qualityRating || 0) ||
    Number(right.ratingCount || 0) - Number(left.ratingCount || 0) ||
    left.id.localeCompare(right.id);
  const compareCandidatePriority = (left, right) => {
    if (left.id === preferredDistributorId) return -1;
    if (right.id === preferredDistributorId) return 1;
    return compareRating(left, right);
  };
  const forcedDistributor = forcePreferredDistributorId
    ? routeableDistributors.find((distributor) => distributor.id === preferredDistributorId)
    : null;
  if (forcePreferredDistributorId && !forcedDistributor) {
    return {
      success: false,
      code: "DISTRIBUTOR_NOT_ELIGIBLE",
      message: "The selected distributor is not active or does not have a valid registered province and district.",
    };
  }
  const getCoverageLocations = (distributor) => {
    const configuredLocations = (distributor.locations || [])
      .filter((serviceArea) => serviceArea.isActive !== false)
      .map((serviceArea) => canonicalizeNepalLocation(serviceArea.province, serviceArea.district))
      .filter(Boolean);
    if (configuredLocations.length) return configuredLocations;
    const registeredLocation = canonicalizeNepalLocation(distributor.province, distributor.district);
    return registeredLocation ? [registeredLocation] : [];
  };
  const hasExactCoverage = (distributor) => getCoverageLocations(distributor).some((serviceLocation) =>
    serviceLocation.province === location.province &&
    serviceLocation.district === location.district
  );
  const hasBranchMatch = (distributor) => customerBranch &&
    normalizeLocationKey(distributor.ncmPickupBranch) === customerBranch;
  const hasDistrictMatch = (distributor) => {
    const registeredLocation = canonicalizeNepalLocation(distributor.province, distributor.district);
    return registeredLocation?.province === location.province &&
      registeredLocation?.district === location.district;
  };
  const hasProvinceMatch = (distributor) =>
    getCoverageLocations(distributor).some((serviceLocation) => serviceLocation.province === location.province) ||
    canonicalizeNepalLocation(distributor.province, distributor.district)?.province === location.province;

  const districtCandidates = routeableDistributors.filter(hasDistrictMatch);
  const coverageCandidates = routeableDistributors.filter((distributor) =>
    !hasDistrictMatch(distributor) && hasExactCoverage(distributor)
  );
  const branchCandidates = routeableDistributors.filter((distributor) =>
    !hasExactCoverage(distributor) && !hasDistrictMatch(distributor) && hasBranchMatch(distributor)
  );
  const provinceCandidates = routeableDistributors.filter((distributor) =>
    !hasExactCoverage(distributor) &&
    !hasDistrictMatch(distributor) &&
    !hasBranchMatch(distributor) &&
    hasProvinceMatch(distributor)
  );
  const nationwideCandidates = routeableDistributors.filter((distributor) =>
    !hasExactCoverage(distributor) &&
    !hasDistrictMatch(distributor) &&
    !hasBranchMatch(distributor) &&
    !hasProvinceMatch(distributor)
  );
  const candidateTiers = forcePreferredDistributorId
    ? [["admin-selected distributor", [forcedDistributor]]]
    : [
    ["same district", districtCandidates],
    ["service-area coverage", coverageCandidates],
    ["NCM branch", branchCandidates],
    ["same province", provinceCandidates],
    ["review-ranked nationwide", nationwideCandidates],
    ].map(([tierName, tierCandidates]) => [
      tierName,
      tierCandidates.slice().sort(compareCandidatePriority),
    ]);
  let allocationTier = "";
  let candidates = [];
  let stockRows = [];
  for (const [tierName, tierCandidates] of candidateTiers) {
    if (!tierCandidates.length) continue;
    const tierStockRows = await prisma.inventoryBalance.findMany({
      where: {
        location: {
          distributorId: { in: tierCandidates.map((distributor) => distributor.id) },
          kind: "DISTRIBUTOR",
          inventoryOwner: "PLATFORM",
          isActive: true,
        },
        inventorySku: {
          isActive: true,
          OR: requirements.map((requirement) => ({
            productId: requirement.productId,
            sizeKey: normalizeSkuKey(requirement.size),
            colorKey: normalizeSkuKey(requirement.color),
          })),
        },
      },
      select: {
        quantityOnHand: true,
        reservedQuantity: true,
        location: { select: { distributorId: true } },
        inventorySku: { select: { productId: true, sizeKey: true, colorKey: true } },
      },
    });
    stockRows = stockRows.concat(tierStockRows);
    const stockedCandidates = tierCandidates
      .map((distributor) => ({
        ...distributor,
        inventoryBalances: tierStockRows
          .filter((balance) => balance.location.distributorId === distributor.id),
      }))
      .filter((distributor) => distributorHasStock(distributor, requirements))
      .sort(compareCandidatePriority);
    if (stockedCandidates.length) {
      allocationTier = tierName;
      candidates = stockedCandidates;
      break;
    }
  }
  const selected = candidates[0];
  if (!selected) {
    const shortageCandidates = forcePreferredDistributorId
      ? routeableDistributors.filter((distributor) => distributor.id === preferredDistributorId)
      : routeableDistributors;
    const stockShortages = shortageCandidates.map((distributor) => ({
      distributor: distributor.name,
      shortages: getStockShortages({
        ...distributor,
        inventoryBalances: stockRows.filter((balance) =>
          balance.location.distributorId === distributor.id
        ),
      }, requirements),
    }));
    if (!allowSplit) {
      return {
        success: false,
        code: "INSUFFICIENT_DISTRIBUTOR_STOCK",
        message: "No single active distributor has enough available distributor-ledger stock for every requested variant.",
        stockShortages,
      };
    }
    const rankedDistributors = candidateTiers.flatMap(([, tierCandidates]) =>
      tierCandidates.slice().sort(compareRating)
    );
    const splitByDistributor = new Map();

    for (const requirement of requirements) {
      let remaining = requirement.qty;
      for (const distributor of rankedDistributors) {
        const availableQuantity = stockRows
          .filter((balance) =>
            balance.location.distributorId === distributor.id &&
            balance.inventorySku.productId === requirement.productId &&
            normalizeSkuKey(balance.inventorySku.sizeKey) === normalizeSkuKey(requirement.size) &&
            normalizeSkuKey(balance.inventorySku.colorKey) === normalizeSkuKey(requirement.color)
          )
          .reduce((total, balance) =>
            total + Math.max(0, balance.quantityOnHand - balance.reservedQuantity), 0);
        const allocatedQuantity = Math.min(remaining, availableQuantity);
        if (allocatedQuantity > 0) {
          const shipment = splitByDistributor.get(distributor.id) || {
            distributor,
            items: [],
          };
          shipment.items.push({ ...requirement, qty: allocatedQuantity });
          splitByDistributor.set(distributor.id, shipment);
          remaining -= allocatedQuantity;
        }
        if (!remaining) break;
      }
    }

    const allocatedQuantity = [...splitByDistributor.values()]
      .flatMap(({ items: shipmentItems }) => shipmentItems)
      .reduce((total, item) => total + item.qty, 0);
    const requiredQuantity = requirements.reduce((total, item) => total + item.qty, 0);
    if (allocatedQuantity !== requiredQuantity) {
      return {
        success: false,
        code: "INSUFFICIENT_DISTRIBUTOR_STOCK",
        message: "The active distributors do not have enough combined available stock for every requested variant.",
        stockShortages,
      };
    }
    return {
      success: true,
      selected: null,
      distributors,
      requirements,
      productIds,
      allocationTier: "split distributor stock",
      location,
      splitShipments: [...splitByDistributor.values()],
    };
  }
  return {
    success: true,
    selected,
    distributors,
    requirements,
    productIds,
    allocationTier,
    location,
  };
};

export const previewDistributorAllocation = async ({ address, items }) => {
  const result = await selectDistributorForOrder({ address, items, allowSplit: true });
  if (!result.success) return result;
  if (result.splitShipments) {
    return {
      success: true,
      splitShipments: result.splitShipments.map(({ distributor, items: shipmentItems }) => ({
        distributor: {
          id: distributor.id,
          name: distributor.name,
          district: distributor.district,
          province: distributor.province,
        },
        items: shipmentItems,
      })),
      location: result.location,
    };
  }
  return {
    success: true,
    distributor: result.selected,
    allocationTier: result.allocationTier,
    location: result.location,
  };
};

export const runAllocationEngine = async (orderId, actorContext = {}) => {
  const {
    preferredDistributorId = null,
    forcePreferredDistributorId = false,
    adminOverrideReason = null,
    ...auditContext
  } = actorContext;
  const actor = {
    actorId: null,
    actorRole: "SYSTEM",
    portalSource: "SYSTEM",
    ipAddress: null,
    userAgent: null,
    correlationId: null,
    ...auditContext,
  };

  try {
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return { success: false, message: "Order not found." };
    if (String(order.status || "").toLowerCase() === "cancelled") {
      return { success: false, message: "Cancelled orders cannot be assigned to a distributor." };
    }
    if (order.assignmentId) return { success: false, message: "Order already assigned." };

    const address = parseJSON(order.address, {});
    const selection = await selectDistributorForOrder({
      address,
      items: order.items,
      preferredDistributorId,
      forcePreferredDistributorId,
    });
    if (!selection.success) return selection;
    const {
      selected,
      distributors,
      requirements,
      productIds,
      allocationTier,
      location,
    } = selection;
    const assignment = await prisma.$transaction(async (tx) => {
      const stillActive = await tx.distributor.findFirst({
        where: { id: selected.id, status: "ACTIVE", isActive: true },
        select: { id: true },
      });
      if (!stillActive) {
        throw Object.assign(new Error("The selected distributor is no longer active. Retry the allocation."), {
          code: "DISTRIBUTOR_INACTIVE",
          statusCode: 409,
        });
      }
      const claimed = await tx.order.updateMany({
        where: {
          id: orderId,
          assignmentId: null,
          status: { not: "Cancelled" },
          ...(forcePreferredDistributorId
            ? { orderType: "ONLINE_STORE", fulfillmentStatus: "PENDING_ASSIGNMENT" }
            : {}),
        },
        data: { fulfillmentStatus: "assigned", manufacturerId: null },
      });
      if (claimed.count !== 1) throw new Error("Order was cancelled or assigned before allocation completed.");

      for (const requirement of requirements) {
        let remaining = requirement.qty;
        const balances = await tx.inventoryBalance.findMany({
          where: {
            location: {
              distributorId: selected.id,
              kind: "DISTRIBUTOR",
              inventoryOwner: "PLATFORM",
              isActive: true,
            },
            inventorySku: {
              productId: requirement.productId,
              isActive: true,
              sizeKey: normalizeSkuKey(requirement.size),
              colorKey: normalizeSkuKey(requirement.color),
            },
          },
          orderBy: { id: "asc" },
        });
        for (const balance of balances) {
          const available = Math.max(0, balance.quantityOnHand - balance.reservedQuantity);
          const reserveQuantity = Math.min(remaining, available);
          if (!reserveQuantity) continue;
          const updated = await tx.inventoryBalance.updateMany({
            where: {
              id: balance.id,
              reservedQuantity: balance.reservedQuantity,
              quantityOnHand: { gte: balance.reservedQuantity + reserveQuantity },
            },
            data: { reservedQuantity: { increment: reserveQuantity } },
          });
          if (updated.count !== 1) {
            throw Object.assign(new Error("Distributor stock changed during allocation. Retry the assignment."), {
              code: "DISTRIBUTOR_STOCK_CHANGED",
              statusCode: 409,
            });
          }
          remaining -= reserveQuantity;
          if (!remaining) break;
        }
        if (remaining) {
          throw Object.assign(new Error("Distributor stock changed during allocation. Retry the assignment."), {
            code: "DISTRIBUTOR_STOCK_CHANGED",
            statusCode: 409,
          });
        }
      }
      await Promise.all(productIds.map((productId) =>
        syncProductStock(productId, { client: tx, throwOnError: true })
      ));

      const createdAssignment = await tx.orderAssignment.create({
        data: {
          orderId,
          distributorId: selected.id,
          status: "assigned",
          notes: forcePreferredDistributorId
            ? `Admin assigned to ${selected.name}. Reason: ${adminOverrideReason}`
            : `Auto-allocated to ${selected.name} by ${allocationTier} priority for ${location.district}; all requested variants were in stock.`,
        },
      });
      await tx.order.update({ where: { id: orderId }, data: { assignmentId: createdAssignment.id } });
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: selected.id,
        recipientRole: "DISTRIBUTOR",
        category: "ORDER_ASSIGNMENT",
        title: "New order assigned",
        message: `Order ${orderId} has been assigned to your distributor workspace.`,
        href: `/orders/${encodeURIComponent(createdAssignment.id)}`,
        entityType: "Order",
        entityId: orderId,
        dedupeKey: `ORDER_ASSIGNMENT:${orderId}:${selected.id}`,
      });
      if (order.userId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: order.userId,
          category: "ORDER_ASSIGNED",
          title: "Order assigned",
          message: `Your order ${order.orderReference || order.id} has been assigned to a distributor.`,
          href: "/orders",
          entityType: "Order",
          entityId: order.id,
          dedupeKey: `ORDER_ASSIGNED:${order.id}:${createdAssignment.id}`,
        });
      }
      await recordSystemAudit(actor, {
        action: forcePreferredDistributorId ? "ORDER_ADMIN_ASSIGNED_DISTRIBUTOR" : "ORDER_AUTO_ASSIGNED",
        entityType: "Order",
        entityId: orderId,
        beforeState: { fulfillmentStatus: order.fulfillmentStatus, assignmentId: order.assignmentId },
        afterState: {
          fulfillmentStatus: "assigned",
          distributorId: selected.id,
          assignmentId: createdAssignment.id,
          allocationMode: "distributor_hub",
          allocationTier,
          ...(forcePreferredDistributorId ? { reason: adminOverrideReason } : {}),
        },
      }, { client: tx });
      return createdAssignment;
    }, { isolationLevel: "Serializable" });

    return {
      success: true,
      assignment,
      distributor: distributors.find((distributor) => distributor.id === selected.id),
    };
  } catch (error) {
    console.error("runAllocationEngine error:", error);
    return { success: false, message: error.message, ...(error.code ? { code: error.code } : {}) };
  }
};

// ─── ADMIN / INTERNAL: TRIGGER ASSIGN ────────────────────────────────────────
const assignOrder = async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.json({ success: false, message: "orderId required" });

    const result = await runAllocationEngine(orderId, auditActorContext(req, "ADMIN"));
    if (result.success) {
      res.json({
        success: true,
        message: "Order successfully allocated to a distributor covering the customer location.",
        assignment: result.assignment,
        distributor: result.distributor?.name,
      });
    } else {
      res.json({
        success: false,
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(result.stockShortages ? { stockShortages: result.stockShortages } : {}),
      });
    }
  } catch (error) {
    console.error("assignOrder error:", error);
    res.json({ success: false, message: error.message });
  }
};

const getAdminAssignmentDistributors = async (req, res) => {
  try {
    const distributors = await prisma.distributor.findMany({
      where: { status: "ACTIVE", isActive: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      select: { id: true, name: true, province: true, district: true },
    });
    return res.json({ success: true, distributors });
  } catch (error) {
    console.error("getAdminAssignmentDistributors error:", error);
    return res.status(500).json({ success: false, message: "Active distributors could not be loaded." });
  }
};

const adminAssignFailedOrder = async (req, res) => {
  const orderId = String(req.body?.orderId || "").trim();
  const distributorId = String(req.body?.distributorId || "").trim();
  const reason = String(req.body?.reason || "").trim();
  if (!orderId || !distributorId || reason.length < 10 || reason.length > 500) {
    return res.status(400).json({
      success: false,
      code: "INVALID_ADMIN_ASSIGNMENT",
      message: "Order, distributor, and a reason between 10 and 500 characters are required.",
    });
  }

  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, orderType: true, status: true, fulfillmentStatus: true, assignmentId: true },
    });
    if (
      !order ||
      order.orderType !== "ONLINE_STORE" ||
      order.status === "Cancelled" ||
      order.assignmentId ||
      String(order.fulfillmentStatus || "").toUpperCase() !== "PENDING_ASSIGNMENT"
    ) {
      return res.status(409).json({
        success: false,
        code: "ORDER_NOT_AWAITING_ALLOCATION",
        message: "Only an unassigned online order with a failed/pending allocation can be manually assigned.",
      });
    }

    const result = await runAllocationEngine(orderId, {
      ...auditActorContext(req, "ADMIN"),
      preferredDistributorId: distributorId,
      forcePreferredDistributorId: true,
      adminOverrideReason: reason,
    });
    if (!result.success) {
      const statusCode = result.code === "DISTRIBUTOR_STOCK_CHANGED" || result.code === "DISTRIBUTOR_INACTIVE"
        ? 409
        : 400;
      return res.status(statusCode).json({
        success: false,
        code: result.code || "ADMIN_ASSIGNMENT_FAILED",
        message: result.message,
        ...(result.stockShortages ? { stockShortages: result.stockShortages } : {}),
      });
    }
    return res.json({
      success: true,
      message: `Order assigned to ${result.distributor?.name || "the selected distributor"}.`,
      assignment: result.assignment,
      distributor: result.distributor?.name,
    });
  } catch (error) {
    console.error("adminAssignFailedOrder error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ADMIN_ASSIGNMENT_FAILED",
      message: error.message || "Order could not be assigned.",
    });
  }
};

const adminReassignOrder = async (req, res) => {
  const assignmentId = String(req.body?.assignmentId || "").trim();
  const distributorId = String(req.body?.distributorId || "").trim();
  const reason = String(req.body?.reason || "").trim();
  if (!assignmentId || !distributorId || reason.length < 10 || reason.length > 500) {
    return res.status(400).json({
      success: false,
      code: "INVALID_ADMIN_REASSIGNMENT",
      message: "Assignment, distributor, and a reason between 10 and 500 characters are required.",
    });
  }

  try {
    const assignment = await prisma.orderAssignment.findUnique({
      where: { id: assignmentId },
    });
    if (!assignment?.distributorId || assignment.manufacturerId) {
      return res.status(409).json({
        success: false,
        code: "DISTRIBUTOR_ASSIGNMENT_REQUIRED",
        message: "Only an existing distributor assignment can be rerouted through this operation.",
      });
    }

    const [order, delivery] = await Promise.all([
      prisma.order.findUnique({ where: { id: assignment.orderId } }),
      prisma.deliveryOrder.findUnique({ where: { orderId: assignment.orderId } }),
    ]);
    if (
      !order ||
      order.assignmentId !== assignment.id ||
      !["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(order.orderType || "").toUpperCase()) ||
      String(order.status || "").toLowerCase() === "cancelled"
    ) {
      return res.status(409).json({
        success: false,
        code: "ORDER_NOT_REROUTABLE",
        message: "This order is not an active customer order with the current assignment.",
      });
    }
    const submissionAttempt = delivery
      ? await prisma.ncmRequestAttempt.findFirst({
          where: ncmHandoffAttemptWhere(delivery.id),
          select: { id: true },
        })
      : null;
    if (!canAdminReassignBeforeDispatch({
      status: assignment.status,
      hasCarrierHandoff: hasNcmCarrierHandoff({ delivery, attempt: submissionAttempt }),
      dispatchedAt: assignment.dispatchedAt,
    })) {
      return res.status(409).json({
        success: false,
        code: "ORDER_FULFILLMENT_LOCKED",
        message: "Reassignment is allowed before distributor dispatch or NCM pickup creation.",
      });
    }
    if (assignment.distributorId === distributorId) {
      return res.status(400).json({
        success: false,
        code: "SAME_DISTRIBUTOR_SELECTED",
        message: "Select a different distributor to reroute this assignment.",
      });
    }

    const selection = await selectDistributorForOrder({
      address: parseJSON(order.address, {}),
      items: order.items,
      preferredDistributorId: distributorId,
      forcePreferredDistributorId: true,
    });
    if (!selection.success) {
      return res.status(selection.code === "DISTRIBUTOR_NOT_ELIGIBLE" ? 400 : 409).json({
        success: false,
        code: selection.code || "DISTRIBUTOR_STOCK_UNAVAILABLE",
        message: selection.message,
        ...(selection.stockShortages ? { stockShortages: selection.stockShortages } : {}),
      });
    }

    const { selected, requirements, productIds } = selection;
    if (delivery && !selected.ncmPickupBranch) {
      return res.status(409).json({
        success: false,
        code: "NCM_PICKUP_BRANCH_REQUIRED",
        message: "Configure an NCM pickup branch for the selected hub before reassigning this prepared NCM order.",
      });
    }
    const result = await prisma.$transaction(async (tx) => {
      const currentAssignment = await tx.orderAssignment.findUnique({ where: { id: assignmentId } });
      const currentOrder = await tx.order.findUnique({ where: { id: assignment.orderId } });
      const currentDelivery = await tx.deliveryOrder.findUnique({
        where: { orderId: assignment.orderId },
        select: { id: true, state: true, ncmOrderId: true, distributorId: true },
      });
      const currentSubmissionAttempt = currentDelivery
        ? await tx.ncmRequestAttempt.findFirst({
            where: ncmHandoffAttemptWhere(currentDelivery.id),
            select: { id: true },
          })
        : null;
      if (
        !currentAssignment ||
        currentAssignment.status !== assignment.status ||
        currentAssignment.distributorId !== assignment.distributorId ||
        currentAssignment.manufacturerId ||
        !currentOrder ||
        currentOrder.assignmentId !== assignmentId ||
        !["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(currentOrder.orderType || "").toUpperCase()) ||
        String(currentOrder.status || "").toLowerCase() === "cancelled" ||
        !canAdminReassignBeforeDispatch({
          status: currentAssignment.status,
          hasCarrierHandoff: hasNcmCarrierHandoff({
            delivery: currentDelivery,
            attempt: currentSubmissionAttempt,
          }),
          dispatchedAt: currentAssignment.dispatchedAt,
        })
      ) {
        throw Object.assign(new Error("The assignment changed or advanced while reassignment was being prepared. Refresh and retry."), {
          code: "ORDER_REASSIGNMENT_CONFLICT",
          statusCode: 409,
        });
      }

      const activeDistributor = await tx.distributor.findFirst({
        where: { id: selected.id, status: "ACTIVE", isActive: true },
        select: { id: true },
      });
      if (!activeDistributor) {
        throw Object.assign(new Error("The selected distributor is no longer active. Refresh and retry."), {
          code: "DISTRIBUTOR_INACTIVE",
          statusCode: 409,
        });
      }

      for (const requirement of requirements) {
        let remaining = requirement.qty;
        const balances = await tx.inventoryBalance.findMany({
          where: {
            location: {
              distributorId: selected.id,
              kind: "DISTRIBUTOR",
              inventoryOwner: "PLATFORM",
              isActive: true,
            },
            inventorySku: {
              productId: requirement.productId,
              isActive: true,
              sizeKey: normalizeSkuKey(requirement.size),
              colorKey: normalizeSkuKey(requirement.color),
            },
          },
          orderBy: { id: "asc" },
        });
        for (const balance of balances) {
          const available = Math.max(0, balance.quantityOnHand - balance.reservedQuantity);
          const reserveQuantity = Math.min(remaining, available);
          if (!reserveQuantity) continue;
          const reserved = await tx.inventoryBalance.updateMany({
            where: {
              id: balance.id,
              reservedQuantity: balance.reservedQuantity,
              quantityOnHand: { gte: balance.reservedQuantity + reserveQuantity },
            },
            data: { reservedQuantity: { increment: reserveQuantity } },
          });
          if (reserved.count !== 1) {
            throw Object.assign(new Error("The selected distributor's stock changed. Refresh and retry."), {
              code: "DISTRIBUTOR_STOCK_CHANGED",
              statusCode: 409,
            });
          }
          remaining -= reserveQuantity;
          if (!remaining) break;
        }
        if (remaining) {
          throw Object.assign(new Error("The selected distributor no longer has enough available stock."), {
            code: "DISTRIBUTOR_STOCK_CHANGED",
            statusCode: 409,
          });
        }
      }

      for (const requirement of requirements) {
        let remaining = requirement.qty;
        const balances = await tx.inventoryBalance.findMany({
          where: {
            location: {
              distributorId: assignment.distributorId,
              kind: "DISTRIBUTOR",
              inventoryOwner: "PLATFORM",
            },
            inventorySku: {
              productId: requirement.productId,
              sizeKey: normalizeSkuKey(requirement.size),
              colorKey: normalizeSkuKey(requirement.color),
            },
          },
          orderBy: { id: "asc" },
        });
        for (const balance of balances) {
          const releaseQuantity = Math.min(remaining, balance.reservedQuantity);
          if (!releaseQuantity) continue;
          const released = await tx.inventoryBalance.updateMany({
            where: {
              id: balance.id,
              reservedQuantity: balance.reservedQuantity,
              quantityOnHand: { gte: balance.reservedQuantity },
            },
            data: { reservedQuantity: { decrement: releaseQuantity } },
          });
          if (released.count !== 1) {
            throw Object.assign(new Error("The previous distributor's reservation changed. Refresh and retry."), {
              code: "ORDER_RESERVATION_CONFLICT",
              statusCode: 409,
            });
          }
          remaining -= releaseQuantity;
          if (!remaining) break;
        }
        if (remaining) {
          throw Object.assign(new Error("The previous distributor's stock reservation does not match the order quantity."), {
            code: "ORDER_RESERVATION_MISMATCH",
            statusCode: 409,
          });
        }
      }

      const claimed = await tx.orderAssignment.updateMany({
        where: {
          id: assignmentId,
          orderId: assignment.orderId,
          status: assignment.status,
          distributorId: assignment.distributorId,
          manufacturerId: null,
        },
        data: {
          distributorId: selected.id,
          manufacturerId: null,
          status: "assigned",
          assignedAt: new Date(),
          acceptedAt: null,
          rejectionReason: null,
        },
      });
      if (claimed.count !== 1) {
        throw Object.assign(new Error("The assignment changed during reassignment. Refresh and retry."), {
          code: "ORDER_REASSIGNMENT_CONFLICT",
          statusCode: 409,
        });
      }
      const orderUpdated = await tx.order.updateMany({
        where: {
          id: order.id,
          assignmentId: assignment.id,
          status: currentOrder.status,
          fulfillmentStatus: currentOrder.fulfillmentStatus,
        },
        data: {
          distributorId: selected.id,
          fulfillmentStatus: "assigned",
          status: "Order Placed",
        },
      });
      if (orderUpdated.count !== 1) {
        throw Object.assign(new Error("The order changed during reassignment. Refresh and retry."), {
          code: "ORDER_REASSIGNMENT_CONFLICT",
          statusCode: 409,
        });
      }
      if (currentDelivery) {
        const deliveryUpdated = await tx.deliveryOrder.updateMany({
          where: {
            id: currentDelivery.id,
            state: currentDelivery.state,
            ncmOrderId: null,
          },
          data: {
            distributorId: selected.id,
            assignmentId: assignment.id,
            originBranchName: selected.ncmPickupBranch,
          },
        });
        if (deliveryUpdated.count !== 1) {
          throw Object.assign(new Error("The prepared NCM delivery changed during reassignment. Refresh and retry."), {
            code: "ORDER_REASSIGNMENT_CONFLICT",
            statusCode: 409,
          });
        }
      }

      const attachedCard = await tx.marketingCardOrder.findUnique({
        where: { orderId: order.id },
        include: { card: true },
      });
      const releasedMarketingCard = Boolean(attachedCard?.card);
      if (attachedCard?.card) {
        if (attachedCard.card.physicalStatus !== "ATTACHED") {
          throw Object.assign(new Error("The order's marketing card is not in the attached state. Resolve its card status before reassignment."), {
            code: "MARKETING_CARD_STATE_CONFLICT",
            statusCode: 409,
          });
        }
        const cardReleased = await tx.marketingCard.updateMany({
          where: {
            id: attachedCard.cardId,
            physicalStatus: "ATTACHED",
          },
          data: {
            physicalStatus: "AVAILABLE",
            reservedAt: null,
            attachedAt: null,
          },
        });
        if (cardReleased.count !== 1) {
          throw Object.assign(new Error("The attached marketing card changed during reassignment. Refresh and retry."), {
            code: "MARKETING_CARD_STATE_CONFLICT",
            statusCode: 409,
          });
        }
        await tx.marketingCardOrder.delete({ where: { id: attachedCard.id } });
        await tx.marketingCardEvent.create({
          data: {
            cardId: attachedCard.cardId,
            eventType: "CARD_RELEASED_AFTER_ORDER_REASSIGNMENT",
            actorId: req.auth?.accountId || null,
            actorRole: "ADMIN",
            fromStatus: "ATTACHED",
            toStatus: "AVAILABLE",
            referenceId: order.id,
            metadata: {
              fromDistributorId: assignment.distributorId,
              toDistributorId: selected.id,
              reason,
            },
          },
        });
      }
      await Promise.all(productIds.map((productId) =>
        syncProductStock(productId, { client: tx, throwOnError: true })
      ));

      await recordSystemAudit(auditActorContext(req, "ADMIN"), {
        action: "ORDER_ADMIN_REASSIGNED_DISTRIBUTOR",
        entityType: "Order",
        entityId: order.id,
        beforeState: {
          distributorId: assignment.distributorId,
          assignmentStatus: assignment.status,
          fulfillmentStatus: order.fulfillmentStatus,
        },
        afterState: {
          distributorId: selected.id,
          assignmentStatus: "assigned",
          fulfillmentStatus: "assigned",
          reason,
        },
      }, { client: tx });

      const reassignedAssignment = await tx.orderAssignment.findUnique({
        where: { id: assignmentId },
        include: { distributor: { select: { id: true, name: true } } },
      });
      return { assignment: reassignedAssignment, releasedMarketingCard };
    }, { isolationLevel: "Serializable" });

    const distributorName = result.assignment.distributor?.name || "the selected distributor";
    return res.json({
      success: true,
      message: result.releasedMarketingCard
        ? `Order reassigned to ${distributorName}. The previous marketing card is available in its existing distributor's inventory; attach a replacement before handoff.`
        : `Order reassigned to ${distributorName}.`,
      assignment: result.assignment,
      marketingCardReleased: result.releasedMarketingCard,
    });
  } catch (error) {
    console.error("adminReassignOrder error:", error);
    const serializationConflict = error.code === "P2034";
    return res.status(error.statusCode || (serializationConflict ? 409 : 500)).json({
      success: false,
      code: serializationConflict ? "ORDER_REASSIGNMENT_CONFLICT" : error.code || "ADMIN_REASSIGNMENT_FAILED",
      message: serializationConflict
        ? "Inventory or assignment changed during reassignment. Refresh and retry."
        : error.message || "Order could not be reassigned.",
    });
  }
};

// ─── WORKSPACE: GET MY CUSTOMER-ORDER ASSIGNMENTS ────────────────────────────
const getMyAssignments = async (req, res) => {
  try {
    const distributorId = req.distributorId;
    const manufacturerId = distributorId ? null : (req.manufacturerId || req.body?.manufacturerId);
    if (!distributorId && !manufacturerId) {
      return res.status(403).json({ success: false, message: "No active assignment workspace is available." });
    }
    const { status } = req.query;
    const pagination = getPagination(req.query);

    const where = distributorId
      ? { distributorId }
      : { manufacturerId };
    if (status && status !== "all") {
      where.status = status;
    }

    const [assignments, total] = await prisma.$transaction([
      prisma.orderAssignment.findMany({
        where,
        orderBy: { assignedAt: "desc" },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          manufacturer: {
            select: { id: true, name: true, city: true, phone: true, qualityRating: true },
          },
          distributor: {
            select: {
              id: true,
              name: true,
              city: true,
              phone: true,
              district: true,
              ncmPickupBranch: true,
              pickupAddress: true,
              pickupContactName: true,
              pickupContactPhone: true,
              locations: {
                where: { isActive: true },
                select: { district: true },
              },
            },
          },
        },
      }),
      prisma.orderAssignment.count({ where }),
    ]);

    const orderIds = assignments.map((a) => a.orderId);
    const [orders, deliveryOrders] = await Promise.all([
      prisma.order.findMany({
        where: { id: { in: orderIds } },
        include: { assignedGift: true },
      }),
      prisma.deliveryOrder.findMany({
        where: { orderId: { in: orderIds } },
        include: {
          events: {
            orderBy: { occurredAt: "desc" },
            take: 10,
            select: {
              id: true,
              eventType: true,
              fromState: true,
              toState: true,
              ncmStatus: true,
              occurredAt: true,
              payloadJson: true,
            },
          },
        },
      }),
    ]);

    const deliveryIds = deliveryOrders.map((delivery) => delivery.id);
    const ncmAttempts = deliveryIds.length
      ? await prisma.ncmRequestAttempt.findMany({
          where: { deliveryOrderId: { in: deliveryIds }, operation: "CREATE_ORDER" },
          orderBy: { attemptNumber: "desc" },
          select: { deliveryOrderId: true, attemptNumber: true, result: true, errorCode: true, errorMessage: true, startedAt: true, finishedAt: true },
        })
      : [];
    const ncmAttemptsByDelivery = {};
    ncmAttempts.forEach((attempt) => {
      (ncmAttemptsByDelivery[attempt.deliveryOrderId] ||= []).push(attempt);
    });
    const deliveryComments = deliveryIds.length
      ? await prisma.deliveryComment.findMany({
          where: { deliveryOrderId: { in: deliveryIds } },
          orderBy: { createdAt: "desc" },
          take: 100,
        })
      : [];
    const commentsMap = {};
    deliveryComments.forEach((comment) => {
      (commentsMap[comment.deliveryOrderId] ||= []).push(comment);
    });

    const orderMap = {};
    orders.forEach((o) => {
      const items = parseJSON(o.items, []);
      const address = parseJSON(o.address, {});
      orderMap[o.id] = {
        ...o,
        items,
        address,
        date: Number(o.date),
        fulfillmentBenefits: buildFulfillmentBenefits(o, items),
      };
    });

    const deliveryMap = {};
    deliveryOrders.forEach((d) => {
      deliveryMap[d.orderId] = {
        ...d,
        ncmRequestAttempts: ncmAttemptsByDelivery[d.id] || [],
      };
    });

    const enriched = assignments.map((a) => ({
      ...a,
      manufacturer: a.manufacturer ? { ...a.manufacturer, businessName: a.manufacturer.name } : null,
      distributor: a.distributor || null,
      order: orderMap[a.orderId] || null,
      delivery: deliveryMap[a.orderId]
        ? { ...deliveryMap[a.orderId], comments: commentsMap[deliveryMap[a.orderId].id] || [] }
        : null,
      createdAt: a.assignedAt,
    }));

    res.json(paginatedResponse("assignments", enriched, pagination, total));
  } catch (error) {
    console.error("getMyAssignments error:", error);
    res.json({ success: false, message: error.message });
  }
};

const getUnassignedOrders = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const where = {
      assignmentId: null,
      orderType: { in: ["ONLINE_STORE", "ADMIN_DIRECT"] },
      status: { not: "Cancelled" },
    };
    const [orders, total] = await prisma.$transaction([
      prisma.order.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }, { date: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        select: {
          id: true,
          orderReference: true,
          items: true,
          address: true,
          amount: true,
          status: true,
          orderType: true,
          fulfillmentStatus: true,
          date: true,
        },
      }),
      prisma.order.count({ where }),
    ]);
    const serializedOrders = orders.map((order) => ({
      ...order,
      items: parseJSON(order.items, []),
      address: parseJSON(order.address, {}),
      date: Number(order.date),
      allocationFailed:
        String(order.orderType || "").toUpperCase() === "ONLINE_STORE" &&
        String(order.fulfillmentStatus || "").toUpperCase() === "PENDING_ASSIGNMENT",
    }));
    return res.json(paginatedResponse("orders", serializedOrders, pagination, total));
  } catch (error) {
    console.error("getUnassignedOrders error:", error);
    return res.status(500).json({ success: false, message: "Unassigned customer orders could not be loaded." });
  }
};

// ─── FULFILLMENT HUB: ACCEPT ORDER ───────────────────────────────────────────────
const acceptOrder = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.body?.distributorId;
    const manufacturerId = req.manufacturerId || req.body?.manufacturerId;
    const assignmentId = req.params?.id || req.body?.assignmentId || req.body?.id;

    const acceptedAt = new Date();
    await prisma.$transaction(async (tx) => {
      const assignment = await tx.orderAssignment.findUnique({ where: { id: assignmentId } });
      const isOwner =
        (distributorId && assignment?.distributorId === distributorId) ||
        (manufacturerId && assignment?.manufacturerId === manufacturerId) ||
        req.adminId;

      if (!assignment || !isOwner) {
        const error = new Error("Assignment not found");
        error.statusCode = 404;
        throw error;
      }

      const deliveryExists = await tx.deliveryOrder.findUnique({ where: { orderId: assignment.orderId } });
      if (deliveryExists || !canAdminReassignAssignment({ status: assignment.status, hasDeliveryOrder: Boolean(deliveryExists) })) {
        const error = new Error("This order is already in fulfillment or has moved to delivery handoff and cannot be re-routed.");
        error.statusCode = 409;
        throw error;
      }

      const order = await tx.order.findUnique({ where: { id: assignment.orderId } });
      if (!order) {
        const error = new Error("Assigned order not found");
        error.statusCode = 404;
        throw error;
      }

      const items = parseJSON(order.items, []);
      let acceptedItems = items;

      if (manufacturerId && !distributorId) {
        const productIds = [...new Set(items.map((item) => item.productId || item._id || item.id).filter(Boolean))];
        const inventoryRows = await tx.manufacturerInventory.findMany({
          where: { manufacturerId, productId: { in: productIds } },
        });
        const costSnapshottedItems = createManufacturerCostSnapshot({ items, inventoryRows, acceptedAt });
        acceptedItems = [];
        for (let index = 0; index < costSnapshottedItems.length; index += 1) {
          const item = costSnapshottedItems[index];
          const productionAllocation = await allocateProductionLayersForOrderItem({
            tx,
            orderId: order.id,
            itemIndex: index,
            manufacturerId,
            item,
          });
          acceptedItems.push({
            ...item,
            legacyUnitCogsVatInclusiveAtAcceptance: item.agreedUnitCogsVatInclusiveAtAcceptance,
            ...productionAllocation,
          });
        }
      }

      const claimed = await tx.orderAssignment.updateMany({
        where: { id: assignmentId, status: assignment.status },
        data: { status: "accepted", acceptedAt },
      });
      if (claimed.count !== 1) {
        const error = new Error("Assignment changed while it was being accepted. Refresh and try again.");
        error.statusCode = 409;
        throw error;
      }

      await tx.order.update({
        where: { id: assignment.orderId },
        data: { items: acceptedItems, fulfillmentStatus: "accepted", status: "In Production" },
      });
      await recordSystemAudit(auditActorContext(
        req,
        req.adminControlReason ? "ADMIN" : distributorId ? "DISTRIBUTOR" : "MANUFACTURER",
      ), {
        action: "ORDER_ACCEPTED_FOR_FULFILLMENT",
        entityType: "Order",
        entityId: assignment.orderId,
        beforeState: {
          fulfillmentStatus: order.fulfillmentStatus,
          status: order.status,
        },
        afterState: {
          fulfillmentStatus: "accepted",
          status: "In Production",
          ...(req.adminControlReason ? { adminReason: req.adminControlReason } : {}),
        },
      }, { client: tx });
    });

    res.json({ success: true, message: "Order accepted for fulfillment!" });
  } catch (error) {
    console.error("acceptOrder error:", error);
    res.status(error.statusCode || 400).json({ success: false, message: error.message, ...(error.code ? { code: error.code } : {}) });
  }
};

// ─── FULFILLMENT HUB: REJECT ORDER ───────────────────────────────────────────────
const rejectOrder = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.body?.distributorId;
    const manufacturerId = req.manufacturerId || req.body?.manufacturerId;
    const assignmentId = req.params?.id || req.body?.assignmentId || req.body?.id;
    const reason = req.body?.reason || req.body?.rejectionReason;

    const assignment = await prisma.orderAssignment.findUnique({ where: { id: assignmentId } });
    const isOwner =
      (distributorId && assignment?.distributorId === distributorId) ||
      (manufacturerId && assignment?.manufacturerId === manufacturerId) ||
      req.adminId;

    if (!assignment || !isOwner)
      return res.json({ success: false, message: "Assignment not found" });

    const deliveryExists = await prisma.deliveryOrder.findUnique({ where: { orderId: assignment.orderId } });
    if (!canManufacturerRejectAssignment({ status: assignment.status, hasDeliveryOrder: Boolean(deliveryExists) })) {
      return res.status(409).json({
        success: false,
        message: "This order is already accepted or already assigned to a delivery partner. Only the admin can reassign it.",
      });
    }

    await prisma.$transaction(async (tx) => {
      const orderBefore = await tx.order.findUnique({
        where: { id: assignment.orderId },
        select: { fulfillmentStatus: true, status: true },
      });
      if (manufacturerId) {
        await tx.manufacturer.update({
          where: { id: manufacturerId },
          data: { rejectionCount: { increment: 1 } },
        }).catch(() => null);
      }
      await tx.orderAssignment.update({
        where: { id: assignmentId },
        data: { status: "rejected", rejectionReason: reason || "No capacity" },
      });
      await tx.order.update({
        where: { id: assignment.orderId },
        data: { fulfillmentStatus: "rejected", status: "Rejected by Hub" },
      });
      await recordSystemAudit(auditActorContext(req, distributorId ? "DISTRIBUTOR" : "MANUFACTURER"), {
        action: "ORDER_REJECTED_BY_HUB",
        entityType: "Order",
        entityId: assignment.orderId,
        beforeState: {
          fulfillmentStatus: orderBefore?.fulfillmentStatus || null,
          status: orderBefore?.status || null,
        },
        afterState: {
          fulfillmentStatus: "rejected",
          status: "Rejected by Hub",
        },
      }, { client: tx });
    });

    res.json({ success: true, message: "Order rejected. Admin or allocation engine will reassign this order." });
  } catch (error) {
    console.error("rejectOrder error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ─── FULFILLMENT HUB: UPDATE ASSIGNMENT STATUS ───────────────────────────────────
const updateAssignmentStatus = async (req, res) => {
  try {
    const distributorId = req.distributorId || req.body?.distributorId;
    const manufacturerId = req.manufacturerId || req.body?.manufacturerId;
    const assignmentId = req.params?.id || req.body?.assignmentId || req.body?.id;
    const {
      status,
      packagingNotes,
      packageWeight,
      packageDimensions,
      productType,
      productDescription,
      packageType,
      isFragile,
      deliveryInstruction,
      instruction,
      packagingChecklist,
      billMedium,
      paperBillRequested,
      paperBillNumber,
    } = req.body;

    const normalizedStatus = String(status || "").toLowerCase();
    const adminControlReason = req.adminControlReason || "";
    const allowedStatuses = new Set(["assigned", "accepted", "preparing", "quality_check", "letter_ready", "checklist_complete", "packed", "package_details_complete"]);
    if (!allowedStatuses.has(normalizedStatus)) {
      return res.status(400).json({
        success: false,
        message: "Carrier delivery states are controlled by the NCM integration. Use the dedicated ready-for-delivery action for handoff.",
      });
    }

    const assignment = await prisma.orderAssignment.findUnique({ where: { id: assignmentId } });
    const isOwner =
      (distributorId && assignment?.distributorId === distributorId) ||
      (manufacturerId && assignment?.manufacturerId === manufacturerId) ||
      req.adminId;

    if (!assignment || !isOwner)
      return res.json({ success: false, message: "Assignment not found" });

    const delivery = await prisma.deliveryOrder.findUnique({
      where: { orderId: assignment.orderId },
      select: { ncmOrderId: true, state: true, pickedUpAt: true, deliveredAt: true },
    });
    const lockedStatuses = new Set([
      "on_hold",
      "ready_for_pickup",
      "picked_up",
      "in_transit",
      "arrived_at_destination",
      "out_for_delivery",
      "delivered",
      "return_requested",
    ]);
    const deliveryHasBeenBooked = Boolean(
      delivery?.ncmOrderId ||
      delivery?.pickedUpAt ||
      delivery?.deliveredAt ||
      ["SUBMISSION_PENDING", "NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "PICKED_UP", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED"]
        .includes(String(delivery?.state || "").toUpperCase())
    );
    if (
      lockedStatuses.has(String(assignment.status || "").toLowerCase()) ||
      deliveryHasBeenBooked ||
      (req.adminControlReason && delivery)
    ) {
      return res.status(409).json({
        success: false,
        code: "ORDER_FULFILLMENT_LOCKED",
        message: "This order is in the delivery queue or has been handed to the delivery partner. Its fulfillment details are read-only.",
      });
    }

    const distributorOwnsAssignment = Boolean(assignment.distributorId);
    if (req.body?.giftInventoryId) {
      return res.status(400).json({
        success: false,
        message: "Gift selection is managed automatically for distributor checkout fulfillment.",
      });
    }

    const existingNotes = parseNotes(assignment.notes);

    const updateData = { status: normalizedStatus };
    const payload = {
      ...existingNotes,
      stitchingBrandingCompleted: req.body.stitchingBrandingCompleted !== undefined
        ? Boolean(req.body.stitchingBrandingCompleted)
        : existingNotes.stitchingBrandingCompleted,
      packageWeight: packageWeight !== undefined ? packageWeight : existingNotes.packageWeight,
      packageDimensions: packageDimensions !== undefined ? packageDimensions : existingNotes.packageDimensions,
      packagingNotes: packagingNotes !== undefined ? packagingNotes : existingNotes.packagingNotes,
      productType: productType !== undefined ? productType : existingNotes.productType,
      productDescription: productDescription !== undefined ? productDescription : existingNotes.productDescription,
      packageType: packageType !== undefined ? packageType : existingNotes.packageType,
      isFragile: isFragile !== undefined ? isFragile : existingNotes.isFragile,
      deliveryInstruction: deliveryInstruction !== undefined ? deliveryInstruction : (instruction !== undefined ? instruction : existingNotes.deliveryInstruction),
      packagingChecklist: packagingChecklist !== undefined ? packagingChecklist : existingNotes.packagingChecklist,
    };
    const platformFeatures = await getPlatformFeatures();
    const transition = validateFulfillmentTransition({
      currentStatus: assignment.status === "PENDING_ACCEPTANCE" ? "assigned" : assignment.status,
      nextStatus: normalizedStatus,
      notes: assignment.notes,
      packageData: payload,
      workflowType: distributorOwnsAssignment ? "DISTRIBUTOR" : "MANUFACTURER",
      features: platformFeatures,
    });
    if (!transition.valid) {
      return res.status(409).json({ success: false, message: transition.message });
    }
    if (adminControlReason && transition.direction === "backward") {
      return res.status(409).json({
        success: false,
        code: "ADMIN_FULFILLMENT_ROLLBACK_NOT_ALLOWED",
        message: "Admin fulfillment control may advance only to the next validated stage. Use the fulfillment correction workflow for a rollback.",
      });
    }
    if (Object.keys(payload).some((key) => payload[key] !== undefined)) {
      updateData.notes = JSON.stringify(payload);
    }

    let paperBillAuditState = null;
    await prisma.$transaction(async (tx) => {
      const orderBefore = await tx.order.findUnique({
        where: { id: assignment.orderId },
        select: { fulfillmentStatus: true, date: true, userId: true, orderReference: true, orderType: true, items: true },
      });
      if ((adminControlReason || distributorOwnsAssignment) && !orderBefore) {
        throw Object.assign(new Error("Order not found for the fulfillment update."), {
          code: "ORDER_NOT_FOUND",
          statusCode: 404,
        });
      }
      if (["checklist_complete", "packed", "package_details_complete"].includes(normalizedStatus)) {
        try {
          await ensureOrderCardAttached({
            tx,
            orderId: assignment.orderId,
            manufacturerId: distributorOwnsAssignment ? undefined : manufacturerId,
            distributorId: distributorOwnsAssignment
              ? (adminControlReason ? assignment.distributorId : distributorId)
              : undefined,
          });
        } catch (error) {
          error.code = error.code || "MARKETING_CARD_VALIDATION_FAILED";
          error.cardValidationStatusCode = ["MARKETING_CARD_REQUIRED", "MARKETING_CARD_REATTACH_REQUIRED"].includes(error.code) ? 409 : 400;
          throw error;
        }
      }
      let nextOrderItems = null;
      if (distributorOwnsAssignment) {
        const currentAssignment = await tx.orderAssignment.findUnique({
          where: { id: assignmentId },
          select: {
            status: true,
            paperBillStatus: true,
            paperBillRequested: true,
            paperBillNumber: true,
            paperBillDocumentType: true,
          },
        });
        if (!currentAssignment) {
          throw Object.assign(new Error("Assignment not found while recording the customer bill choice."), {
            code: "ASSIGNMENT_NOT_FOUND",
            statusCode: 404,
          });
        }
        if (normalizedStatus === "checklist_complete") {
          await assertDistributorOrderScansComplete({
            tx,
            distributorId: assignment.distributorId,
            contextType: "ORDER_PICK",
            contextId: assignment.id,
          });
          if (orderBefore.orderType !== "DIRECT_DISTRIBUTOR") {
            nextOrderItems = await includeScannedOrderPickUnitIds({
              tx,
              distributorId: assignment.distributorId,
              assignmentId: assignment.id,
              items: parseJSON(orderBefore.items, []),
            });
          }
        } else if (["assigned", "accepted", "preparing", "quality_check", "letter_ready"].includes(normalizedStatus)) {
          const currentItems = parseJSON(orderBefore.items, []);
          if (currentItems.some((item) => Array.isArray(item?.inventoryUnitIds) || Array.isArray(item?.inventoryUnitCodes))) {
            nextOrderItems = currentItems.map((item) => {
              const cleaned = { ...item };
              delete cleaned.inventoryUnitIds;
              delete cleaned.inventoryUnitCodes;
              return cleaned;
            });
          }
        }
        if (["packed", "package_details_complete"].includes(normalizedStatus) &&
            currentAssignment.paperBillStatus === "NOT_SELECTED") {
          throw Object.assign(new Error("Record whether the customer requested a physical bill before packing or dispatch."), {
            code: "PAPER_BILL_CHOICE_REQUIRED",
            statusCode: 409,
          });
        }
        if (normalizedStatus === "checklist_complete") {
          const requestedMedium = String(billMedium || "").trim().toUpperCase();
          if (
            requestedMedium &&
            !["PHYSICAL", "ELECTRONIC", "NONE"].includes(requestedMedium) &&
            !(requestedMedium === "LEGACY_NO_PHYSICAL" && currentAssignment.paperBillStatus !== "NOT_SELECTED")
          ) {
            throw Object.assign(new Error("Bill medium must be PHYSICAL, ELECTRONIC, or NONE."), {
              code: "INVALID_BILL_MEDIUM",
              statusCode: 400,
            });
          }
          let selectedMedium = null;
          if (["PHYSICAL", "ELECTRONIC", "NONE"].includes(requestedMedium)) {
            selectedMedium = requestedMedium;
          } else if (
            requestedMedium === "LEGACY_NO_PHYSICAL" &&
            currentAssignment.paperBillStatus !== "NOT_SELECTED"
          ) {
            selectedMedium = "LEGACY_NO_PHYSICAL";
          } else if (typeof paperBillRequested === "boolean") {
            selectedMedium = paperBillRequested ? "PHYSICAL" : "NONE";
          }
          if (!selectedMedium) {
            throw Object.assign(new Error("Choose a physical bill, electronic e-bill, or no statutory bill before completing the packing checklist."), {
              code: "BILL_MEDIUM_REQUIRED",
              statusCode: 400,
            });
          }
          const wantsPhysicalBill = selectedMedium === "PHYSICAL";
          const sellerTaxTreatment = await resolveSellerTaxTreatment(
            new Date(Number(orderBefore.date)),
            { client: tx },
          );
          const documentType = sellerTaxTreatment.taxStatus === "VAT_REGISTERED"
            ? "VAT_TAX_INVOICE"
            : sellerTaxTreatment.taxStatus === "PAN_ONLY"
              ? "PAN_BILL"
              : "INTERNAL_SALES_RECORD";
          const normalizedPaperNumber = String(paperBillNumber || "").trim();
          if (currentAssignment.paperBillStatus !== "NOT_SELECTED") {
            const existingMedium = currentAssignment.billMedium === "NOT_SELECTED"
              ? currentAssignment.paperBillRequested ? "PHYSICAL" : "LEGACY_NO_PHYSICAL"
              : currentAssignment.billMedium;
            const sameChoice = existingMedium === selectedMedium &&
              Boolean(currentAssignment.paperBillDocumentType) &&
              (wantsPhysicalBill
                ? currentAssignment.paperBillNumber === normalizedPaperNumber
                : !currentAssignment.paperBillNumber);
            if (!sameChoice) {
              throw Object.assign(new Error("The recorded bill medium is immutable. Use the return/reversal workflow to correct an issued document."), {
                code: "BILL_MEDIUM_IMMUTABLE",
                statusCode: 409,
              });
            }
          } else {
            if (selectedMedium !== "NONE" && sellerTaxTreatment.taxStatus === "UNREGISTERED") {
              throw Object.assign(new Error("A statutory bill cannot be selected while the business is unregistered."), {
                code: "STATUTORY_BILLING_UNAVAILABLE",
                statusCode: 409,
              });
            }
            const billDetails = wantsPhysicalBill
              ? await validatePaperBillChoice({
                client: tx,
                distributorId: assignment.distributorId,
                documentType,
                billNumber: normalizedPaperNumber,
                assignmentId,
                taxPoint: new Date(Number(orderBefore.date)),
              })
              : {
                paperBillAllocationId: null,
                paperBillNumber: null,
                paperBillDocumentType: documentType,
              };
            const issuedAt = wantsPhysicalBill ? new Date() : null;
            const billStatus = selectedMedium === "PHYSICAL"
              ? "ISSUED"
              : selectedMedium === "ELECTRONIC"
                ? "ELECTRONIC_PENDING"
                : "NO_PHYSICAL_COPY";
            const billIssuedBy = wantsPhysicalBill
              ? String(req.auth?.accountId || req.auth?.userId || distributorId).slice(0, 191)
              : null;
            const choiceClaim = await tx.orderAssignment.updateMany({
              where: {
                id: assignmentId,
                status: assignment.status,
                paperBillStatus: "NOT_SELECTED",
              },
              data: {
                billMedium: selectedMedium,
                paperBillRequested: wantsPhysicalBill,
                paperBillStatus: billStatus,
                ...billDetails,
                paperBillIssuedAt: issuedAt,
                paperBillIssuedBy: billIssuedBy,
              },
            });
            if (choiceClaim.count !== 1) {
              throw Object.assign(new Error("The physical bill choice changed concurrently. Refresh the order and try again."), {
                code: "PAPER_BILL_CHOICE_CONFLICT",
                statusCode: 409,
              });
            }
            paperBillAuditState = {
              billMedium: selectedMedium,
              paperBillRequested: wantsPhysicalBill,
              paperBillStatus: billStatus,
              ...billDetails,
            };
          }
        }
      }
      if (distributorOwnsAssignment && normalizedStatus === "letter_ready") {
        await autoAssignGiftForCheckout({ orderId: assignment.orderId, client: tx });
      }
      if (adminControlReason) {
        const assignmentUpdate = await tx.orderAssignment.updateMany({
          where: { id: assignmentId, status: assignment.status },
          data: updateData,
        });
        if (assignmentUpdate.count !== 1) {
          throw Object.assign(new Error("Assignment changed during the Admin fulfillment update. Refresh and retry."), {
            code: "ORDER_FULFILLMENT_CONFLICT",
            statusCode: 409,
          });
        }
        const orderUpdate = await tx.order.updateMany({
          where: { id: assignment.orderId, fulfillmentStatus: orderBefore?.fulfillmentStatus },
          data: {
            fulfillmentStatus: normalizedStatus,
            ...(nextOrderItems ? { items: nextOrderItems } : {}),
          },
        });
        if (orderUpdate.count !== 1) {
          throw Object.assign(new Error("Order changed during the Admin fulfillment update. Refresh and retry."), {
            code: "ORDER_FULFILLMENT_CONFLICT",
            statusCode: 409,
          });
        }
      } else {
        await tx.orderAssignment.update({ where: { id: assignmentId }, data: updateData });
        await tx.order.update({
          where: { id: assignment.orderId },
          data: {
            fulfillmentStatus: normalizedStatus,
            ...(nextOrderItems ? { items: nextOrderItems } : {}),
          },
        });
      }
      if (orderBefore?.userId && normalizedStatus !== "letter_ready") {
        await createCustomerOrderNotification(tx, {
          customerProfileId: orderBefore.userId,
          category: "ORDER_STATUS",
          title: "Order fulfillment update",
          message: `Your order ${orderBefore.orderReference || assignment.orderId} is now ${normalizedStatus.replace(/_/g, " ")}.`,
          href: "/orders",
          entityType: "Order",
          entityId: assignment.orderId,
          dedupeKey: `ORDER_FULFILLMENT_STATUS:${assignment.orderId}:${normalizedStatus}`,
        });
      }
      await recordSystemAudit(auditActorContext(req), {
        action: "ORDER_FULFILLMENT_STATUS_UPDATED",
        entityType: "Order",
        entityId: assignment.orderId,
        beforeState: {
          assignmentStatus: assignment.status,
          fulfillmentStatus: orderBefore?.fulfillmentStatus || null,
        },
        afterState: {
          assignmentStatus: normalizedStatus,
          fulfillmentStatus: normalizedStatus,
          ...(paperBillAuditState
            ? paperBillAuditState
            : {}),
          ...(adminControlReason ? { adminReason: adminControlReason } : {}),
        },
      }, { client: tx });
    });
    if (normalizedStatus === "packed") {
      await onOrderPacked(
        assignment.orderId,
        distributorOwnsAssignment ? undefined : assignment.manufacturerId,
        distributorOwnsAssignment ? assignment.distributorId : undefined,
      );
      await releaseUnfulfilledGiftForPackedCheckout({ orderId: assignment.orderId });
    }

    res.json({ success: true, message: `Status updated to ${status}` });
  } catch (error) {
    console.error("updateAssignmentStatus error:", error);
    const paperBillConflict = error.code === "P2002" && paperBillNumber;
    const statusCode = error.cardValidationStatusCode ||
      (paperBillConflict ? 409 :
        error.code?.startsWith("PAPER_BILL") ? error.statusCode || 400 :
        (req.adminControlReason ? error.statusCode || 500 : 200));
    return res.status(statusCode).json({
      success: false,
      ...(paperBillConflict ? { code: "PAPER_BILL_NUMBER_ALREADY_USED" } : error.code ? { code: error.code } : {}),
      message: paperBillConflict
        ? "This physical bill number has already been recorded against another order."
        : error.message,
    });
  }
};

const adminUpdateAssignmentFulfillment = async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 10 || reason.length > 500) {
    return res.status(400).json({
      success: false,
      code: "INVALID_ADMIN_FULFILLMENT_REASON",
      message: "A fulfillment change reason between 10 and 500 characters is required.",
    });
  }
  if (req.auth?.role !== "ADMIN" || !req.adminId) {
    return res.status(403).json({
      success: false,
      code: "ADMIN_ROLE_REQUIRED",
      message: "Only an administrator can control order fulfillment.",
    });
  }
  req.adminControlReason = reason;
  const status = String(req.body?.status || "").toLowerCase();
  if (status === "accepted") {
    try {
      const assignment = await prisma.orderAssignment.findUnique({
        where: { id: req.params?.id },
        select: { id: true, distributorId: true, manufacturerId: true },
      });
      if (!assignment || (!assignment.distributorId && !assignment.manufacturerId)) {
        return res.status(404).json({
          success: false,
          code: "ORDER_ASSIGNMENT_NOT_FOUND",
          message: "An active fulfillment assignment was not found.",
        });
      }
      req.distributorId = assignment.distributorId || undefined;
      req.manufacturerId = assignment.manufacturerId || undefined;
      return acceptOrder(req, res);
    } catch (error) {
      console.error("adminUpdateAssignmentFulfillment acceptance error:", error);
      return res.status(500).json({
        success: false,
        code: "ADMIN_FULFILLMENT_UPDATE_FAILED",
        message: "Order acceptance could not be completed.",
      });
    }
  }
  return updateAssignmentStatus(req, res);
};

// ─── ADMIN: GET ALL ASSIGNMENTS ───────────────────────────────────────────────
const getAllAssignments = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const { status, manufacturerId, distributorId } = req.query;
    const where = {};
    if (status && status !== "all") where.status = status;
    if (manufacturerId) where.manufacturerId = manufacturerId;
    if (distributorId) where.distributorId = distributorId;

    const [assignments, total] = await prisma.$transaction([
      prisma.orderAssignment.findMany({
        where,
        orderBy: [{ assignedAt: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        include: {
        manufacturer: {
          select: {
            id: true,
            name: true,
            city: true,
            phone: true,
            qualityRating: true,
            ncmPickupBranch: true,
            pickupAddress: true,
            pickupContactName: true,
            pickupContactPhone: true,
            pickupWindow: true,
          },
        },
          distributor: {
            select: {
              id: true,
              name: true,
              city: true,
              phone: true,
              ncmPickupBranch: true,
              pickupAddress: true,
              pickupContactName: true,
              pickupContactPhone: true,
            },
          },
        },
      }),
      prisma.orderAssignment.count({ where }),
    ]);

    const orderIds = assignments.map((a) => a.orderId);
    const [orders, deliveryOrders] = await Promise.all([
      prisma.order.findMany({
        where: { id: { in: orderIds } },
        include: { assignedGift: true },
      }),
      prisma.deliveryOrder.findMany({
        where: { orderId: { in: orderIds } },
        include: {
          events: {
            orderBy: { occurredAt: "desc" },
            take: 10,
            select: {
              id: true,
              eventType: true,
              fromState: true,
              toState: true,
              ncmStatus: true,
              occurredAt: true,
              payloadJson: true,
            },
          },
        },
      }),
    ]);

    const deliveryIds = deliveryOrders.map((delivery) => delivery.id);
    const deliveryComments = deliveryIds.length
      ? await prisma.deliveryComment.findMany({
          where: { deliveryOrderId: { in: deliveryIds } },
          orderBy: { createdAt: "desc" },
          take: 200,
        })
      : [];
    const commentsMap = {};
    deliveryComments.forEach((comment) => {
      (commentsMap[comment.deliveryOrderId] ||= []).push(comment);
    });

    const orderMap = {};
    orders.forEach((o) => {
      const items = parseJSON(o.items, []);
      const address = parseJSON(o.address, {});
      orderMap[o.id] = {
        ...o,
        items,
        address,
        date: Number(o.date),
        fulfillmentBenefits: buildFulfillmentBenefits(o, items),
      };
    });

    const deliveryMap = {};
    deliveryOrders.forEach((d) => {
      deliveryMap[d.orderId] = d;
    });

    const enriched = assignments.map((a) => ({
      ...a,
      manufacturer: a.manufacturer ? { ...a.manufacturer, businessName: a.manufacturer.name } : null,
      distributor: a.distributor || null,
      order: orderMap[a.orderId] || null,
      delivery: deliveryMap[a.orderId]
        ? { ...deliveryMap[a.orderId], comments: commentsMap[deliveryMap[a.orderId].id] || [] }
        : null,
      createdAt: a.assignedAt,
    }));

    res.json(paginatedResponse("assignments", enriched, pagination, total));
  } catch (error) {
    console.error("getAllAssignments error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ─── GET SINGLE ASSIGNMENT WITH FULL AUDIT & DELIVERY TRAIL ───────────────────
const getAssignmentById = async (req, res) => {
  try {
    const { id } = req.params;
    const include = {
      manufacturer: {
        select: {
          id: true,
          name: true,
          city: true,
          phone: true,
          qualityRating: true,
          ncmPickupBranch: true,
          pickupAddress: true,
          pickupContactName: true,
          pickupContactPhone: true,
          pickupWindow: true,
        },
      },
      distributor: {
        select: {
          id: true,
          name: true,
          city: true,
          province: true,
          district: true,
          phone: true,
          ncmPickupBranch: true,
          pickupAddress: true,
          pickupContactName: true,
          pickupContactPhone: true,
          locations: {
            where: { isActive: true },
            select: { province: true, district: true },
          },
        },
      },
    };
    let assignment = await prisma.orderAssignment.findUnique({
      where: { id },
      include,
    });

    if (!assignment && req.distributorId) {
      assignment = await prisma.orderAssignment.findFirst({
        where: { orderId: id, distributorId: req.distributorId },
        orderBy: { assignedAt: "desc" },
        include,
      });
    }

    if (!assignment) {
      return res.status(404).json({ success: false, message: "Assignment not found" });
    }

    if (req.manufacturerId && assignment.manufacturerId !== req.manufacturerId) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }
    if (req.distributorId && assignment.distributorId !== req.distributorId) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    await reconcileNonCardGiftAssignment(assignment.orderId);

    const [order, delivery] = await Promise.all([
      prisma.order.findUnique({
        where: { id: assignment.orderId },
        include: {
          assignedGift: true,
          serializedUnitSales: {
            orderBy: { soldAt: "asc" },
            select: {
              id: true,
              soldAt: true,
              exchangeRequestId: true,
              inventoryUnit: {
                select: {
                  id: true,
                  unitCode: true,
                  inventorySku: { select: { id: true, productId: true, size: true, color: true } },
                },
              },
            },
          },
        },
      }),
      prisma.deliveryOrder.findUnique({
        where: { orderId: assignment.orderId },
        include: {
          events: {
            orderBy: { occurredAt: "asc" },
            select: {
              id: true,
              eventType: true,
              fromState: true,
              toState: true,
              ncmStatus: true,
              occurredAt: true,
              payloadJson: true,
              source: true,
            },
          },
        },
      }),
    ]);

    const comments = delivery
      ? await prisma.deliveryComment.findMany({ orderBy: { createdAt: "desc" }, where: { deliveryOrderId: delivery.id }, take: 100 })
      : [];

    const rawItems = order ? parseJSON(order.items, []) : [];
    const hasLinkedUnitsOnItems = rawItems.some((item) => Array.isArray(item.inventoryUnitIds) && item.inventoryUnitIds.length > 0);
    const scanBackedStatus = [
      "letter_ready",
      "checklist_complete",
      "packed",
      "package_details_complete",
      "on_hold",
      "ready_for_pickup",
      "picked_up",
      "dispatched",
      "on_the_way",
      "out_for_delivery",
      "customer_not_found",
      "undelivered",
      "partially_delivered",
      "delivered",
      "return_requested",
      "returned",
      "in_transit",
      "arrived_at_destination",
    ].includes(String(assignment.status || "").toLowerCase());
    let enrichedItems = rawItems;
    if (
      req.distributorId &&
      order?.orderType !== "DIRECT_DISTRIBUTOR" &&
      !hasLinkedUnitsOnItems &&
      scanBackedStatus &&
      typeof prisma.warehouseScanEvent?.findMany === "function"
    ) {
      try {
        enrichedItems = await includeScannedOrderPickUnitIds({
          tx: prisma,
          distributorId: assignment.distributorId,
          assignmentId: assignment.id,
          items: rawItems,
        });
      } catch {
        enrichedItems = rawItems;
      }
    }
    const linkedInventoryUnitIds = req.distributorId
      ? [...new Set(enrichedItems.flatMap((item) => (
        Array.isArray(item.inventoryUnitIds) ? item.inventoryUnitIds.map(String) : []
      )))]
      : [];
    const linkedInventoryUnits = linkedInventoryUnitIds.length
      ? await prisma.inventoryUnit.findMany({
          where: { id: { in: linkedInventoryUnitIds } },
          select: {
            id: true,
            unitCode: true,
            inventorySku: { select: { id: true, productId: true, sizeKey: true, colorKey: true } },
          },
        })
      : [];
    const linkedUnitById = new Map(linkedInventoryUnits.map((unit) => [String(unit.id), unit]));
    if (req.distributorId) {
      for (const item of enrichedItems) {
        const productId = String(item.productId || item._id || item.id || "");
        for (const unitId of Array.isArray(item.inventoryUnitIds) ? item.inventoryUnitIds : []) {
          const unit = linkedUnitById.get(String(unitId));
          if (!unit) {
            return res.status(409).json({
              success: false,
              message: "A QR unit linked to this order could not be found. Verify the order's scanned items before continuing.",
              code: "ORDER_UNIT_NOT_FOUND",
            });
          }
          if (
            (item.inventorySkuId && unit.inventorySku?.id !== item.inventorySkuId) ||
            unit.inventorySku?.productId !== productId ||
            normalizeSkuKey(unit.inventorySku?.sizeKey) !== normalizeSkuKey(item.size) ||
            normalizeSkuKey(unit.inventorySku?.colorKey) !== normalizeSkuKey(item.color)
          ) {
            return res.status(409).json({
              success: false,
              message: "A scanned QR unit does not match this order item's product, size, and color. Verify the order's scanned items before continuing.",
              code: "ORDER_UNIT_SKU_MISMATCH",
            });
          }
        }
      }
    }
    const unitCodeById = new Map(linkedInventoryUnits.map((unit) => [String(unit.id), unit.unitCode]));
    const itemVariants = [...new Map(enrichedItems.map((item) => {
      const productId = String(item.productId || item._id || item.id || "");
      const sizeKey = String(item.size || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
      const colorKey = String(item.color || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
      return [`${productId}|${sizeKey}|${colorKey}`, { productId, sizeKey, colorKey }];
    }).filter(([, variant]) => variant.productId)).values()];
    const inventorySkus = itemVariants.length
      ? await prisma.inventorySku.findMany({
          where: {
            OR: itemVariants.map(({ productId, sizeKey, colorKey }) => ({
              productId,
              sizeKey,
              colorKey,
            })),
          },
          select: { productId: true, sizeKey: true, colorKey: true, skuCode: true },
        })
      : [];
    const skuCodeByVariant = new Map(inventorySkus.map((sku) => [
      `${sku.productId}|${sku.sizeKey}|${sku.colorKey}`,
      sku.skuCode,
    ]));
    const itemsWithProductCodes = enrichedItems.map((item) => {
      const productId = String(item.productId || item._id || item.id || "");
      const sizeKey = String(item.size || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
      const colorKey = String(item.color || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
      const skuCode = skuCodeByVariant.get(`${productId}|${sizeKey}|${colorKey}`)
        || item.skuCode
        || null;
      const inventoryUnitCodes = req.distributorId && Array.isArray(item.inventoryUnitIds)
        ? item.inventoryUnitIds.map((unitId) => unitCodeById.get(String(unitId))).filter(Boolean)
        : [];
      return {
        ...item,
        skuCode,
        productCode: skuCode,
        ...(req.distributorId && inventoryUnitCodes.length ? { inventoryUnitCodes } : {}),
      };
    });
    const { serializedUnitSales, ...orderWithoutSerializedUnitSales } = order || {};
    const enrichedOrder = order
      ? {
          ...orderWithoutSerializedUnitSales,
          items: itemsWithProductCodes,
          address: parseJSON(order.address, {}),
          date: Number(order.date),
          fulfillmentBenefits: buildFulfillmentBenefits(order, itemsWithProductCodes),
          ...(req.distributorId ? { serializedUnitSales } : {}),
        }
      : null;
    const selfDeliveryAvailable = Boolean(
      req.distributorId &&
      enrichedOrder &&
      isDistributorLocalDeliveryEligible({
        customerAddress: enrichedOrder.address,
        distributor: assignment.distributor || {},
      })
    );

    res.json({
      success: true,
      assignment: {
        ...assignment,
        manufacturer: assignment.manufacturer
          ? { ...assignment.manufacturer, businessName: assignment.manufacturer.name }
          : null,
        distributor: assignment.distributor || null,
        selfDeliveryAvailable,
        order: enrichedOrder,
        delivery: delivery ? { ...delivery, comments } : null,
        createdAt: assignment.assignedAt,
      },
    });
  } catch (error) {
    console.error("getAssignmentById error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── ADMIN: MANUAL OVERRIDE ASSIGN ───────────────────────────────────────────
const manualAssign = async (req, res) => {
  return res.status(409).json({
    success: false,
    message: "Manual manufacturer assignment is disabled. Route customer orders through distributor allocation.",
  });
};

export {
  assignOrder,
  getMyAssignments,
  getUnassignedOrders,
  getAssignmentById,
  acceptOrder,
  rejectOrder,
  updateAssignmentStatus,
  getAllAssignments,
  manualAssign,
  getAdminAssignmentDistributors,
  adminAssignFailedOrder,
  adminReassignOrder,
  adminUpdateAssignmentFulfillment,
};
