import { randomUUID } from "node:crypto";
import { resolveDistributorBarcode } from "./distributorWarehouseService.js";
import { findOrderUnitPickOrLink } from "./serializedUnitReturnReconciliationService.js";

const fail = (message, code = "DISTRIBUTOR_ORDER_SCAN_ERROR", statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

const normalize = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
const parseObject = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const contextTypes = new Set([
  "ORDER_PICK",
  "CUSTOMER_RETURN",
  "NCM_RETURN",
  "EXCHANGE_RETURN",
  "EXCHANGE_REPLACEMENT",
]);

const getScanContext = async ({ tx, distributorId, contextType, contextId, forMutation = false }) => {
  const type = String(contextType || "").trim().toUpperCase();
  const id = String(contextId || "").trim();
  if (!contextTypes.has(type) || !id || id.length > 191) {
    throw fail("Choose a valid active order, return, or exchange for scanning.", "INVALID_SCAN_CONTEXT", 400);
  }

  if (type === "ORDER_PICK") {
    const assignment = await tx.orderAssignment.findFirst({
      where: { id, distributorId },
      select: { id: true, orderId: true, status: true },
    });
    if (!assignment) throw fail("The order is not assigned to this distributor hub.", "ORDER_SCAN_ASSIGNMENT_NOT_FOUND", 404);
    const order = await tx.order.findUnique({
      where: { id: assignment.orderId },
      select: { id: true, orderType: true, directOrderType: true, items: true },
    });
    if (!order) throw fail("The assigned order could not be found.", "ORDER_SCAN_ORDER_NOT_FOUND", 404);
    if (order.orderType === "DIRECT_DISTRIBUTOR") {
      throw fail("Counter and phone sales use the Direct Orders scanner, not online pick scanning.", "ORDER_SCAN_CONTEXT_NOT_SUPPORTED", 409);
    }
    const status = String(assignment.status || "").toLowerCase();
    const canScan = ["letter_ready", "checklist_complete"].includes(status);
    const canRead = canScan || ["packed", "package_details_complete", "on_hold", "ready_for_pickup"].includes(status);
    if (!canRead || (forMutation && !canScan)) {
      throw fail(
        forMutation ? "Scan order items before packing; this order is not at the pick stage." : "This order is not in a scannable fulfillment stage.",
        "ORDER_SCAN_STAGE_INVALID",
      );
    }
    return {
      contextType: type,
      contextId: id,
      referenceType: type,
      referenceId: id,
      operation: "PICK",
      conditionRequired: false,
      items: parseArray(order.items),
    };
  }

  if (type === "CUSTOMER_RETURN" || type === "NCM_RETURN") {
    const request = await tx.customerReturn.findFirst({
      where: {
        id,
        distributorId,
        deliveryRoute: type === "NCM_RETURN" ? "NCM" : "DISTRIBUTOR",
      },
      select: {
        id: true,
        orderId: true,
        lifecycleStatus: true,
        inspectedAt: true,
        items: true,
      },
    });
    if (!request) throw fail("The return request is not assigned to this distributor hub.", "RETURN_SCAN_REQUEST_NOT_FOUND", 404);
    if (type === "CUSTOMER_RETURN") {
      const canScan = request.lifecycleStatus === "DISTRIBUTOR_RETURN_PENDING";
      const canRead = canScan || request.lifecycleStatus === "DISTRIBUTOR_RETURN_PROCESSING";
      if (!canRead || (forMutation && !canScan)) {
        throw fail("Only an Admin-approved, unprocessed distributor return can be scanned.", "RETURN_SCAN_STAGE_INVALID");
      }
      const assignment = await tx.orderAssignment.findFirst({
        where: { orderId: request.orderId, distributorId },
        select: { id: true },
      });
      if (!assignment) throw fail("The return has no order assignment at this distributor hub.", "RETURN_SCAN_ASSIGNMENT_NOT_FOUND", 409);
    } else {
      const canScan = request.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" && !request.inspectedAt;
      const canRead = canScan || Boolean(request.inspectedAt);
      if (!canRead || (forMutation && !canScan)) {
        throw fail("NCM return scanning is available only after warehouse receipt is confirmed and before inspection is submitted.", "NCM_RETURN_SCAN_STAGE_INVALID");
      }
    }
    return {
      contextType: type,
      contextId: id,
      referenceType: type,
      referenceId: id,
      orderId: request.orderId,
      operation: "RECEIVE",
      conditionRequired: true,
      items: parseArray(request.items),
    };
  }

  const request = await tx.orderExchangeRequest.findFirst({
    where: { id, distributorId, deliveryRoute: { in: ["DISTRIBUTOR", "NCM"] } },
    select: {
      id: true,
      orderId: true,
      status: true,
      deliveryRoute: true,
      items: true,
      replacementItems: true,
      inspectedAt: true,
      manufacturerReceivedAt: true,
      replacementStatus: true,
      replacementDeliveredAt: true,
      replacementStockConsumedAt: true,
      ncmReplacementOrderId: true,
    },
  });
  if (!request) throw fail("The exchange request is not assigned to this distributor hub.", "EXCHANGE_SCAN_REQUEST_NOT_FOUND", 404);

  if (type === "EXCHANGE_RETURN") {
    const canScan = request.deliveryRoute === "NCM"
      ? request.status === "RETURN_RECEIVED" && Boolean(request.manufacturerReceivedAt) && !request.inspectedAt
      : request.status === "IN_PROGRESS" &&
        request.replacementStatus === "DELIVERED" &&
        Boolean(request.replacementDeliveredAt) &&
        !request.inspectedAt;
    const canRead = canScan || Boolean(request.inspectedAt);
    if (!canRead || (forMutation && !canScan)) {
      throw fail("Exchange return scanning is available only after the approved parcel reaches the hub and before inspection is submitted.", "EXCHANGE_RETURN_SCAN_STAGE_INVALID");
    }
    return {
      contextType: type,
      contextId: id,
      referenceType: type,
      referenceId: id,
      orderId: request.orderId,
      operation: "RECEIVE",
      conditionRequired: true,
      items: parseArray(request.items),
    };
  }

  const canScan = request.deliveryRoute === "NCM"
    ? ["APPROVED", "NCM_REJECTED"].includes(request.status) && !request.ncmReplacementOrderId
    : (
        request.status === "APPROVED_FOR_DISTRIBUTOR" ||
        (request.status === "IN_PROGRESS" && Boolean(request.inspectedAt))
      ) && !request.replacementStockConsumedAt;
  const canRead = canScan ||
    Boolean(request.ncmReplacementOrderId || request.replacementStockConsumedAt) ||
    (request.deliveryRoute === "NCM" && [
      "SUBMITTING",
      "NCM_SUBMISSION_UNKNOWN",
      "NCM_MANUAL_REQUIRED",
      "NCM_CREATED",
      "IN_PROGRESS",
      "RETURN_PICKUP_COMPLETE",
      "RETURN_RECEIVED",
      "INSPECTED",
    ].includes(request.status));
  if (!canRead || (forMutation && !canScan)) {
    throw fail("Replacement scanning is available only before the approved exchange replacement is handed to the carrier or dispatched.", "EXCHANGE_REPLACEMENT_SCAN_STAGE_INVALID");
  }
  const replacementItems = parseArray(request.replacementItems);
  return {
    contextType: type,
    contextId: id,
    referenceType: type,
    referenceId: id,
    orderId: request.orderId,
    operation: "PACK",
    conditionRequired: false,
    items: replacementItems.length ? replacementItems : parseArray(request.items),
  };
};

const resolveExpectedItems = async (tx, items) => {
  if (!items.length) throw fail("The order or approval has no scannable product items.", "ORDER_SCAN_ITEMS_MISSING");
  const productIds = [...new Set(items.map((item) => String(item.productId || item._id || item.id || "").trim()).filter(Boolean))];
  const directSkuIds = [...new Set(items.map((item) => String(item.inventorySkuId || "").trim()).filter(Boolean))];
  const skus = await tx.inventorySku.findMany({
    where: {
      isActive: true,
      OR: [
        ...(productIds.length ? [{ productId: { in: productIds } }] : []),
        ...(directSkuIds.length ? [{ id: { in: directSkuIds } }] : []),
      ],
    },
    select: {
      id: true,
      productId: true,
      size: true,
      color: true,
      sizeKey: true,
      colorKey: true,
      product: { select: { name: true } },
    },
  });
  const byId = new Map(skus.map((sku) => [sku.id, sku]));
  const byVariant = new Map(skus.map((sku) => [
    JSON.stringify([sku.productId, normalize(sku.size), normalize(sku.color)]),
    sku,
  ]));
  const expected = new Map();
  for (const item of items) {
    const productId = String(item.productId || item._id || item.id || "").trim();
    const size = String(item.size || "Standard").trim();
    const color = String(item.color || "Standard").trim();
    const inventorySkuId = String(item.inventorySkuId || "").trim();
    const sku = inventorySkuId
      ? byId.get(inventorySkuId)
      : byVariant.get(JSON.stringify([productId, normalize(size), normalize(color)]));
    if (!sku || (productId && sku.productId !== productId)) {
      throw fail(`An active inventory SKU is missing for ${item.name || productId || "an approved product variant"}.`, "ORDER_SCAN_SKU_MISSING", 409);
    }
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("The order or approval contains an invalid SKU quantity.", "ORDER_SCAN_QUANTITY_INVALID", 409);
    }
    const current = expected.get(sku.id) || {
      inventorySkuId: sku.id,
      productId: sku.productId,
      productName: sku.product?.name || item.name || "Product",
      size: sku.size,
      color: sku.color,
      expectedQuantity: 0,
    };
    current.expectedQuantity += quantity;
    expected.set(sku.id, current);
  }
  return [...expected.values()];
};

