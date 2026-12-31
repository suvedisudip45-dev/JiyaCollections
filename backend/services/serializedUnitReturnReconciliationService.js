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

const DELIVERED_ORDER_STATUSES = new Set([
  "DELIVERED",
  "PARTIALLY DELIVERED",
  "PARTIALLY_DELIVERED",
  "RETURN REQUESTED",
  "RETURN_REQUESTED",
  "RETURNED",
]);

const collectActiveScanUnitIds = (events, operation) => {
  const voidedIds = new Set(
    events
      .filter((event) => event.operation === `${operation}_VOID`)
      .map((event) => parseObject(event.details).reversesScanId)
      .filter(Boolean),
  );
  return new Set(
    events
      .filter((event) => event.operation === operation && event.matched && !voidedIds.has(event.id) && event.inventoryUnitId)
      .map((event) => String(event.inventoryUnitId)),
  );
};

const hasDeliveredState = (order, assignment) => {
  const orderStatus = String(order?.status || "").trim().toUpperCase();
  const fulfillmentStatus = String(order?.fulfillmentStatus || "").trim().toUpperCase();
  const assignmentStatus = String(assignment?.status || "").trim().toUpperCase();
  const deliveryState = String(order?.deliveryOrder?.state || "").trim().toUpperCase();
  return (
    DELIVERED_ORDER_STATUSES.has(orderStatus) ||
    DELIVERED_ORDER_STATUSES.has(fulfillmentStatus) ||
    DELIVERED_ORDER_STATUSES.has(assignmentStatus) ||
    DELIVERED_ORDER_STATUSES.has(deliveryState)
  );
};

/**
 * Verifies whether a serialized unit belongs to an order via its saved items,
 * active ORDER_PICK scans, or delivered EXCHANGE_REPLACEMENT scans when
 * InventoryUnitSale is missing (for example, orders delivered before scan
 * unit IDs were wired into delivery attempts).
 */
export const findOrderUnitPickOrLink = async ({
  tx,
  orderId,
  inventoryUnitId,
  inventorySkuId = null,
}) => {
  if (!orderId || !inventoryUnitId) return { matched: false, reason: "MISSING_INPUT" };

  if (typeof tx.inventoryUnitSale?.findFirst === "function") {
    const anySale = await tx.inventoryUnitSale.findFirst({
      where: { inventoryUnitId },
      select: { id: true, orderId: true },
    });
    if (anySale && anySale.orderId !== orderId) {
      return { matched: false, reason: "SOLD_TO_DIFFERENT_ORDER" };
    }
    if (anySale && anySale.orderId === orderId) {
      return { matched: true, source: "UNIT_SALE" };
    }
  }

  const order = typeof tx.order?.findUnique === "function"
    ? await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          status: true,
          fulfillmentStatus: true,
          items: true,
          deliveryOrder: { select: { state: true } },
        },
      })
    : null;
  const assignment = typeof tx.orderAssignment?.findFirst === "function"
    ? await tx.orderAssignment.findFirst({
        where: { orderId },
        orderBy: { assignedAt: "desc" },
        select: { id: true, distributorId: true, status: true },
      })
    : null;

  let linkedInOrder = parseArray(order?.items).some((item) => (
    Array.isArray(item?.inventoryUnitIds) &&
    item.inventoryUnitIds.map(String).includes(String(inventoryUnitId))
  ));

  if (!linkedInOrder && assignment?.id && typeof tx.warehouseScanEvent?.findMany === "function") {
    const pickEvents = await tx.warehouseScanEvent.findMany({
      where: {
        referenceType: "ORDER_PICK",
        referenceId: assignment.id,
        operation: { in: ["PICK", "PICK_VOID"] },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        inventoryUnitId: true,
        operation: true,
        matched: true,
        details: true,
      },
    });
    linkedInOrder = collectActiveScanUnitIds(pickEvents, "PICK").has(String(inventoryUnitId));
  }

  if (!linkedInOrder && typeof tx.orderExchangeRequest?.findMany === "function") {
    const deliveredExchanges = await tx.orderExchangeRequest.findMany({
      where: { orderId, replacementDeliveredAt: { not: null } },
      select: { id: true, replacementItems: true },
    });
    linkedInOrder = deliveredExchanges.some((exchange) =>
      parseArray(exchange.replacementItems).some((item) => (
        Array.isArray(item?.inventoryUnitIds) &&
        item.inventoryUnitIds.map(String).includes(String(inventoryUnitId))
      )),
    );
    if (!linkedInOrder && deliveredExchanges.length && typeof tx.warehouseScanEvent?.findMany === "function") {
      const packEvents = await tx.warehouseScanEvent.findMany({
        where: {
          referenceType: "EXCHANGE_REPLACEMENT",
          referenceId: { in: deliveredExchanges.map((exchange) => exchange.id) },
          operation: { in: ["PACK", "PACK_VOID"] },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          inventoryUnitId: true,
          operation: true,
          matched: true,
          details: true,
        },
      });
      linkedInOrder = collectActiveScanUnitIds(packEvents, "PACK").has(String(inventoryUnitId));
    }
  }

  if (!linkedInOrder) return { matched: false, reason: "NOT_LINKED_TO_ORDER" };

  let fulfilled = hasDeliveredState(order, assignment);
  if (!fulfilled && inventorySkuId && typeof tx.inventoryUnitSale?.findFirst === "function") {
    const siblingSale = await tx.inventoryUnitSale.findFirst({
      where: { orderId, inventoryUnit: { inventorySkuId } },
      select: { id: true },
    });
    fulfilled = Boolean(siblingSale);
  }
  if (!fulfilled && inventorySkuId && typeof tx.inventoryLedgerEntry?.findFirst === "function") {
    const ledgerFulfillment = await tx.inventoryLedgerEntry.findFirst({
      where: { referenceId: orderId, inventorySkuId, movementType: "FULFILLMENT" },
      select: { id: true },
    });
    fulfilled = Boolean(ledgerFulfillment);
  }

  return fulfilled
    ? { matched: true, source: "ORDER_PICK_OR_ITEM_LINK" }
    : { matched: false, reason: "ORDER_NOT_FULFILLED" };
};

