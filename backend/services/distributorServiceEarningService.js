import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { allocatePaymentToDocuments, createAccountingDocument } from "./accountingSubledgerService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { resolveActiveRateCard } from "./distributorRateCardService.js";
import { effectiveOrderPricingSnapshot } from "./checkoutPricingService.js";
import { resolveOrderTaxPoint, resolveOutputVatRatePercent } from "./sellerTaxProfileService.js";

const money = (value, label) => {
  const amount = new Prisma.Decimal(String(value ?? 0));
  if (!amount.isFinite() || amount.isNegative()) {
    throw new Error(`${label} must be a non-negative amount.`);
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const commissionFor = (rate, base) => {
  const commissionRate = money(rate, "Distributor commission rate");
  if (commissionRate.greaterThan(100)) {
    throw new Error("Distributor commission rate cannot exceed 100%");
  }
  return base.mul(commissionRate).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const normalizeCommissionBasis = (value) => {
  const basis = String(value || "NET_SALES").toUpperCase();
  return basis === "NET_PROFIT" ? "GROSS_PROFIT" : basis;
};

const commissionForBasis = ({ rateCard, netSalesAmount, costAmount, cogsSource }) => {
  const commissionRate = money(rateCard.commissionRate ?? 0, "Distributor commission rate");
  const basis = normalizeCommissionBasis(rateCard.commissionBasis);
  if (!["NET_SALES", "GROSS_PROFIT"].includes(basis)) {
    throw new Error("Distributor commission basis must be NET_SALES or GROSS_PROFIT.");
  }
  if (basis === "GROSS_PROFIT" && cogsSource === "UNAVAILABLE") {
    throw Object.assign(new Error("Gross-profit commission requires an auditable delivered-unit COGS source."), {
      code: "DISTRIBUTOR_COGS_SOURCE_UNAVAILABLE",
    });
  }
  const eligibleAmount = basis === "GROSS_PROFIT"
    ? Prisma.Decimal.max(netSalesAmount.minus(costAmount), 0)
    : netSalesAmount;
  const commissionAmount = commissionFor(commissionRate, eligibleAmount);
  return {
    basis,
    eligibleAmount: eligibleAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    costAmount: costAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    commissionRate,
    commissionAmount,
  };
};

const resolveOrderCommissionBase = async ({
  orderId,
  saleBaseAmount,
  costAmount,
  inventoryItems = null,
  deliveredQuantity = null,
  client,
}) => {
  const suppliedSaleBase = saleBaseAmount !== undefined && saleBaseAmount !== null;
  const order = client.order?.findUnique
    ? await client.order.findUnique({
        where: { id: orderId },
        select: {
          amount: true,
          deliveryFee: true,
          loyaltyDiscount: true,
          items: true,
          locationPricingSnapshot: true,
          date: true,
        },
      })
    : null;
  const pricingSnapshot = order ? effectiveOrderPricingSnapshot(order) : null;
  if (!suppliedSaleBase && !order) {
    if (deliveredQuantity !== null) {
      throw new Error("Order quantities are required to calculate partial-delivery earnings.");
    }
    return {
      netSalesAmount: new Prisma.Decimal(0),
      costAmount: money(costAmount ?? 0, "Delivered product COGS"),
      pricingSource: "UNAVAILABLE",
      cogsSource: costAmount === undefined || costAmount === null ? "UNAVAILABLE" : "CALLER_SUPPLIED_COGS",
      vatRate: new Prisma.Decimal(0),
    };
  }
  if (deliveredQuantity !== null && !order) {
    throw new Error("Order quantities are required to calculate partial-delivery earnings.");
  }
  const pricingSource = pricingSnapshot
    ? "CHECKOUT_PRICING_SNAPSHOT"
    : suppliedSaleBase
      ? "CALLER_SUPPLIED_LEGACY_BASE"
      : "LEGACY_ORDER_FIELDS";
  let grossMerchandise = suppliedSaleBase
    ? money(saleBaseAmount, "Net product sales amount")
    : pricingSnapshot
    ? new Prisma.Decimal(String(pricingSnapshot.totals.finalPayableTotal))
      .minus(new Prisma.Decimal(String(pricingSnapshot.totals.deliveryFee)))
    : new Prisma.Decimal(String(order.amount ?? 0))
      .minus(new Prisma.Decimal(String(order.deliveryFee ?? 0)))
      .minus(new Prisma.Decimal(String(order.loyaltyDiscount ?? 0)));
  let totalQuantity = 0;
  let hasInvalidQuantity = false;
  let itemizedMerchandise = new Prisma.Decimal(0);
  let items = order?.items;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  if (Array.isArray(items)) {
    for (const item of items) {
      const quantity = Number(item?.quantity ?? item?.qty ?? 0);
      if (Number.isSafeInteger(quantity) && quantity > 0) totalQuantity += quantity;
      else hasInvalidQuantity = true;
      const unitPrice = new Prisma.Decimal(String(
        item?.purchasedUnitPrice ?? item?.price ?? item?.calculatedPrice ?? item?.sellingPrice ?? 0,
      ));
      const itemDiscount = new Prisma.Decimal(String(item?.discountAmount ?? item?.discount ?? 0));
      if (unitPrice.greaterThan(0) && Number.isSafeInteger(quantity) && quantity > 0) {
        itemizedMerchandise = itemizedMerchandise.plus(
          Prisma.Decimal.max(unitPrice.mul(quantity).minus(itemDiscount), 0),
        );
      }
    }
  }
  if (!suppliedSaleBase && itemizedMerchandise.greaterThan(0)) {
    if (!pricingSnapshot) grossMerchandise = itemizedMerchandise;
  }
  if (deliveredQuantity !== null) {
    if (!Number.isSafeInteger(deliveredQuantity) || deliveredQuantity < 0) {
      throw new Error("Delivered quantity must be a non-negative whole number.");
    }
    if (deliveredQuantity === 0) {
      return { netSalesAmount: new Prisma.Decimal(0), costAmount: new Prisma.Decimal(0) };
    }
    if (totalQuantity === 0 || hasInvalidQuantity) {
      throw new Error("Valid order quantities are required to calculate partial-delivery earnings.");
    }
    if (deliveredQuantity > totalQuantity) {
      throw new Error("Delivered quantity cannot exceed the order quantity.");
    }
    if (totalQuantity > 0 && deliveredQuantity < totalQuantity) {
      grossMerchandise = grossMerchandise.mul(deliveredQuantity).div(totalQuantity)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    }
  }
  let vatRate = new Prisma.Decimal(0);
  if (order) {
    const taxPoint = await resolveOrderTaxPoint(order, { client });
    vatRate = new Prisma.Decimal(String(await resolveOutputVatRatePercent(taxPoint, { client })));
    if (!vatRate.isFinite() || vatRate.isNegative() || vatRate.greaterThan(100)) {
      throw new Error("Resolved output VAT rate is invalid for distributor commission.");
    }
  }
  const netSalesAmount = vatRate.isZero()
    ? grossMerchandise
    : grossMerchandise.div(new Prisma.Decimal(1).plus(vatRate.div(100)))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (netSalesAmount.isNegative()) {
    throw new Error("Commission net-sales base cannot be negative.");
  }

  let resolvedCost = money(costAmount ?? 0, "Delivered product COGS");
  let cogsSource = costAmount === undefined || costAmount === null
    ? "UNAVAILABLE"
    : "CALLER_SUPPLIED_COGS";
  if (Array.isArray(inventoryItems)) {
    let totalQuantity = new Prisma.Decimal(0);
    let costedQuantity = new Prisma.Decimal(0);
    resolvedCost = inventoryItems.reduce((total, item) => {
      const allocations = Array.isArray(item.productionCostAllocations)
        ? item.productionCostAllocations
        : [];
      const allocatedUnits = allocations.reduce((sum, allocation) =>
        sum.plus(new Prisma.Decimal(String(allocation.quantity ?? 0))), new Prisma.Decimal(0));
      const allocatedCost = allocations.reduce((sum, allocation) => {
        const quantity = new Prisma.Decimal(String(allocation.quantity ?? 0));
        const unitCogs = new Prisma.Decimal(String(allocation.unitCogs ?? 0));
        if (!quantity.isFinite() || !quantity.greaterThan(0) ||
          !unitCogs.isFinite() || unitCogs.isNegative()) {
          throw new Error("Fulfillment cost-layer allocation has an invalid quantity or unit COGS.");
        }
        const nonrecoverableVat = allocation.manufacturerPayableRecognizedAtProduction !== true &&
          allocation.vatInvoiceVerified === true &&
          allocation.inputVatRecoverable !== true
          ? new Prisma.Decimal(String(allocation.unitVatAmount ?? 0))
          : new Prisma.Decimal(0);
        costedQuantity = costedQuantity.plus(quantity);
        return sum.plus(quantity.mul(unitCogs.plus(nonrecoverableVat)));
      }, new Prisma.Decimal(0));
      const itemQuantity = new Prisma.Decimal(String(item.quantity ?? 0));
      if (!itemQuantity.isFinite() || !itemQuantity.greaterThan(0)) {
        throw new Error("Fulfilled inventory item has an invalid quantity for distributor COGS.");
      }
      totalQuantity = totalQuantity.plus(itemQuantity);
      const legacyQuantity = new Prisma.Decimal(String(
        item.legacyCostQuantity ?? (allocations.length ? 0 : itemQuantity),
      ));
      if (!legacyQuantity.isFinite() || legacyQuantity.isNegative() ||
        allocatedUnits.plus(legacyQuantity).greaterThan(itemQuantity)) {
        throw new Error("Fulfillment cost allocations do not reconcile to the delivered quantity.");
      }
      const legacyUnitCogsValue =
        item.legacyInventoryUnitCogs ??
          item.agreedUnitCogsVatInclusiveAtAcceptance ??
          item.legacyUnitCogsVatInclusiveAtAcceptance ??
          item.costPrice;
      const legacyUnitCogs = new Prisma.Decimal(String(legacyUnitCogsValue ?? 0));
      if (legacyQuantity.greaterThan(0) &&
        (legacyUnitCogsValue === undefined || legacyUnitCogsValue === null ||
          !legacyUnitCogs.isFinite() || legacyUnitCogs.isNegative())) {
        throw Object.assign(new Error("Delivered legacy inventory is missing a verifiable unit COGS value."), {
          code: "DISTRIBUTOR_COGS_SOURCE_UNAVAILABLE",
        });
      }
      costedQuantity = costedQuantity.plus(legacyQuantity);
      return total.plus(allocatedCost).plus(legacyQuantity.mul(legacyUnitCogs));
    }, new Prisma.Decimal(0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (!costedQuantity.equals(totalQuantity)) {
      throw new Error("Fulfillment cost quantities do not reconcile to the delivered order quantities.");
    }
    cogsSource = "FULFILLMENT_INVENTORY_COST";
  } else if (client.manufacturerInventoryCostAllocation?.findMany) {
    const allocations = await client.manufacturerInventoryCostAllocation.findMany({
      where: { orderId, state: { in: ["CONSUMED", "RESERVED"] } },
      include: { costLayer: { select: { unitCogs: true } } },
    });
    if (allocations.length) {
      resolvedCost = allocations.reduce((total, allocation) => {
        const quantity = new Prisma.Decimal(String(allocation.quantity ?? 0));
        const unitCogs = new Prisma.Decimal(String(allocation.costLayer?.unitCogs ?? 0));
        return total.plus(quantity.mul(unitCogs));
      }, new Prisma.Decimal(0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      cogsSource = "MANUFACTURER_COST_ALLOCATION";
    } else if (Array.isArray(items) && items.length) {
      const lineCosts = items.map((item) => {
        const quantity = new Prisma.Decimal(String(item.quantity ?? item.qty ?? 0));
        const unitCost = item.legacyInventoryUnitCogs ??
          item.agreedUnitCogsVatInclusiveAtAcceptance ??
          item.legacyUnitCogsVatInclusiveAtAcceptance ??
          item.costPrice;
        if (!quantity.isFinite() || !quantity.greaterThan(0) ||
          unitCost === undefined || unitCost === null) return null;
        const unitCostDecimal = new Prisma.Decimal(String(unitCost));
        if (!unitCostDecimal.isFinite() || unitCostDecimal.isNegative()) return null;
        return quantity.mul(unitCostDecimal);
      });
      if (lineCosts.every(Boolean)) {
        resolvedCost = lineCosts.reduce((total, amount) => total.plus(amount), new Prisma.Decimal(0))
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        cogsSource = "LEGACY_ORDER_ITEM_COST";
      }
    }
  }
  if (deliveredQuantity !== null && totalQuantity > 0 && deliveredQuantity < totalQuantity) {
    resolvedCost = resolvedCost.mul(deliveredQuantity).div(totalQuantity)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  }
  return {
    netSalesAmount: netSalesAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    costAmount: resolvedCost,
    pricingSource,
    cogsSource,
    vatRate,
  };
};

const applyOutstandingCounterSaleReversals = async ({ distributorId, distributorName, document, client }) => {
  if (!document?.id || !client.distributorServiceEarning?.findMany) return;
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributorId,
    displayName: distributorName,
  }, { client });
  const reversals = await client.distributorServiceEarning.findMany({
    where: { distributorId, serviceType: "COUNTER_SALE_REVERSAL" },
    orderBy: { effectiveAt: "asc" },
  });
  for (const reversal of reversals) {
    if (!reversal.accountingDocumentId) {
      throw new Error(`Counter-sale reversal ${reversal.id} is missing its payable credit note.`);
    }
    const remaining = new Prisma.Decimal(String(reversal.payableAmount)).abs()
      .minus(new Prisma.Decimal(String(reversal.appliedReversalAmount || 0)));
    if (!remaining.greaterThan(0)) continue;
    const allocation = await allocatePaymentToDocuments({
      partyId: party.id,
      side: "PAYABLE",
      amount: remaining,
      journalEntryId: reversal.journalEntryId,
      allocationType: "OFFSET",
      targetDocumentIds: [document.id],
      sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING"],
      notes: `Apply hub sale return reversal ${reversal.id} against distributor payable.`,
      idempotencyKey: `${reversal.id}:OFFSET:${document.id}`,
    }, { client });
    if (allocation.totalAllocated.greaterThan(0)) {
      const creditNoteAllocation = await allocatePaymentToDocuments({
        partyId: party.id,
        side: "PAYABLE",
        amount: allocation.totalAllocated,
        journalEntryId: reversal.journalEntryId,
        allocationType: "OFFSET",
        targetDocumentIds: [reversal.accountingDocumentId],
        sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING_REVERSAL"],
        notes: `Apply hub sale return credit note ${reversal.accountingDocumentId}.`,
        idempotencyKey: `${reversal.id}:CREDIT_NOTE_OFFSET:${document.id}`,
      }, { client });
      if (!creditNoteAllocation.totalAllocated.equals(allocation.totalAllocated)) {
        throw new Error(`Counter-sale reversal credit note ${reversal.accountingDocumentId} is out of balance.`);
      }
      await client.distributorServiceEarning.update({
        where: { id: reversal.id },
        data: { appliedReversalAmount: new Prisma.Decimal(String(reversal.appliedReversalAmount || 0)).plus(allocation.totalAllocated) },
      });
    }
  }
};

export const accrueDistributorDeliveryEarning = async ({
  distributorId,
  distributorName,
  assignmentId,
  orderId,
  saleBaseAmount = undefined,
  costAmount = undefined,
  inventoryItems = null,
  deliveredQuantity = null,
  fulfillmentAttemptId = null,
  deliveryChargeOverride = null,
  effectiveAt = new Date(),
  client = prisma,
  rateCardResolver = resolveActiveRateCard,
  journalPoster = postJournalEntry,
} = {}) => {
  if (!distributorId || !distributorName || !assignmentId || !orderId) {
    throw new Error("Distributor, assignment, and order details are required to accrue delivery earnings.");
  }
  if (!client.distributorServiceEarning) {
    throw new Error("Distributor service earning storage is unavailable. Apply the pending Prisma migration first.");
  }

  const idempotencyKey = fulfillmentAttemptId
    ? `DISTRIBUTOR_DELIVERY_EARNING:${assignmentId}:ATTEMPT:${fulfillmentAttemptId}`
    : `DISTRIBUTOR_DELIVERY_EARNING:${assignmentId}`;
  const prior = await client.distributorServiceEarning.findUnique({ where: { idempotencyKey } });
  if (prior) {
    if (prior.distributorId !== distributorId || prior.orderId !== orderId) {
      throw new Error("Delivery earning idempotency key is already associated with a different source.");
    }
    return prior;
  }

  const rateCard = await rateCardResolver({
    distributorId,
    effectiveAt,
    client,
  });
  const deliveryCharge = money(
    deliveryChargeOverride === null ? rateCard.deliveryCharge : deliveryChargeOverride,
    "Delivery charge",
  );
  const incentiveAmount = money(0, "Delivery incentive");
  const {
    netSalesAmount,
    costAmount: resolvedCostAmount,
    cogsSource: cogsSource,
    pricingSource,
    vatRate: salesVatRate,
  } = await resolveOrderCommissionBase({
    orderId,
    saleBaseAmount,
    costAmount,
    inventoryItems,
    deliveredQuantity,
    client,
  });
  const commission = commissionForBasis({
    rateCard,
    netSalesAmount,
    costAmount: resolvedCostAmount,
    cogsSource,
  });
  const commissionAmount = commission.commissionAmount;
  const payableAmount = deliveryCharge.plus(incentiveAmount).plus(commissionAmount)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  const vatInvoiceVerified = false;
  const vatRate = new Prisma.Decimal(0);
  const vatAmount = new Prisma.Decimal(0);
  const rateSnapshot = {
    rateCardId: rateCard.rateCardId || null,
    isDefaultFallback: Boolean(rateCard.isDefaultFallback),
    deliveryCharge: deliveryCharge.toFixed(2),
    incentiveAmount: incentiveAmount.toFixed(2),
    commissionBasis: commission.basis,
    commissionEligibleAmount: commission.eligibleAmount.toFixed(2),
    netSalesAmount: netSalesAmount.toFixed(2),
    costAmount: commission.costAmount.toFixed(2),
    pricingSource,
    salesVatRate: salesVatRate.toFixed(2),
    cogsSource,
    commissionRateSnapshot: commission.commissionRate.toFixed(2),
    deliveredQuantity: deliveredQuantity,
    fulfillmentAttemptId,
    commissionRate: String(rateCard.commissionRate ?? 0),
    commissionAmount: commissionAmount.toFixed(2),
    otherCharges: "0.00",
    vatRate: vatRate.toFixed(2),
    vatAmount: vatAmount.toFixed(2),
    vatInvoiceVerified,
    taxTreatment: "NO_RECOVERABLE_INPUT_VAT_WITHOUT_VERIFIED_INVOICE",
  };
  const earning = await client.distributorServiceEarning.create({
    data: {
      distributorId,
      assignmentId,
      orderId,
      serviceType: "DELIVERY",
      idempotencyKey,
      rateCardId: rateCard.rateCardId || null,
      effectiveAt,
      deliveryCharge,
      incentiveAmount,
      commissionAmount,
      commissionBasis: commission.basis,
      commissionEligibleAmount: commission.eligibleAmount,
      costAmount: commission.costAmount,
      commissionRateSnapshot: commission.commissionRate,
      otherCharges: new Prisma.Decimal(0),
      vatRate,
      vatAmount,
      vatInvoiceVerified,
      payableAmount,
      snapshot: rateSnapshot,
    },
  });

  if (payableAmount.isZero()) return earning;

  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributorId,
    displayName: distributorName,
  }, { client });
  const journal = await journalPoster({
    transactionDate: effectiveAt,
    sourceType: "DISTRIBUTOR_SERVICE_EARNING",
    sourceId: earning.id,
    idempotencyKey,
    referenceNumber: `DIST-EARN-${assignmentId.slice(-8)}${fulfillmentAttemptId ? `-${fulfillmentAttemptId.slice(-6)}` : ""}`,
    description: `Distributor delivery earning for order ${orderId}`,
    lines: [
      {
        mappingKey: "DELIVERY_EXPENSE",
        debit: deliveryCharge.plus(incentiveAmount),
        credit: 0,
        description: `Distributor delivery service expense for order ${orderId}`,
        accountingPartyId: party.id,
      },
      ...(commissionAmount.greaterThan(0) ? [{
        mappingKey: "DISTRIBUTOR_COMMISSION_EXPENSE",
        debit: commissionAmount,
        credit: 0,
        description: `Distributor sales commission expense for order ${orderId}`,
        accountingPartyId: party.id,
      }] : []),
      {
        mappingKey: "DISTRIBUTOR_PAYABLE",
        debit: 0,
        credit: payableAmount,
        description: `Distributor service payable for order ${orderId}`,
        accountingPartyId: party.id,
      },
    ],
    client,
  });
  const document = await createAccountingDocument({
    documentType: "BILL",
    documentNumber: `DIST-EARN-${earning.id}`,
    partyId: party.id,
    side: "PAYABLE",
    sourceType: "DISTRIBUTOR_SERVICE_EARNING",
    sourceId: earning.id,
    issueDate: effectiveAt,
    amount: payableAmount,
    idempotencyKey,
    notes: JSON.stringify(rateSnapshot),
  }, { client });

  const updatedEarning = await client.distributorServiceEarning.update({
    where: { id: earning.id },
    data: {
      accountingDocumentId: document.id,
      journalEntryId: journal.id,
    },
  });
  await applyOutstandingCounterSaleReversals({ distributorId, distributorName, document, client });
  return updatedEarning;
};

export const accrueDistributorServiceCharge = async ({
  distributorId,
  distributorName,
  assignmentId,
  orderId,
  sourceId,
  rateCardId = null,
  serviceType,
  chargeAmount,
  commissionAmount = new Prisma.Decimal(0),
  commissionBasis = "NET_SALES",
  commissionEligibleAmount = new Prisma.Decimal(0),
  costAmount = new Prisma.Decimal(0),
  commissionRateSnapshot = new Prisma.Decimal(0),
  snapshotDetails = {},
  vatRate = 0,
  effectiveAt = new Date(),
  client = prisma,
  journalPoster = postJournalEntry,
} = {}) => {
  const normalizedType = String(serviceType || "").trim().toUpperCase();
  if (!["RETURN", "EXCHANGE", "NCM_TRANSFER", "STOCK_TRANSFER", "COUNTER_SALE"].includes(normalizedType)) {
    throw new Error("Distributor service charge must be a RETURN, EXCHANGE, STOCK_TRANSFER, or COUNTER_SALE.");
  }
  if (!distributorId || !distributorName || !assignmentId || !orderId || !sourceId) {
    throw new Error("Distributor, assignment, order, and service source details are required.");
  }
  if (!client.distributorServiceEarning) {
    throw new Error("Distributor service earning storage is unavailable. Apply the pending Prisma migration first.");
  }

  const idempotencyKey = `DISTRIBUTOR_${normalizedType}_EARNING:${sourceId}`;
  const prior = await client.distributorServiceEarning.findUnique({ where: { idempotencyKey } });
  if (prior) {
    if (prior.distributorId !== distributorId || prior.orderId !== orderId || prior.serviceType !== normalizedType) {
      throw new Error("Service earning idempotency key is already associated with a different source.");
    }
    return prior;
  }

  const serviceCharge = money(chargeAmount, `${normalizedType} service charge`);
  const normalizedCommissionAmount = money(commissionAmount, "Distributor commission amount");
  const normalizedVatRate = money(vatRate, "Distributor service VAT rate");
  const normalizedCommissionBasis = normalizeCommissionBasis(commissionBasis);
  if (!["NET_SALES", "GROSS_PROFIT"].includes(normalizedCommissionBasis)) {
    throw new Error("Distributor commission basis must be NET_SALES or GROSS_PROFIT.");
  }
  if (normalizedVatRate.greaterThan(100)) {
    throw new Error("Distributor service VAT rate cannot exceed 100%.");
  }
  const vatAmount = serviceCharge.mul(normalizedVatRate).div(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const payableAmount = serviceCharge.plus(vatAmount).plus(normalizedCommissionAmount)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const snapshot = {
    serviceType: normalizedType,
    serviceCharge: serviceCharge.toFixed(2),
    rateCardId,
    vatRate: normalizedVatRate.toFixed(2),
    vatAmount: vatAmount.toFixed(2),
    taxTreatment: ["NCM_TRANSFER", "STOCK_TRANSFER"].includes(normalizedType)
      ? "STOCK_TRANSFER_FEE_NO_VAT"
      : normalizedType === "COUNTER_SALE"
        ? "HUB_COUNTER_SALE_FEE_NO_VAT"
        : "RATE_CARD_SERVICE_CHARGE",
    commissionBasis: normalizedCommissionBasis,
    commissionEligibleAmount: normalizedCommissionAmount.isZero() ? "0.00" : money(commissionEligibleAmount, "Commission eligible amount").toFixed(2),
    costAmount: money(costAmount, "Commission COGS amount").toFixed(2),
    commissionRateSnapshot: money(commissionRateSnapshot, "Commission rate snapshot").toFixed(2),
    commissionAmount: normalizedCommissionAmount.toFixed(2),
    ...snapshotDetails,
  };
  const earning = await client.distributorServiceEarning.create({
    data: {
      distributorId,
      assignmentId,
      orderId,
      serviceType: normalizedType,
      idempotencyKey,
      rateCardId,
      effectiveAt,
      deliveryCharge: new Prisma.Decimal(0),
      incentiveAmount: new Prisma.Decimal(0),
      commissionAmount: normalizedCommissionAmount,
      commissionBasis: ["NET_SALES", "GROSS_PROFIT"].includes(normalizedCommissionBasis)
        ? normalizedCommissionBasis
        : "NET_SALES",
      commissionEligibleAmount: money(commissionEligibleAmount, "Commission eligible amount"),
      costAmount: money(costAmount, "Commission COGS amount"),
      commissionRateSnapshot: money(commissionRateSnapshot, "Commission rate snapshot"),
      otherCharges: serviceCharge,
      vatRate: normalizedVatRate,
      vatAmount,
      vatInvoiceVerified: false,
      payableAmount,
      snapshot,
    },
  });
  if (payableAmount.isZero()) return earning;

  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributorId,
    displayName: distributorName,
  }, { client });
  const expenseMappingKey = normalizedType === "STOCK_TRANSFER"
    ? "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE"
    : normalizedType === "NCM_TRANSFER"
      ? "DISTRIBUTOR_NCM_TRANSFER_EXPENSE"
      : normalizedType === "COUNTER_SALE"
        ? "DISTRIBUTOR_COUNTER_SALE_EXPENSE"
        : "DELIVERY_EXPENSE";
  const journal = await journalPoster({
    transactionDate: effectiveAt,
    sourceType: "DISTRIBUTOR_SERVICE_EARNING",
    sourceId: earning.id,
    idempotencyKey,
    referenceNumber: `DIST-${normalizedType}-${String(sourceId).slice(-8)}`,
    description: `Distributor ${normalizedType.toLowerCase()} service earning for order ${orderId}`,
    createdBy: "SYSTEM",
    lines: [
      {
        mappingKey: expenseMappingKey,
        debit: serviceCharge.plus(vatAmount),
        credit: 0,
        description: `Distributor ${normalizedType.toLowerCase()} service expense for order ${orderId}`,
        accountingPartyId: party.id,
      },
      ...(normalizedCommissionAmount.greaterThan(0) ? [{
        mappingKey: "DISTRIBUTOR_COMMISSION_EXPENSE",
        debit: normalizedCommissionAmount,
        credit: 0,
        description: `Distributor sales commission expense for order ${orderId}`,
        accountingPartyId: party.id,
      }] : []),
      {
        mappingKey: "DISTRIBUTOR_PAYABLE",
        debit: 0,
        credit: payableAmount,
        description: `Distributor ${normalizedType.toLowerCase()} service payable for order ${orderId}`,
        accountingPartyId: party.id,
      },
    ],
    client,
  });
  const document = await createAccountingDocument({
    documentType: "BILL",
    documentNumber: `DIST-${normalizedType}-${earning.id}`,
    partyId: party.id,
    side: "PAYABLE",
    sourceType: "DISTRIBUTOR_SERVICE_EARNING",
    sourceId: earning.id,
    issueDate: effectiveAt,
    amount: payableAmount,
    idempotencyKey,
    notes: JSON.stringify(snapshot),
  }, { client });

  const updatedEarning = await client.distributorServiceEarning.update({
    where: { id: earning.id },
    data: {
      accountingDocumentId: document.id,
      journalEntryId: journal.id,
    },
  });
  await applyOutstandingCounterSaleReversals({ distributorId, distributorName, document, client });
  return updatedEarning;
};

export const accrueDistributorCounterSaleEarning = async ({
  distributorId,
  distributorName,
  assignmentId,
  orderId,
  saleBaseAmount,
  costAmount = undefined,
  inventoryItems = null,
  deliveredQuantity = null,
  effectiveAt = new Date(),
  client = prisma,
  rateCardResolver = resolveActiveRateCard,
  journalPoster = postJournalEntry,
} = {}) => {
  const rateCard = await rateCardResolver({ distributorId, effectiveAt, client });
  const chargeAmount = money(rateCard.counterSaleCharge ?? 0, "Hub counter sale charge");
  const base = await resolveOrderCommissionBase({
    orderId,
    saleBaseAmount,
    costAmount,
    inventoryItems,
    deliveredQuantity,
    client,
  });
  const commission = commissionForBasis({
    rateCard,
    netSalesAmount: base.netSalesAmount,
    costAmount: base.costAmount,
    cogsSource: base.cogsSource,
  });
  if (chargeAmount.isZero() && commission.commissionAmount.isZero()) return null;
  return accrueDistributorServiceCharge({
    distributorId,
    distributorName,
    assignmentId,
    orderId,
    sourceId: orderId,
    rateCardId: rateCard.rateCardId || null,
    serviceType: "COUNTER_SALE",
    chargeAmount,
    commissionAmount: commission.commissionAmount,
    commissionBasis: commission.basis,
    commissionEligibleAmount: commission.eligibleAmount,
    costAmount: commission.costAmount,
    commissionRateSnapshot: commission.commissionRate,
    vatRate: 0,
    effectiveAt,
    snapshotDetails: {
      saleBaseAmount: money(saleBaseAmount, "Hub sale merchandise amount").toFixed(2),
      netSalesAmount: base.netSalesAmount.toFixed(2),
      pricingSource: base.pricingSource,
      salesVatRate: base.vatRate.toFixed(2),
      cogsSource: base.cogsSource,
    },
    client,
    journalPoster,
  });
};

export const reverseDistributorCounterSaleEarning = async ({
  returnRecord,
  distributorName,
  effectiveAt = new Date(),
  client = prisma,
  journalPoster = postJournalEntry,
} = {}) => {
  if (!returnRecord?.id || !returnRecord.orderId || !returnRecord.distributorId) return null;
  const idempotencyKey = `DISTRIBUTOR_COUNTER_SALE_REVERSAL:${returnRecord.id}`;
  const prior = await client.distributorServiceEarning.findUnique({ where: { idempotencyKey } });
  if (prior) return prior;

  const order = await client.order.findUnique({
    where: { id: returnRecord.orderId },
    select: { id: true, orderType: true, directOrderType: true, items: true, distributorId: true },
  });
  if (
    !order ||
    order.orderType !== "DIRECT_DISTRIBUTOR" ||
    order.directOrderType !== "HUB_VISIT" ||
    order.distributorId !== returnRecord.distributorId
  ) return null;

  const originalEarning = await client.distributorServiceEarning.findUnique({
    where: { idempotencyKey: `DISTRIBUTOR_COUNTER_SALE_EARNING:${order.id}` },
  });
  if (!originalEarning) return null;
  const originalBase = new Prisma.Decimal(String(originalEarning.snapshot?.saleBaseAmount || 0));
  if (!originalBase.greaterThan(0)) return null;

  const items = Array.isArray(returnRecord.items)
    ? returnRecord.items
    : typeof returnRecord.items === "string"
      ? JSON.parse(returnRecord.items)
      : [];
  const returnedBase = items.reduce((total, item) => {
    const value = Number(item.refundAmount ?? (Number(item.unitPrice || 0) * Number(item.quantity || 0)));
    return total + (Number.isFinite(value) && value > 0 ? value : 0);
  }, 0);
  if (returnedBase <= 0) return null;

  const existingReversals = await client.distributorServiceEarning.findMany({
    where: { distributorId: returnRecord.distributorId, orderId: order.id, serviceType: "COUNTER_SALE_REVERSAL" },
  });
  const alreadyReversed = existingReversals.reduce(
    (total, earning) => total.plus(new Prisma.Decimal(String(earning.payableAmount)).abs()),
    new Prisma.Decimal(0),
  );
  const originalPayable = new Prisma.Decimal(String(originalEarning.payableAmount));
  const proportionalAmount = originalPayable.mul(returnedBase).div(originalBase)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const reversalAmount = Prisma.Decimal.min(proportionalAmount, Prisma.Decimal.max(new Prisma.Decimal(0), originalPayable.minus(alreadyReversed)));
  if (!reversalAmount.greaterThan(0)) return null;

  const earning = await client.distributorServiceEarning.create({
    data: {
      distributorId: returnRecord.distributorId,
      assignmentId: returnRecord.assignmentId || originalEarning.assignmentId,
      orderId: order.id,
      serviceType: "COUNTER_SALE_REVERSAL",
      idempotencyKey,
      rateCardId: originalEarning.rateCardId,
      effectiveAt,
      deliveryCharge: new Prisma.Decimal(0),
      incentiveAmount: new Prisma.Decimal(0),
      commissionAmount: new Prisma.Decimal(0),
      otherCharges: reversalAmount.negated(),
      vatRate: new Prisma.Decimal(0),
      vatAmount: new Prisma.Decimal(0),
      vatInvoiceVerified: false,
      payableAmount: reversalAmount.negated(),
      appliedReversalAmount: new Prisma.Decimal(0),
      snapshot: {
        serviceType: "COUNTER_SALE_REVERSAL",
        originalEarningId: originalEarning.id,
        returnId: returnRecord.id,
        returnedMerchandiseAmount: returnedBase.toFixed(2),
        originalMerchandiseAmount: originalBase.toFixed(2),
        reversalAmount: reversalAmount.toFixed(2),
        commissionReversalAmount: new Prisma.Decimal(String(originalEarning.commissionAmount || 0))
          .mul(returnedBase)
          .div(originalBase)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
          .toFixed(2),
        commissionBasis: originalEarning.commissionBasis || "NET_SALES",
        commissionEligibleAmount: String(originalEarning.commissionEligibleAmount || "0"),
        costAmount: String(originalEarning.costAmount || "0"),
        commissionRateSnapshot: String(originalEarning.commissionRateSnapshot || "0"),
      },
    },
  });
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: returnRecord.distributorId,
    displayName: distributorName,
  }, { client });
  const journal = await journalPoster({
    transactionDate: effectiveAt,
    sourceType: "DISTRIBUTOR_SERVICE_EARNING",
    sourceId: earning.id,
    idempotencyKey,
    referenceNumber: `DIST-COUNTER-RETURN-${String(returnRecord.id).slice(-8)}`,
    description: `Reverse hub counter sale earning for return ${returnRecord.id}`,
    lines: [
      {
        mappingKey: "DISTRIBUTOR_PAYABLE",
        debit: reversalAmount,
        credit: 0,
        description: `Reduce distributor payable for returned hub sale ${order.id}`,
        accountingPartyId: party.id,
      },
      {
        mappingKey: "DISTRIBUTOR_COUNTER_SALE_EXPENSE",
        debit: 0,
        credit: reversalAmount,
        description: `Reverse hub counter sale compensation for order ${order.id}`,
        accountingPartyId: party.id,
      },
    ],
    client,
  });
  const creditNote = await createAccountingDocument({
    documentType: "CREDIT_NOTE",
    documentNumber: `DIST-COUNTER-RETURN-${earning.id}`,
    partyId: party.id,
    side: "PAYABLE",
    sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL",
    sourceId: earning.id,
    issueDate: effectiveAt,
    amount: reversalAmount,
    idempotencyKey: `${idempotencyKey}:CREDIT_NOTE`,
    notes: JSON.stringify(earning.snapshot),
  }, { client });
  const allocation = await allocatePaymentToDocuments({
    partyId: party.id,
    side: "PAYABLE",
    amount: reversalAmount,
    journalEntryId: journal.id,
    allocationType: "OFFSET",
    sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING"],
    notes: `Apply hub sale return reversal for return ${returnRecord.id}.`,
    idempotencyKey: `${idempotencyKey}:OFFSET`,
  }, { client });
  if (allocation.totalAllocated.greaterThan(0)) {
    const creditNoteAllocation = await allocatePaymentToDocuments({
      partyId: party.id,
      side: "PAYABLE",
      amount: allocation.totalAllocated,
      journalEntryId: journal.id,
      allocationType: "OFFSET",
      targetDocumentIds: [creditNote.id],
      sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING_REVERSAL"],
      notes: `Apply hub sale return credit note for return ${returnRecord.id}.`,
      idempotencyKey: `${idempotencyKey}:CREDIT_NOTE_OFFSET`,
    }, { client });
    if (!creditNoteAllocation.totalAllocated.equals(allocation.totalAllocated)) {
      throw new Error(`Counter-sale reversal credit note ${creditNote.id} is out of balance.`);
    }
  }
  return client.distributorServiceEarning.update({
    where: { id: earning.id },
    data: {
      journalEntryId: journal.id,
      accountingDocumentId: creditNote.id,
      appliedReversalAmount: allocation.totalAllocated,
    },
  });
};