const getEvents = (tx, context, distributorId) => tx.warehouseScanEvent.findMany({
  where: {
    distributorId,
    referenceType: context.referenceType,
    referenceId: context.referenceId,
    operation: { in: [context.operation, `${context.operation}_VOID`] },
  },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  select: {
    id: true,
    inventorySkuId: true,
    inventoryUnitId: true,
    scanCode: true,
    operation: true,
    quantity: true,
    matched: true,
    details: true,
    createdAt: true,
    inventoryUnit: { select: { unitCode: true } },
  },
});

const buildProgress = ({ context, expectedItems, events }) => {
  const voidedIds = new Set(events
    .filter((event) => event.operation === `${context.operation}_VOID`)
    .map((event) => parseObject(event.details).reversesScanId)
    .filter(Boolean));
  const activeScans = events
    .filter((event) => event.operation === context.operation && event.matched && !voidedIds.has(event.id))
    .map((event) => ({
      id: event.id,
      inventorySkuId: event.inventorySkuId,
      inventoryUnitId: event.inventoryUnitId || null,
      unitCode: event.inventoryUnit?.unitCode || (event.inventoryUnitId ? event.scanCode : null),
      scanCode: event.scanCode,
      condition: parseObject(event.details).condition || null,
      purchaser: parseObject(event.details).purchaser || null,
      createdAt: event.createdAt,
    }));
  const countBySku = new Map();
  const conditionBySku = new Map();
  for (const scan of activeScans) {
    if (!scan.inventorySkuId) continue;
    countBySku.set(scan.inventorySkuId, (countBySku.get(scan.inventorySkuId) || 0) + 1);
    if (scan.condition) {
      const counts = conditionBySku.get(scan.inventorySkuId) || { GOOD: 0, DAMAGED: 0 };
      counts[scan.condition] = (counts[scan.condition] || 0) + 1;
      conditionBySku.set(scan.inventorySkuId, counts);
    }
  }
  const lines = expectedItems.map((item) => ({
    ...item,
    scannedQuantity: countBySku.get(item.inventorySkuId) || 0,
    conditionCounts: conditionBySku.get(item.inventorySkuId) || { GOOD: 0, DAMAGED: 0 },
  }));
  const expectedQuantity = lines.reduce((total, item) => total + item.expectedQuantity, 0);
  const scannedQuantity = lines.reduce((total, item) => total + item.scannedQuantity, 0);
  const complete = lines.every((item) => item.scannedQuantity === item.expectedQuantity);
  return {
    contextType: context.contextType,
    contextId: context.contextId,
    expectedQuantity,
    scannedQuantity,
    complete,
    lines,
    scans: activeScans,
  };
};