const replaceFulfillmentLedgerUnitId = async ({ tx, orderId, inventorySkuId, oldUnitId, newUnitId }) => {
  if (typeof tx.inventoryLedgerEntry?.findMany !== "function") return;
  const entries = await tx.inventoryLedgerEntry.findMany({
    where: {
      referenceId: orderId,
      inventorySkuId,
      movementType: "FULFILLMENT",
    },
    select: { id: true, serializedUnitIds: true },
  });
  for (const entry of entries) {
    const existing = Array.isArray(entry.serializedUnitIds) ? entry.serializedUnitIds.map(String) : [];
    if (!existing.includes(String(oldUnitId))) continue;
    const replaced = [...new Set(existing.map((id) => (id === String(oldUnitId) ? String(newUnitId) : id)))].sort();
    await tx.inventoryLedgerEntry.update({
      where: { id: entry.id },
      data: { serializedUnitIds: replaced },
    });
  }
};

/**
 * Ensures each scanned returned InventoryUnit is in SOLD/WITH_CUSTOMER state
 * (`currentLocationId: null`) before return/exchange inventory movements run.
 * If an earlier delivery consumed a sibling unit of the same SKU instead of the
 * unit scanned in ORDER_PICK, swaps the sibling unit back to IN_STOCK atomically.
 */