export const reverseDistributorHubSaleEarnings = async ({
  returnRecord,
  distributorName,
  effectiveAt = new Date(),
  client = prisma,
  journalPoster = postJournalEntry,
  allocationService = allocatePaymentToDocuments,
} = {}) => {
  if (!returnRecord?.id || !returnRecord.orderId || !returnRecord.distributorId) return [];
  const originals = await client.distributorServiceEarning.findMany({
    where: {
      distributorId: returnRecord.distributorId,
      orderId: returnRecord.orderId,
      serviceType: { in: ["COUNTER_SALE", "STOCK_TRANSFER"] },
    },
    orderBy: { createdAt: "asc" },
  });
  if (!originals.length) return [];

  const returnItems = Array.isArray(returnRecord.items)
    ? returnRecord.items
    : typeof returnRecord.items === "string"
      ? JSON.parse(returnRecord.items)
      : [];
  const returnedMerchandiseAmount = returnItems.reduce((total, item) => {
    const quantity = new Prisma.Decimal(String(item.quantity ?? 0));
    const unitPrice = new Prisma.Decimal(String(item.unitPrice ?? 0));
    const amount = new Prisma.Decimal(String(item.refundAmount ?? unitPrice.mul(quantity)));
    if (!quantity.isFinite() || quantity.isNegative() || !amount.isFinite() || amount.isNegative()) {
      throw new Error(`Hub-sale return ${returnRecord.id} has invalid item quantities or values.`);
    }
    return total.plus(amount);
  }, new Prisma.Decimal(0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const returnedQuantity = returnItems.reduce((total, item) => {
    const quantity = new Prisma.Decimal(String(item.quantity ?? 0));
    if (!quantity.isFinite() || quantity.isNegative()) {
      throw new Error(`Hub-sale return ${returnRecord.id} has invalid item quantities.`);
    }
    return total.plus(quantity);
  }, new Prisma.Decimal(0));
  if (!returnedQuantity.greaterThan(0)) {
    throw new Error(`Hub-sale return ${returnRecord.id} is missing its returned item quantities.`);
  }

  const stockTransferQuantity = originals
    .filter((earning) => earning.serviceType === "STOCK_TRANSFER")
    .reduce((total, earning) => {
      const quantity = new Prisma.Decimal(String(earning.snapshot?.quantity ?? 0));
      if (!quantity.isFinite() || !quantity.greaterThan(0)) {
        throw new Error(`Stock-transfer earning ${earning.id} is missing its fulfilled quantity snapshot.`);
      }
      return total.plus(quantity);
    }, new Prisma.Decimal(0));
  const existingReversals = await client.distributorServiceEarning.findMany({
    where: {
      distributorId: returnRecord.distributorId,
      orderId: returnRecord.orderId,
      serviceType: { in: ["COUNTER_SALE_REVERSAL", "COMMISSION_REVERSAL", "HUB_SALE_REVERSAL"] },
    },
  });
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: returnRecord.distributorId,
    displayName: distributorName,
  }, { client });
  const reversals = [];

  for (const original of originals) {
    const idempotencyKey = `DISTRIBUTOR_HUB_SALE_REVERSAL:${returnRecord.id}:${original.id}`;
    const prior = await client.distributorServiceEarning.findUnique({ where: { idempotencyKey } });
    if (prior) {
      reversals.push(prior);
      continue;
    }

    const alreadyReversed = existingReversals
      .filter((reversal) => reversal.snapshot?.originalEarningId === original.id)
      .reduce(
        (total, reversal) => total.plus(new Prisma.Decimal(String(reversal.payableAmount || 0)).abs()),
        new Prisma.Decimal(0),
      );
    const originalPayable = new Prisma.Decimal(String(original.payableAmount || 0));
    if (!originalPayable.isFinite() || originalPayable.isNegative()) {
      throw new Error(`Hub-sale earning ${original.id} has an invalid payable amount.`);
    }
    const originalBase = original.serviceType === "COUNTER_SALE"
      ? new Prisma.Decimal(String(original.snapshot?.saleBaseAmount ?? 0))
      : stockTransferQuantity;
    if (!originalBase.isFinite() || !originalBase.greaterThan(0)) {
      throw new Error(`Hub-sale earning ${original.id} is missing its return-allocation snapshot.`);
    }
    const returnedBase = original.serviceType === "COUNTER_SALE"
      ? returnedMerchandiseAmount
      : returnedQuantity;
    const proportionalAmount = originalPayable.mul(returnedBase).div(originalBase)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const remaining = Prisma.Decimal.max(
      originalPayable.minus(alreadyReversed),
      0,
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const reversalAmount = Prisma.Decimal.min(proportionalAmount, remaining)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (!reversalAmount.greaterThan(0)) continue;

    const originalServiceCharge = new Prisma.Decimal(String(original.otherCharges || 0))
      .plus(new Prisma.Decimal(String(original.vatAmount || 0)));
    const serviceCharge = originalServiceCharge.mul(reversalAmount).div(originalPayable)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const commission = reversalAmount.minus(serviceCharge);
    if (!serviceCharge.plus(commission).equals(reversalAmount)) {
      throw new Error(`Hub-sale earning ${original.id} does not reconcile to its payable amount.`);
    }
    const reversal = await client.distributorServiceEarning.create({
      data: {
        distributorId: original.distributorId,
        assignmentId: original.assignmentId,
        orderId: original.orderId,
        serviceType: "HUB_SALE_REVERSAL",
        idempotencyKey,
        rateCardId: original.rateCardId,
        effectiveAt,
        deliveryCharge: new Prisma.Decimal(0),
        incentiveAmount: new Prisma.Decimal(0),
        commissionAmount: new Prisma.Decimal(0),
        otherCharges: serviceCharge.negated(),
        vatRate: new Prisma.Decimal(0),
        vatAmount: new Prisma.Decimal(0),
        vatInvoiceVerified: false,
        payableAmount: reversalAmount.negated(),
        appliedReversalAmount: new Prisma.Decimal(0),
        snapshot: {
          serviceType: "HUB_SALE_REVERSAL",
          originalEarningId: original.id,
          originalServiceType: original.serviceType,
          returnId: returnRecord.id,
          returnedMerchandiseAmount: returnedMerchandiseAmount.toFixed(2),
          returnedQuantity: returnedQuantity.toString(),
          allocationBasis: original.serviceType === "COUNTER_SALE" ? "MERCHANDISE_VALUE" : "RETURNED_QUANTITY",
          reversalAmount: reversalAmount.toFixed(2),
        },
      },
    });
    const expenseMappingKey = original.serviceType === "STOCK_TRANSFER"
      ? "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE"
      : "DISTRIBUTOR_COUNTER_SALE_EXPENSE";
    const journalLines = [
      {
        mappingKey: "DISTRIBUTOR_PAYABLE",
        debit: reversalAmount,
        credit: 0,
        description: `Reverse distributor hub-sale payable for return ${returnRecord.id}`,
        accountingPartyId: party.id,
      },
      ...(serviceCharge.greaterThan(0) ? [{
        mappingKey: expenseMappingKey,
        debit: 0,
        credit: serviceCharge,
        description: `Reverse ${original.serviceType.toLowerCase()} expense for return ${returnRecord.id}`,
        accountingPartyId: party.id,
      }] : []),
      ...(commission.greaterThan(0) ? [{
        mappingKey: "DISTRIBUTOR_COMMISSION_EXPENSE",
        debit: 0,
        credit: commission,
        description: `Reverse distributor commission for return ${returnRecord.id}`,
        accountingPartyId: party.id,
      }] : []),
    ];
    const journal = await journalPoster({
      transactionDate: effectiveAt,
      sourceType: "DISTRIBUTOR_SERVICE_EARNING",
      sourceId: reversal.id,
      idempotencyKey,
      referenceNumber: `DIST-HUB-REV-${String(returnRecord.id).slice(-8)}`,
      description: `Reverse all hub-sale compensation for return ${returnRecord.id}`,
      lines: journalLines,
      client,
    });
    const creditNote = await createAccountingDocument({
      documentType: "CREDIT_NOTE",
      documentNumber: `DIST-HUB-RETURN-${reversal.id}`,
      partyId: party.id,
      side: "PAYABLE",
      sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL",
      sourceId: reversal.id,
      issueDate: effectiveAt,
      amount: reversalAmount,
      idempotencyKey: `${idempotencyKey}:CREDIT_NOTE`,
      notes: JSON.stringify(reversal.snapshot),
    }, { client });
    const allocation = await allocationService({
      partyId: party.id,
      side: "PAYABLE",
      amount: reversalAmount,
      journalEntryId: journal.id,
      allocationType: "OFFSET",
      sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING"],
      notes: `Apply hub-sale compensation reversal for return ${returnRecord.id}.`,
      idempotencyKey: `${idempotencyKey}:OFFSET`,
    }, { client });
    if (allocation.totalAllocated.greaterThan(0)) {
      const creditNoteAllocation = await allocationService({
        partyId: party.id,
        side: "PAYABLE",
        amount: allocation.totalAllocated,
        journalEntryId: journal.id,
        allocationType: "OFFSET",
        targetDocumentIds: [creditNote.id],
        sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING_REVERSAL"],
        notes: `Apply hub-sale compensation credit note for return ${returnRecord.id}.`,
        idempotencyKey: `${idempotencyKey}:CREDIT_NOTE_OFFSET`,
      }, { client });
      if (!creditNoteAllocation.totalAllocated.equals(allocation.totalAllocated)) {
        throw new Error(`Hub-sale compensation credit note ${creditNote.id} is out of balance.`);
      }
    }
    reversals.push(await client.distributorServiceEarning.update({
      where: { id: reversal.id },
      data: {
        journalEntryId: journal.id,
        accountingDocumentId: creditNote.id,
        appliedReversalAmount: allocation.totalAllocated,
      },
    }));
  }
  return reversals;
};

export const reverseDistributorCommissionEarnings = async ({
  returnRecord,
  distributorName,
  effectiveAt = new Date(),
  client = prisma,
  journalPoster = postJournalEntry,
} = {}) => {
  if (!returnRecord?.id || !returnRecord.orderId || !returnRecord.distributorId) return [];
  if (!client.distributorServiceEarning) return [];

  const order = await client.order.findUnique({
    where: { id: returnRecord.orderId },
    select: { id: true, amount: true, deliveryFee: true, loyaltyDiscount: true },
  });
  if (!order) return [];

  const originalNetSales = new Prisma.Decimal(String(order.amount ?? 0))
    .minus(new Prisma.Decimal(String(order.deliveryFee ?? 0)))
    .minus(new Prisma.Decimal(String(order.loyaltyDiscount ?? 0)));
  if (!originalNetSales.greaterThan(0)) return [];

  const items = Array.isArray(returnRecord.items)
    ? returnRecord.items
    : typeof returnRecord.items === "string"
      ? JSON.parse(returnRecord.items)
      : [];
  const returnedNetSales = items.reduce((total, item) => {
    const refundAmount = Number(item.refundAmount ?? (Number(item.unitPrice || 0) * Number(item.quantity || 0)));
    return total.plus(refundAmount > 0 && Number.isFinite(refundAmount) ? refundAmount : 0);
  }, new Prisma.Decimal(0));
  if (!returnedNetSales.greaterThan(0)) return [];

  const earnings = await client.distributorServiceEarning.findMany({
    where: {
      distributorId: returnRecord.distributorId,
      orderId: order.id,
      serviceType: { in: ["DELIVERY", "STOCK_TRANSFER", "NCM_TRANSFER", "RETURN", "EXCHANGE"] },
    },
  });
  const reversals = [];
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: returnRecord.distributorId,
    displayName: distributorName,
  }, { client });

  for (const earning of earnings) {
    const originalCommission = new Prisma.Decimal(String(earning.commissionAmount || 0));
    if (!originalCommission.greaterThan(0)) continue;

    const idempotencyKey = `DISTRIBUTOR_COMMISSION_REVERSAL:${returnRecord.id}:${earning.id}`;
    const prior = await client.distributorServiceEarning.findUnique({ where: { idempotencyKey } });
    if (prior) {
      reversals.push(prior);
      continue;
    }

    const reversalAmount = Prisma.Decimal.min(
      originalCommission,
      originalCommission.mul(returnedNetSales).div(originalNetSales)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
    );
    if (!reversalAmount.greaterThan(0)) continue;

    const reversal = await client.distributorServiceEarning.create({
      data: {
        distributorId: returnRecord.distributorId,
        assignmentId: earning.assignmentId,
        orderId: order.id,
        serviceType: "COMMISSION_REVERSAL",
        idempotencyKey,
        rateCardId: earning.rateCardId,
        effectiveAt,
        deliveryCharge: new Prisma.Decimal(0),
        incentiveAmount: new Prisma.Decimal(0),
        commissionAmount: new Prisma.Decimal(0),
        commissionBasis: earning.commissionBasis || "NET_SALES",
        commissionEligibleAmount: earning.commissionEligibleAmount || new Prisma.Decimal(0),
        costAmount: earning.costAmount || new Prisma.Decimal(0),
        commissionRateSnapshot: earning.commissionRateSnapshot || new Prisma.Decimal(0),
        otherCharges: reversalAmount.negated(),
        vatRate: new Prisma.Decimal(0),
        vatAmount: new Prisma.Decimal(0),
        vatInvoiceVerified: false,
        payableAmount: reversalAmount.negated(),
        appliedReversalAmount: new Prisma.Decimal(0),
        snapshot: {
          serviceType: "COMMISSION_REVERSAL",
          originalEarningId: earning.id,
          originalServiceType: earning.serviceType,
          returnId: returnRecord.id,
          originalNetSalesAmount: originalNetSales.toFixed(2),
          returnedNetSalesAmount: returnedNetSales.toFixed(2),
          commissionReversalAmount: reversalAmount.toFixed(2),
          commissionBasis: earning.commissionBasis || "NET_SALES",
          commissionEligibleAmount: String(earning.commissionEligibleAmount || "0"),
          costAmount: String(earning.costAmount || "0"),
          commissionRateSnapshot: String(earning.commissionRateSnapshot || "0"),
        },
      },
    });

    const expenseMappingKey = earning.serviceType === "STOCK_TRANSFER"
      ? "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE"
      : earning.serviceType === "NCM_TRANSFER"
        ? "DISTRIBUTOR_NCM_TRANSFER_EXPENSE"
        : earning.serviceType === "COUNTER_SALE"
          ? "DISTRIBUTOR_COUNTER_SALE_EXPENSE"
          : "DELIVERY_EXPENSE";
    const journal = await journalPoster({
      transactionDate: effectiveAt,
      sourceType: "DISTRIBUTOR_SERVICE_EARNING",
      sourceId: reversal.id,
      idempotencyKey,
      referenceNumber: `DIST-COMM-REV-${String(returnRecord.id).slice(-8)}`,
      description: `Reverse distributor commission earning for return ${returnRecord.id}`,
      lines: [
        {
          mappingKey: "DISTRIBUTOR_PAYABLE",
          debit: reversalAmount,
          credit: 0,
          description: `Reduce distributor payable for commission reversal ${reversal.id}`,
          accountingPartyId: party.id,
        },
        {
          mappingKey: expenseMappingKey,
          debit: 0,
          credit: reversalAmount,
          description: `Reverse distributor commission expense for return ${returnRecord.id}`,
          accountingPartyId: party.id,
        },
      ],
      client,
    });
    const creditNote = await createAccountingDocument({
      documentType: "CREDIT_NOTE",
      documentNumber: `DIST-COMM-REV-${reversal.id}`,
      partyId: party.id,
      side: "PAYABLE",
      sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL",
      sourceId: reversal.id,
      issueDate: effectiveAt,
      amount: reversalAmount,
      idempotencyKey: `${idempotencyKey}:CREDIT_NOTE`,
      notes: JSON.stringify(reversal.snapshot),
    }, { client });
    const allocation = await allocatePaymentToDocuments({
      partyId: party.id,
      side: "PAYABLE",
      amount: reversalAmount,
      journalEntryId: journal.id,
      allocationType: "OFFSET",
      targetDocumentIds: [creditNote.id],
      sourceTypes: ["DISTRIBUTOR_SERVICE_EARNING_REVERSAL"],
      notes: `Apply commission credit note for return ${returnRecord.id}.`,
      idempotencyKey: `${idempotencyKey}:CREDIT_NOTE_OFFSET`,
    }, { client });
    if (!allocation.totalAllocated.equals(reversalAmount)) {
      throw new Error(`Commission reversal credit note ${creditNote.id} is out of balance.`);
    }

    reversals.push(await client.distributorServiceEarning.update({
      where: { id: reversal.id },
      data: {
        journalEntryId: journal.id,
        accountingDocumentId: creditNote.id,
        appliedReversalAmount: reversalAmount,
      },
    }));
  }
  return reversals;
};