const getProgressInTransaction = async ({ tx, distributorId, context, expectedItems }) => {
  const events = await getEvents(tx, context, distributorId);
  return buildProgress({ context, expectedItems, events });
};

const getPurchaserForOrder = async (tx, orderId) => {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { address: true, userId: true },
  });
  if (!order) throw fail("The original order for this product unit could not be found.", "ORDER_SCAN_ORDER_NOT_FOUND", 404);
  const address = parseObject(order.address);
  const profile = order.userId
    ? await tx.user.findUnique({
        where: { id: order.userId },
        select: { name: true, email: true, phone: true, firstName: true, lastName: true },
      })
    : null;
  const name = String(
    address.name ||
    address.fullName ||
    [address.firstName, address.lastName].filter(Boolean).join(" ") ||
    [profile?.firstName, profile?.lastName].filter(Boolean).join(" ") ||
    profile?.name ||
    "",
  ).trim();
  return {
    name: name || null,
    phone: String(address.phone || address.mobile || profile?.phone || "").trim() || null,
    email: String(address.email || profile?.email || "").trim() || null,
  };
};

export const getDistributorOrderScanProgress = async ({ tx, distributorId, contextType, contextId }) => {
  const context = await getScanContext({ tx, distributorId, contextType, contextId });
  const expectedItems = await resolveExpectedItems(tx, context.items);
  return getProgressInTransaction({ tx, distributorId, context, expectedItems });
};