export const reconcileReturnedUnitsForOrder = async ({
  tx,
  orderId,
  distributorId = null,
  items = [],
}) => {
  if (
    !orderId ||
    typeof tx?.inventoryUnit?.findUnique !== "function" ||
    typeof tx?.inventoryUnit?.updateMany !== "function"
  ) {
    return;
  }

  const incomingUnitIds = [...new Set(
    parseArray(items).flatMap((item) => (
      Array.isArray(item?.inventoryUnitIds) ? item.inventoryUnitIds.map(String) : []
    )),
  )];
  if (!incomingUnitIds.length) return;
  const incomingSet = new Set(incomingUnitIds);

  for (const unitId of incomingUnitIds) {
    const unit = await tx.inventoryUnit.findUnique({
      where: { id: unitId },
      select: { id: true, inventorySkuId: true, currentLocationId: true, status: true },
    });
    if (!unit) continue;

    if (unit.currentLocationId === null && ["SOLD", "WITH_CUSTOMER"].includes(unit.status)) {
      if (typeof tx.inventoryUnitSale?.findFirst === "function" && typeof tx.inventoryUnitSale?.create === "function") {
        const existingSale = await tx.inventoryUnitSale.findFirst({
          where: { inventoryUnitId: unit.id },
          select: { id: true, orderId: true },
        });
        if (!existingSale) {
          const link = await findOrderUnitPickOrLink({
            tx,
            orderId,
            inventoryUnitId: unit.id,
            inventorySkuId: unit.inventorySkuId,
          });
          if (link.matched) {
            await tx.inventoryUnitSale.create({
              data: {
                inventoryUnitId: unit.id,
                orderId,
                distributorId: distributorId || null,
                soldAt: new Date(),
              },
            });
          }
        }
      }
      continue;
    }

    if (unit.status !== "IN_STOCK" || !unit.currentLocationId) continue;

    const link = await findOrderUnitPickOrLink({
      tx,
      orderId,
      inventoryUnitId: unit.id,
      inventorySkuId: unit.inventorySkuId,
    });
    if (!link.matched) continue;

    let siblingSale = null;
    if (typeof tx.inventoryUnitSale?.findMany === "function") {
      const orderSales = await tx.inventoryUnitSale.findMany({
        where: {
          orderId,
          inventoryUnit: {
            inventorySkuId: unit.inventorySkuId,
            currentLocationId: null,
            status: { in: ["SOLD", "WITH_CUSTOMER"] },
          },
        },
        include: { inventoryUnit: { select: { id: true, status: true, currentLocationId: true } } },
        orderBy: [{ soldAt: "asc" }, { id: "asc" }],
      });
      siblingSale = orderSales.find((sale) => !incomingSet.has(String(sale.inventoryUnitId))) || null;
    }

    if (siblingSale?.inventoryUnit) {
      const siblingUnitId = siblingSale.inventoryUnitId;
      const soldStatus = siblingSale.inventoryUnit.status || "SOLD";
      const restored = await tx.inventoryUnit.updateMany({
        where: {
          id: siblingUnitId,
          currentLocationId: null,
          status: soldStatus,
        },
        data: {
          currentLocationId: unit.currentLocationId,
          status: "IN_STOCK",
        },
      });
      if (restored.count !== 1) continue;

      const markedSold = await tx.inventoryUnit.updateMany({
        where: {
          id: unit.id,
          currentLocationId: unit.currentLocationId,
          status: "IN_STOCK",
        },
        data: {
          currentLocationId: null,
          status: soldStatus,
        },
      });
      if (markedSold.count !== 1) {
        throw Object.assign(
          new Error("Scanned unit changed state during return reconciliation. Retry the action."),
          { code: "RETURN_UNIT_RECONCILIATION_CONFLICT", statusCode: 409 },
        );
      }

      if (typeof tx.inventoryUnitSale?.update === "function") {
        await tx.inventoryUnitSale.update({
          where: { id: siblingSale.id },
          data: { inventoryUnitId: unit.id },
        });
      }
      await replaceFulfillmentLedgerUnitId({
        tx,
        orderId,
        inventorySkuId: unit.inventorySkuId,
        oldUnitId: siblingUnitId,
        newUnitId: unit.id,
      });
      continue;
    }

    if (typeof tx.inventoryLedgerEntry?.findMany === "function") {
      const fulfillments = await tx.inventoryLedgerEntry.findMany({
        where: {
          referenceId: orderId,
          inventorySkuId: unit.inventorySkuId,
          movementType: "FULFILLMENT",
        },
        select: { id: true, quantity: true, serializedUnitIds: true },
      });
      const fulfilledQty = fulfillments.reduce((sum, entry) => sum + Number(entry.quantity || 0), 0);
      const existingOrderSalesCount = typeof tx.inventoryUnitSale?.count === "function"
        ? await tx.inventoryUnitSale.count({
            where: { orderId, inventoryUnit: { inventorySkuId: unit.inventorySkuId } },
          })
        : 0;
      if (fulfilledQty > existingOrderSalesCount) {
        const markedSold = await tx.inventoryUnit.updateMany({
          where: {
            id: unit.id,
            currentLocationId: unit.currentLocationId,
            status: "IN_STOCK",
          },
          data: {
            currentLocationId: null,
            status: "SOLD",
          },
        });
        if (markedSold.count === 1 && typeof tx.inventoryUnitSale?.create === "function") {
          await tx.inventoryUnitSale.create({
            data: {
              inventoryUnitId: unit.id,
              orderId,
              distributorId: distributorId || null,
              soldAt: new Date(),
            },
          });
        }
      }
    }
  }
};
