import {
  accountingDecimal,
  addDecimals,
  multiplyDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";

const CONTROL_ACCOUNT = "1140";
const REVIEW_LOCATION_KINDS = new Set(["DAMAGED", "IN_TRANSIT", "QUARANTINE", "RETURN_HOLD", "RETURN_RECEIPT"]);

const zero = () => accountingDecimal("0");
const round = (amount) => quantizeNprAmount(amount).toNumber();
const balanceKey = (locationId, inventorySkuId) => JSON.stringify([locationId, inventorySkuId]);

const toDecimal = (value) => {
  try {
    const amount = accountingDecimal(String(value ?? ""), "Inventory valuation amount");
    return amount.isFinite() ? amount : null;
  } catch {
    return null;
  }
};

const positiveOrZero = (amount) => amount.isPositive() ? amount : zero();

export const buildInventoryValuationReconciliation = ({
  balances = [],
  layerBalances = [],
  locations = [],
  accounts = [],
} = {}) => {
  const locationsById = new Map(locations.map((location) => [location.id, location]));
  const layerRowsByBalance = new Map();
  for (const layerBalance of layerBalances) {
    const key = balanceKey(layerBalance.locationId, layerBalance.inventorySkuId);
    const rows = layerRowsByBalance.get(key) || [];
    rows.push(layerBalance);
    layerRowsByBalance.set(key, rows);
  }

  const balancesByKey = new Map();
  const sensitiveLocationQuantities = new Map();
  let platformOnHandQuantity = zero();
  let verifiedLayerQuantity = zero();
  let verifiedLayerValue = zero();
  let uncostedQuantity = zero();
  let excessLayerQuantity = zero();
  let balanceMismatchCount = 0;
  let invalidBalanceCount = 0;
  let invalidCostLayerCount = 0;
  let orphanedLayerBalanceCount = 0;
  let lostLocationOnHandQuantity = zero();
  let lostLocationLayerQuantity = zero();
  let unknownLocationKindCount = 0;

  for (const balance of balances) {
    const key = balanceKey(balance.locationId, balance.inventorySkuId);
    balancesByKey.set(key, balance);
    const location = locationsById.get(balance.locationId);
    const owner = location?.inventoryOwner || balance.inventoryOwner;
    if (owner && owner !== "PLATFORM") continue;

    const quantity = toDecimal(balance.quantityOnHand);
    const onHand = quantity ?? zero();
    const locationKind = String(location?.kind || balance.locationKind || "").toUpperCase();
    const layerRows = layerRowsByBalance.get(key) || [];
    const layerQuantities = layerRows.map((row) => toDecimal(row.quantity));
    const layerCogs = layerRows.map((row) => toDecimal(row.unitCogs));
    const invalidRows = layerRows.filter((row, index) =>
      layerQuantities[index] === null ||
      !layerQuantities[index].isInteger() ||
      layerQuantities[index].isNegative() ||
      layerCogs[index] === null ||
      layerCogs[index].isNegative() ||
      layerCogs[index].isZero()
    );
    invalidCostLayerCount += invalidRows.length;

    const layerQuantity = addDecimals(
      ...layerQuantities.filter((amount) => amount !== null),
    );
    const hasInvalidBalance = quantity === null || !quantity.isInteger() || quantity.isNegative();
    if (hasInvalidBalance) invalidBalanceCount += 1;
    const isLostLocation = locationKind === "LOST";
    if (isLostLocation) {
      lostLocationOnHandQuantity = addDecimals(
        lostLocationOnHandQuantity,
        onHand.abs(),
      );
      lostLocationLayerQuantity = addDecimals(
        lostLocationLayerQuantity,
        ...layerQuantities
          .filter((amount) => amount !== null)
          .map(positiveOrZero),
      );
      if (hasInvalidBalance) balanceMismatchCount += 1;
      continue;
    }

    platformOnHandQuantity = addDecimals(
      platformOnHandQuantity,
      positiveOrZero(onHand),
    );
    if (!locationKind) unknownLocationKindCount += 1;
    if (REVIEW_LOCATION_KINDS.has(locationKind)) {
      sensitiveLocationQuantities.set(
        locationKind,
        addDecimals(
          sensitiveLocationQuantities.get(locationKind) || zero(),
          positiveOrZero(onHand),
        ),
      );
    }

    const quantityMatches = !hasInvalidBalance && layerQuantity.equals(onHand);
    const layersAreValid = invalidRows.length === 0;
    if (!quantityMatches) {
      balanceMismatchCount += 1;
      uncostedQuantity = addDecimals(
        uncostedQuantity,
        positiveOrZero(subtractDecimals(onHand, layerQuantity)),
      );
      excessLayerQuantity = addDecimals(
        excessLayerQuantity,
        positiveOrZero(subtractDecimals(layerQuantity, onHand)),
      );
      continue;
    }
    if (!layersAreValid || !locationKind) continue;

    verifiedLayerQuantity = addDecimals(verifiedLayerQuantity, onHand);
    verifiedLayerValue = addDecimals(
      verifiedLayerValue,
      ...layerRows.map((row, index) =>
        multiplyDecimals(layerQuantities[index], layerCogs[index])
      ),
    );
  }

  for (const [key, rows] of layerRowsByBalance) {
    if (balancesByKey.has(key)) continue;
    if (rows.some((row) => {
      const quantity = toDecimal(row.quantity);
      return quantity === null || !quantity.isZero();
    })) orphanedLayerBalanceCount += 1;
  }

  const account = accounts.find((row) => String(row.accountCode) === CONTROL_ACCOUNT);
  const glBalance = toDecimal(account?.currentBalance) ?? zero();
  const accountMappingMatches = String(account?.normalBalance || "").toUpperCase() === "DEBIT";
  const variance = quantizeNprAmount(subtractDecimals(glBalance, verifiedLayerValue));
  const sensitiveLocations = [...sensitiveLocationQuantities]
    .map(([kind, quantity]) => ({ kind, quantity: round(quantity) }))
    .sort((left, right) => left.kind.localeCompare(right.kind));
  const sensitiveLocationQuantity = sensitiveLocations.reduce(
    (sum, row) => addDecimals(sum, accountingDecimal(String(row.quantity))),
    zero(),
  );
  const sourceIssueCount = balanceMismatchCount
    + invalidBalanceCount
    + invalidCostLayerCount
    + orphanedLayerBalanceCount
    + (!lostLocationOnHandQuantity.isZero() || !lostLocationLayerQuantity.isZero() ? 1 : 0)
    + (unknownLocationKindCount > 0 ? 1 : 0)
    + (!sensitiveLocationQuantity.isZero() ? 1 : 0);
  const isReconciled = Boolean(account)
    && accountMappingMatches
    && variance.isZero()
    && sourceIssueCount === 0;

  return {
    coverageStatus: "SOURCE_SCOPED",
    glControlAccount: `${CONTROL_ACCOUNT} Merchandise Inventory`,
    accountExists: Boolean(account),
    accountMappingMatches,
    glBalance: round(glBalance),
    subledgerTotal: round(verifiedLayerValue),
    variance: round(variance),
    platformOnHandQuantity: round(platformOnHandQuantity),
    verifiedLayerQuantity: round(verifiedLayerQuantity),
    uncostedQuantity: round(uncostedQuantity),
    excessLayerQuantity: round(excessLayerQuantity),
    balanceMismatchCount,
    invalidBalanceCount,
    invalidCostLayerCount,
    orphanedLayerBalanceCount,
    lostLocationOnHandQuantity: round(lostLocationOnHandQuantity),
    lostLocationLayerQuantity: round(lostLocationLayerQuantity),
    unknownLocationKindCount,
    sensitiveLocations,
    sensitiveLocationQuantity: round(sensitiveLocationQuantity),
    sourceIssueCount,
    isReconciled,
    status: isReconciled ? "MATCH" : "REVIEW",
    coverageNote: "Compares Account 1140 with current platform-owned inventory quantities only where InventoryBalance exactly matches non-negative, positive-Cogs production cost layers. Uncosted or mismatched quantities are excluded from the layer subtotal, not valued using Product.costPrice. This source-scoped check does not establish historical openings, supplier/legacy stock completeness, physical existence, legal ownership, or approved valuation treatment; damaged, in-transit, quarantine, and return locations require finance review.",
  };
};