export const recordDistributorOrderScan = async ({
  tx,
  distributorId,
  actorId,
  contextType,
  contextId,
  action = "SCAN",
  scanCode = "",
  condition = "",
  scanId = "",
  idempotencyKey = "",
}) => {
  const context = await getScanContext({ tx, distributorId, contextType, contextId, forMutation: true });
  const expectedItems = await resolveExpectedItems(tx, context.items);
  const expectedBySku = new Map(expectedItems.map((item) => [item.inventorySkuId, item]));
  const normalizedAction = String(action || "SCAN").trim().toUpperCase();
  if (!["SCAN", "UNDO"].includes(normalizedAction)) {
    throw fail("Scan action must be SCAN or UNDO.", "INVALID_ORDER_SCAN_ACTION", 400);
  }

  if (normalizedAction === "UNDO") {
    const original = await tx.warehouseScanEvent.findFirst({
      where: {
        id: String(scanId || "").trim(),
        distributorId,
        referenceType: context.referenceType,
        referenceId: context.referenceId,
        operation: context.operation,
        matched: true,
      },
      select: { id: true, inventorySkuId: true, scanCode: true, quantity: true },
    });
    if (!original) throw fail("The scan to remove is not part of this active order or request.", "ORDER_SCAN_NOT_FOUND", 404);
    const voidKey = `ORDER_SCAN_VOID:${original.id}`;
    let replay = await tx.warehouseScanEvent.findUnique({ where: { idempotencyKey: voidKey } });
    if (!replay) {
      replay = await tx.warehouseScanEvent.create({
        data: {
          distributorId,
          inventorySkuId: original.inventorySkuId,
          scanCode: original.scanCode,
          operation: `${context.operation}_VOID`,
          referenceType: context.referenceType,
          referenceId: context.referenceId,
          quantity: original.quantity,
          matched: true,
          idempotencyKey: voidKey,
          actorAccountId: actorId,
          details: { reversesScanId: original.id, contextType: context.contextType },
        },
      });
    }
  } else {
    const code = String(scanCode || "").trim();
    if (!code || code.length > 191) throw fail("A valid product QR or SKU code is required.", "INVALID_ORDER_SCAN_CODE", 400);
    const idempotency = String(idempotencyKey || randomUUID()).trim();
    if (idempotency.length > 191) throw fail("Scan idempotency key cannot exceed 191 characters.", "INVALID_ORDER_SCAN_KEY", 400);
    const sku = await resolveDistributorBarcode({ tx, distributorId, code });
    if (context.operation === "PICK" || context.operation === "PACK") {
      if (sku.inventoryUnitId) {
        if (
          sku.unavailableReason === "DAMAGED" ||
          (sku.unitStatus && sku.unitStatus !== "IN_STOCK") ||
          sku.unitAtDistributorLocation === false
        ) {
          throw fail("This unit QR is not available in this distributor hub's stock.", "ORDER_SCAN_UNIT_UNAVAILABLE", 409);
        }
      } else if (typeof tx.inventoryUnit?.findFirst === "function") {
        const serializedUnitInStock = await tx.inventoryUnit.findFirst({
          where: {
            inventorySkuId: sku.inventorySkuId,
            status: "IN_STOCK",
            currentLocation: {
              kind: "DISTRIBUTOR",
              inventoryOwner: "PLATFORM",
              distributorId,
              isActive: true,
            },
          },
          select: { id: true },
        });
        if (serializedUnitInStock) {
          throw fail("Scan the unique unit QR code for this item, not the SKU code.", "ORDER_SCAN_UNIT_QR_REQUIRED", 409);
        }
      }
    }
    let purchaser = null;
    if (context.conditionRequired && sku.inventoryUnitId) {
      let matchedOrderUnit = false;
      const sale = await tx.inventoryUnitSale.findFirst({
        where: { inventoryUnitId: sku.inventoryUnitId, orderId: context.orderId },
        select: { id: true },
      });
      if (sale) {
        matchedOrderUnit = true;
      } else {
        const link = await findOrderUnitPickOrLink({
          tx,
          orderId: context.orderId,
          inventoryUnitId: sku.inventoryUnitId,
          inventorySkuId: sku.inventorySkuId,
        });
        matchedOrderUnit = link.matched;
      }
      if (!matchedOrderUnit) {
        throw fail("This product unit is not recorded as sold in the original order.", "RETURN_UNIT_ORDER_MISMATCH", 409);
      }
      purchaser = await getPurchaserForOrder(tx, context.orderId);
    } else if (context.conditionRequired) {
      const serializedSales = await tx.inventoryUnitSale.findMany({
        where: {
          orderId: context.orderId,
          inventoryUnit: { inventorySkuId: sku.inventorySkuId },
        },
        select: { inventoryUnitId: true },
      });
      const serializedUnitIds = new Set(serializedSales.map((sale) => sale.inventoryUnitId));
      if (serializedUnitIds.size) {
        const progress = await getProgressInTransaction({ tx, distributorId, context, expectedItems });
        const scannedSerializedCount = progress.scans.filter((scan) =>
          scan.inventorySkuId === sku.inventorySkuId && scan.inventoryUnitId
        ).length;
        if (scannedSerializedCount < serializedUnitIds.size) {
          throw fail("Scan the unique unit QR code for each serialized product being returned.", "RETURN_UNIT_CODE_REQUIRED", 409);
        }
      }
    }
    const expectedItem = expectedBySku.get(sku.inventorySkuId);
    if (!expectedItem) {
      throw fail(
        `${sku.productName} (${sku.size}/${sku.color}) is not an expected item for this order or request.`,
        "ORDER_SCAN_SKU_NOT_EXPECTED",
        409,
      );
    }
    let normalizedCondition = null;
    if (context.conditionRequired) {
      normalizedCondition = String(condition || "GOOD").trim().toUpperCase();
      if (!["GOOD", "DAMAGED"].includes(normalizedCondition)) {
        throw fail("Choose whether the received item is GOOD or DAMAGED.", "ORDER_SCAN_CONDITION_REQUIRED", 400);
      }
    }
    const existing = await tx.warehouseScanEvent.findUnique({ where: { idempotencyKey: idempotency } });
    if (existing) {
      const details = parseObject(existing.details);
      const replayMatches = existing.distributorId === distributorId &&
        existing.referenceType === context.referenceType &&
        existing.referenceId === context.referenceId &&
        existing.operation === context.operation &&
        existing.scanCode === code &&
        existing.inventorySkuId === sku.inventorySkuId &&
        details.condition === normalizedCondition;
      if (!replayMatches) throw fail("This scan key was already used for different scan details.", "ORDER_SCAN_IDEMPOTENCY_CONFLICT", 409);
    } else {
      const progress = await getProgressInTransaction({ tx, distributorId, context, expectedItems });
      if (
        sku.inventoryUnitId &&
        progress.scans.some((scan) => scan.inventoryUnitId === sku.inventoryUnitId)
      ) {
        throw fail("This exact product unit has already been scanned for this request.", "ORDER_SCAN_UNIT_ALREADY_SCANNED", 409);
      }
      const scanned = progress.lines.find((item) => item.inventorySkuId === sku.inventorySkuId)?.scannedQuantity || 0;
      if (scanned >= expectedItem.expectedQuantity) {
        throw fail("All approved units of this SKU have already been scanned.", "ORDER_SCAN_QUANTITY_COMPLETE", 409);
      }
      await tx.warehouseScanEvent.create({
        data: {
          distributorId,
          inventorySkuId: sku.inventorySkuId,
          inventoryUnitId: sku.inventoryUnitId || null,
          scanCode: code,
          operation: context.operation,
          referenceType: context.referenceType,
          referenceId: context.referenceId,
          quantity: 1,
          matched: true,
          idempotencyKey: idempotency,
          actorAccountId: actorId,
          details: {
            contextType: context.contextType,
            ...(normalizedCondition ? { condition: normalizedCondition } : {}),
            ...(purchaser ? { purchaser } : {}),
          },
        },
      });
    }
  }

  return getProgressInTransaction({ tx, distributorId, context, expectedItems });
};