export const accrueDistributorNcmTransferEarning = async ({
  distributorId,
  distributorName,
  assignmentId,
  orderId,
  deliveryOrderId,
  effectiveAt = new Date(),
  client = prisma,
  rateCardResolver = resolveActiveRateCard,
  accrueServiceCharge = accrueDistributorServiceCharge,
} = {}) => {
  if (!deliveryOrderId) {
    throw new Error("NCM delivery record ID is required to accrue a transfer earning.");
  }
  const rateCard = await rateCardResolver({ distributorId, effectiveAt, client });
  const chargeAmount = money(rateCard.ncmTransferCharge ?? 0, "NCM transfer charge");
  if (chargeAmount.isZero()) return null;

  return accrueServiceCharge({
    distributorId,
    distributorName,
    assignmentId,
    orderId,
    sourceId: deliveryOrderId,
    rateCardId: rateCard.rateCardId || null,
    serviceType: "NCM_TRANSFER",
    chargeAmount,
    effectiveAt,
    client,
  });
};

const countOrderUnits = (items) => {
  let normalizedItems = items;
  if (typeof normalizedItems === "string") {
    try {
      normalizedItems = JSON.parse(normalizedItems);
    } catch {
      throw new Error("Delivered order items are not valid JSON.");
    }
  }
  if (!Array.isArray(normalizedItems) || normalizedItems.length === 0) {
    throw new Error("Delivered order must contain at least one product item.");
  }
  return normalizedItems.reduce((total, item) => {
    const quantity = Number(item?.quantity ?? item?.qty);
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new Error("Every delivered product must have a positive whole-number quantity.");
    }
    const nextTotal = total + quantity;
    if (!Number.isSafeInteger(nextTotal)) {
      throw new Error("Delivered product quantity exceeds the supported whole-number range.");
    }
    return nextTotal;
  }, 0);
};