export const assertDistributorOrderScansComplete = async ({
  tx,
  distributorId,
  contextType,
  contextId,
  inspectedItems,
}) => {
  const progress = await getDistributorOrderScanProgress({ tx, distributorId, contextType, contextId });
  if (!progress.complete) {
    const missing = progress.lines
      .filter((item) => item.scannedQuantity < item.expectedQuantity)
      .map((item) => `${item.productName} (${item.size}/${item.color}): ${item.expectedQuantity - item.scannedQuantity}`)
      .join(", ");
    throw fail(
      `Scan every required unit before continuing. Remaining: ${missing}.`,
      "ORDER_SCAN_INCOMPLETE",
      409,
    );
  }
  if (Array.isArray(inspectedItems)) {
    const keyFor = (item) => JSON.stringify([
      String(item.productId || item._id || item.id || "").trim(),
      normalize(item.size),
      normalize(item.color),
    ]);
    const scannedConditions = new Map(progress.lines.map((line) => [
      keyFor(line),
      line.conditionCounts,
    ]));
    const submittedConditions = new Map();
    for (const item of inspectedItems) {
      const condition = String(item.condition || "").trim().toUpperCase();
      const quantity = Number(item.quantity);
      if (!["GOOD", "DAMAGED"].includes(condition)) {
        throw fail("Inspection condition must match the good/damaged choice recorded during scanning.", "ORDER_SCAN_CONDITION_MISMATCH", 409);
      }
      if (!Number.isSafeInteger(quantity) || quantity <= 0) {
        throw fail("Inspection quantities must be positive whole numbers matching the recorded scans.", "ORDER_SCAN_CONDITION_MISMATCH", 409);
      }
      const key = keyFor(item);
      const counts = submittedConditions.get(key) || { GOOD: 0, DAMAGED: 0 };
      counts[condition] += quantity;
      submittedConditions.set(key, counts);
    }
    if (submittedConditions.size !== scannedConditions.size || [...scannedConditions].some(([key, counts]) => {
      const submitted = submittedConditions.get(key);
      return !submitted || submitted.GOOD !== Number(counts.GOOD || 0) || submitted.DAMAGED !== Number(counts.DAMAGED || 0);
    })) {
      throw fail("Inspection quantities and conditions must match the scanned returned units.", "ORDER_SCAN_CONDITION_MISMATCH", 409);
    }
  }
  return progress;
};