export const accrueDistributorStockTransferEarning = async ({
  distributorId,
  distributorName,
  assignmentId,
  orderId,
  fulfillmentAttemptId = null,
  fulfillmentChannel = null,
  items,
  effectiveAt = new Date(),
  client = prisma,
  rateCardResolver = resolveActiveRateCard,
  accrueServiceCharge = accrueDistributorServiceCharge,
  journalPoster = postJournalEntry,
} = {}) => {
  if (!distributorId || !distributorName || !assignmentId || !orderId) {
    throw new Error("Distributor, assignment, and order details are required for stock-transfer compensation.");
  }
  const quantity = countOrderUnits(items);
  const rateCard = await rateCardResolver({ distributorId, effectiveAt, client });
  const unitCharge = money(
    rateCard.stockTransferCharge ?? rateCard.ncmTransferCharge ?? 0,
    "Stock transfer charge per product",
  );
  const chargeAmount = unitCharge.mul(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (chargeAmount.isZero()) return null;

  return accrueServiceCharge({
    distributorId,
    distributorName,
    assignmentId,
    orderId,
    sourceId: fulfillmentAttemptId || orderId,
    rateCardId: rateCard.rateCardId || null,
    serviceType: "STOCK_TRANSFER",
    chargeAmount,
    effectiveAt,
    snapshotDetails: {
      quantity,
      unitCharge: unitCharge.toFixed(2),
      fulfillmentType: "SUCCESSFULLY_DELIVERED_PRODUCT_UNITS",
      fulfillmentAttemptId,
      ...(fulfillmentChannel ? { fulfillmentChannel } : {}),
    },
    client,
    journalPoster,
  });
};