export const includeScannedUnitIds = (progress, items, { excludeUnitIds = [] } = {}) => {
  const excluded = new Set((Array.isArray(excludeUnitIds) ? excludeUnitIds : []).map(String));
  const scannedUnitIdsByKey = new Map();
  for (const scan of progress.scans) {
    if (!scan.inventoryUnitId || excluded.has(String(scan.inventoryUnitId))) continue;
    const key = `${scan.inventorySkuId}:${String(scan.condition || "").toUpperCase()}`;
    const unitIds = scannedUnitIdsByKey.get(key) || [];
    unitIds.push(scan.inventoryUnitId);
    scannedUnitIdsByKey.set(key, unitIds);
  }

  return items.map((item) => {
    const productId = String(item.productId || item._id || item.id || "").trim();
    const line = progress.lines.find((candidate) =>
      candidate.productId === productId &&
      normalize(candidate.size) === normalize(item.size) &&
      normalize(candidate.color) === normalize(item.color)
    );
    if (!line) return item;
    const condition = String(item.condition || "").trim().toUpperCase();
    const scanKey = `${line.inventorySkuId}:${condition}`;
    const availableUnitIds = scannedUnitIdsByKey.get(scanKey) || [];
    const quantity = Math.max(0, Number(item.quantity || 0));
    const inventoryUnitIds = availableUnitIds.splice(0, quantity);
    const itemWithoutPreviousUnitIds = { ...item };
    delete itemWithoutPreviousUnitIds.inventoryUnitIds;
    return inventoryUnitIds.length
      ? { ...itemWithoutPreviousUnitIds, inventoryUnitIds }
      : itemWithoutPreviousUnitIds;
  });
};

export const includeScannedOrderPickUnitIds = async ({ tx, distributorId, assignmentId, items, excludeUnitIds = [] }) => {
  const context = {
    contextType: "ORDER_PICK",
    contextId: assignmentId,
    referenceType: "ORDER_PICK",
    referenceId: assignmentId,
    operation: "PICK",
  };
  const events = await getEvents(tx, context, distributorId);
  const expectedItems = await resolveExpectedItems(tx, items);
  const progress = buildProgress({ context, expectedItems, events });
  return includeScannedUnitIds(progress, items, { excludeUnitIds });
};
