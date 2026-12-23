import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  applyInventoryMovement,
  ensureInventoryLocation,
  ensureInventorySku,
} from "../services/inventoryLedgerService.js";
import { ensureAccountingParty } from "../services/accountingPartyService.js";
import { createAccountingDocument } from "../services/accountingSubledgerService.js";
import { postJournalEntry } from "../services/accountingPostingEngine.js";
import { resolveSellerTaxTreatment } from "../services/sellerTaxProfileService.js";
import { hasValidVatSupplierIdentity } from "../services/manufacturerTaxIdentity.js";
import {
  normalizeAdminGoodsPurchaseInput,
  validateAdminGoodsPurchaseVatApproval,
} from "../services/adminGoodsPurchaseService.js";
import { isDuplicateAdminPurchaseInvoice } from "../services/adminPurchaseInvoiceService.js";
import { normalizeAdminGoodsInboundFreightInput } from "../services/adminGoodsInboundFreightService.js";

const errorResponse = (res, error, action) => {
  console.error(`${action} error:`, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : "The admin goods operation could not be completed.",
    ...(error.code ? { code: error.code } : {}),
  });
};

const purchaseInclude = {
  lines: {
    include: {
      product: { select: { id: true, name: true, costPrice: true } },
      inventorySku: { select: { id: true, size: true, color: true } },
      costLayer: {
        include: {
          serializedUnits: { select: { id: true, unitCode: true } },
        },
      },
    },
  },
  stockLocation: { select: { id: true, kind: true, name: true } },
  paidFromAccount: { select: { id: true, accountName: true, accountType: true } },
  inboundFreightBills: { orderBy: [{ billDate: "desc" }, { createdAt: "desc" }] },
};

const supplierPartyKey = (supplierName, supplierVatNumber, supplierPanNumber) => {
  const identity = supplierVatNumber
    ? String(supplierVatNumber).trim()
    : supplierPanNumber
      ? `PAN:${String(supplierPanNumber).trim()}`
      : "";
  return crypto
    .createHash("sha256")
    .update(`${identity}|${String(supplierName || "").trim().toLowerCase()}`)
    .digest("hex");
};

const purchaseRequestHash = (purchase) => crypto.createHash("sha256").update(JSON.stringify({
  supplierName: purchase.supplierName,
  supplierVatNumber: purchase.supplierVatNumber,
  ...(purchase.invoiceType === "PAN"
    ? { supplierPanNumber: purchase.supplierPanNumber, invoiceType: purchase.invoiceType }
    : {}),
  invoiceNumber: purchase.invoiceNumber,
  invoiceEvidenceUrl: purchase.invoiceEvidenceUrl,
  purchaseDate: purchase.purchaseDate.toISOString(),
  vatBill: purchase.vatBill,
  vatRate: purchase.vatRate?.toString() || null,
  grossAmount: purchase.grossAmount.toString(),
  landedCostAmount: purchase.landedCostAmount.toString(),
  vatAmount: purchase.vatAmount.toString(),
  paidAmount: purchase.paidAmount.toString(),
  paidFromAccountId: purchase.paidFromAccountId,
  lines: [...purchase.lines]
    .map((line) => ({
      inventorySkuId: line.inventorySkuId,
      productId: line.productId,
      size: line.size,
      color: line.color,
      quantity: line.quantity,
      grossAmount: line.grossAmount.toString(),
      vatAmount: line.vatAmount.toString(),
      landedCostAmount: line.landedCostAmount.toString(),
    }))
    .sort((left, right) => left.inventorySkuId.localeCompare(right.inventorySkuId)),
})).digest("hex");

const accountStatusFor = (paidAmount, remainingAmount) => (
  remainingAmount.isZero() ? "SETTLED" : paidAmount.greaterThan(0) ? "PARTIALLY_PAID" : "UNPAID"
);

export const listAdminGoodsPurchases = async (_req, res) => {
  try {
    const purchases = await prisma.adminGoodsPurchase.findMany({
        include: purchaseInclude,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
      });
    return res.json({ success: true, purchases });
  } catch (error) {
    return errorResponse(res, error, "listAdminGoodsPurchases");
  }
};

export const listAdminGoodsTreasuryAccounts = async (_req, res) => {
  try {
    const accounts = await prisma.financialAccount.findMany({
      where: {
        status: "ACTIVE",
        currency: "NPR",
        accountingAccount: { isActive: true, accountType: "ASSET", normalBalance: "DEBIT" },
      },
      select: { id: true, accountName: true, accountType: true, currentBalance: true, reservedBalance: true },
      orderBy: [{ isDefault: "desc" }, { accountName: "asc" }],
    });
    return res.json({ success: true, accounts });
  } catch (error) {
    return errorResponse(res, error, "listAdminGoodsTreasuryAccounts");
  }
};

const normalizeProductOptions = (values) => (Array.isArray(values) ? values : [])
  .map((value) => String(typeof value === "object" ? value?.name ?? value?.value ?? "" : value).trim())
  .filter(Boolean);

export const getAdminGoodsCatalog = async (_req, res) => {
  try {
    const products = await prisma.product.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        published: true,
        image: true,
        sizes: true,
        colors: true,
        variants: true,
        inventorySkus: { where: { isActive: true }, select: { id: true, size: true, color: true } },
      },
      orderBy: { name: "asc" },
      take: 2000,
    });
    const catalog = products.map((product) => {
      const savedVariants = Array.isArray(product.variants) ? product.variants : [];
      const variants = savedVariants
        .map((variant) => ({
          size: String(variant?.size || "").trim(),
          color: String(variant?.color || "").trim(),
        }))
        .filter((variant) => variant.size && variant.color);
      if (!variants.length) {
        const sizes = normalizeProductOptions(product.sizes);
        const colors = normalizeProductOptions(product.colors);
        const productSizes = sizes.length ? sizes : ["Standard"];
        const productColors = colors.length ? colors : ["Standard"];
        for (const size of productSizes) {
          for (const color of productColors) variants.push({ size, color });
        }
      }
      variants.push(...product.inventorySkus.map((sku) => ({
        size: String(sku.size || "").trim(),
        color: String(sku.color || "").trim(),
      })).filter((variant) => variant.size && variant.color));
      const skuByVariant = new Map(product.inventorySkus.map((sku) => [
        `${sku.size.trim().replace(/\s+/g, " ").toLowerCase()}|${sku.color.trim().replace(/\s+/g, " ").toLowerCase()}`,
        sku.id,
      ]));
      const uniqueVariants = new Map();
      for (const variant of variants) {
        const key = `${variant.size.replace(/\s+/g, " ").toLowerCase()}|${variant.color.replace(/\s+/g, " ").toLowerCase()}`;
        if (!uniqueVariants.has(key)) {
          uniqueVariants.set(key, {
            ...variant,
            inventorySkuId: skuByVariant.get(key) || null,
          });
        }
      }
      return {
        id: product.id,
        name: product.name,
        published: product.published,
        image: product.image,
        variants: [...uniqueVariants.values()],
      };
    });
    return res.json({ success: true, products: catalog });
  } catch (error) {
    return errorResponse(res, error, "getAdminGoodsCatalog");
  }
};

export const createAdminGoodsPurchase = async (req, res) => {
  try {
    const idempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!idempotencyKey || idempotencyKey.length > 191) {
      throw Object.assign(new Error("Provide a valid Idempotency-Key for this purchase."), {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }
    const normalized = normalizeAdminGoodsPurchaseInput(req.body);
    const requestHash = purchaseRequestHash(normalized);
    const result = await prisma.$transaction(async (tx) => {
      const replay = await tx.adminGoodsPurchase.findUnique({
        where: { idempotencyKey },
        include: purchaseInclude,
      });
      if (replay) {
        if (replay.idempotencyRequestHash !== requestHash) {
          throw Object.assign(new Error("This purchase idempotency key was already used with different purchase details."), {
            statusCode: 409,
            code: "IDEMPOTENCY_CONFLICT",
          });
        }
        return { purchase: replay, replayed: true };
      }

      if (normalized.invoiceNumber) {
        const [goodsInvoices, giftInvoices] = await Promise.all([
          tx.adminGoodsPurchase.findMany({
            where: { invoiceNumber: normalized.invoiceNumber },
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true, supplierPanNumber: true, invoiceType: true },
          }),
          tx.adminGiftPurchase.findMany({
            where: { invoiceNumber: normalized.invoiceNumber },
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true },
          }),
        ]);
        if ([...goodsInvoices, ...giftInvoices]
          .some((existing) => isDuplicateAdminPurchaseInvoice(existing, normalized))) {
          throw Object.assign(new Error("This supplier and invoice reference are already recorded for an Admin purchase."), {
            statusCode: 409,
            code: "DUPLICATE_PURCHASE_INVOICE",
          });
        }
      }

      const skus = [];
      for (const line of normalized.lines) {
        let sku;
        if (line.inventorySkuId) {
          sku = await tx.inventorySku.findFirst({
            where: {
              id: line.inventorySkuId,
              isActive: true,
              product: { deletedAt: null },
            },
            select: { id: true, productId: true, size: true, color: true },
          });
        } else {
          const product = await tx.product.findFirst({
            where: { id: line.productId, deletedAt: null },
            select: { id: true },
          });
          if (product) {
            sku = await ensureInventorySku(tx, {
              productId: product.id,
              size: line.size,
              color: line.color,
            });
            if (!sku.isActive) sku = null;
          }
        }
        if (!sku) {
          throw Object.assign(new Error("Every purchased variant must be active and belong to an existing catalog product."), {
            statusCode: 409,
            code: "SKU_INACTIVE",
          });
        }
        if (line.productId && line.productId !== sku.productId) {
          throw Object.assign(new Error("A purchase line's selected variant does not belong to its product."), {
            statusCode: 400,
            code: "SKU_PRODUCT_MISMATCH",
          });
        }
        if (line.size && line.size.toLowerCase() !== sku.size.toLowerCase() ||
            line.color && line.color.toLowerCase() !== sku.color.toLowerCase()) {
          throw Object.assign(new Error("A purchase line's size or color does not match the selected inventory SKU."), {
            statusCode: 400,
            code: "SKU_VARIANT_MISMATCH",
          });
        }
        line.inventorySkuId = sku.id;
        line.productId = sku.productId;
        line.size = sku.size;
        line.color = sku.color;
        skus.push(sku);
      }
      const skuById = new Map(skus.map((sku) => [sku.id, sku]));

      let treasuryAccount = null;
      if (normalized.paidAmount.greaterThan(0)) {
        treasuryAccount = await tx.financialAccount.findFirst({
          where: {
            id: normalized.paidFromAccountId,
            status: "ACTIVE",
            currency: "NPR",
            accountingAccount: {
              isActive: true,
              accountType: "ASSET",
              normalBalance: "DEBIT",
            },
          },
          include: { accountingAccount: { select: { id: true, accountName: true } } },
        });
        if (!treasuryAccount) {
          throw Object.assign(new Error("Select an active NPR Treasury account mapped to an active asset account."), {
            statusCode: 400,
            code: "INVALID_TREASURY_ACCOUNT",
          });
        }
        const available = new Prisma.Decimal(String(treasuryAccount.currentBalance))
          .minus(new Prisma.Decimal(String(treasuryAccount.reservedBalance || 0)));
        if (available.lessThan(normalized.paidAmount)) {
          throw Object.assign(new Error(`Insufficient unreserved funds in ${treasuryAccount.accountName}.`), {
            statusCode: 409,
            code: "INSUFFICIENT_TREASURY_FUNDS",
          });
        }
      }

      const stockLocation = await ensureInventoryLocation(tx, {
        kind: normalized.vatBill ? "ADMIN_HUB_PENDING_VAT" : "ADMIN_HUB",
        name: normalized.vatBill ? "Admin Hub — VAT Review Hold" : "Admin Hub",
      });
      const purchase = await tx.adminGoodsPurchase.create({
        data: {
          idempotencyKey,
          idempotencyRequestHash: requestHash,
          supplierName: normalized.supplierName,
          supplierVatNumber: normalized.supplierVatNumber,
          supplierPanNumber: normalized.supplierPanNumber,
          invoiceNumber: normalized.invoiceNumber,
          invoiceEvidenceUrl: normalized.invoiceEvidenceUrl,
          purchaseDate: normalized.purchaseDate,
          invoiceType: normalized.invoiceType,
          vatBill: normalized.vatBill,
          vatAmount: normalized.vatAmount,
          vatRate: normalized.vatRate,
          grossAmount: normalized.grossAmount,
          landedCostAmount: normalized.landedCostAmount,
          paidAmount: normalized.paidAmount,
          payableAmount: normalized.payableAmount,
          vatStatus: normalized.vatStatus,
          paidFromAccountId: normalized.paidFromAccountId,
          stockLocationId: stockLocation.id,
          createdBy: req.auth?.accountId || null,
        },
      });

      for (const line of normalized.lines) {
        const sku = skuById.get(line.inventorySkuId);
        const createdLine = await tx.adminGoodsPurchaseLine.create({
          data: {
            purchaseId: purchase.id,
            productId: sku.productId,
            inventorySkuId: sku.id,
            quantity: line.quantity,
            grossAmount: line.grossAmount,
            vatAmount: line.vatAmount,
            landedCostAmount: line.landedCostAmount,
          },
        });
        const layer = await tx.manufacturerInventoryCostLayer.create({
          data: {
            adminGoodsPurchaseLineId: createdLine.id,
            productId: sku.productId,
            inventorySkuId: sku.id,
            size: sku.size,
            color: sku.color,
            producedQuantity: line.quantity,
            availableQuantity: line.quantity,
            consumedQuantity: 0,
            unitCogs: line.unitCogs,
            unitVatAmount: line.vatAmount.div(line.quantity),
            manufacturerPayableRecognizedAtProduction: true,
            vatTreatment: normalized.vatBill ? "PENDING_REVIEW" : "EXEMPT",
            vatRate: normalized.vatRate || 0,
            vatInvoiceVerified: false,
            inputVatRecoverable: false,
            unitDeliveryCost: 0,
          },
        });
        await applyInventoryMovement(tx, {
          inventorySkuId: sku.id,
          destinationLocationId: stockLocation.id,
          quantity: line.quantity,
          movementType: "SUPPLIER_PURCHASE_RECEIPT",
          referenceType: "ADMIN_GOODS_PURCHASE",
          referenceId: purchase.id,
          productionCostLayerId: layer.id,
          idempotencyKey: `ADMIN_GOODS_PURCHASE:${purchase.id}:${sku.id}`,
          actorId: req.auth?.accountId || "system",
          actorRole: "ADMIN",
          reason: `Purchased ${line.quantity} units from ${normalized.supplierName}.`,
        });
      }

      let cashTransaction = null;
      if (normalized.paidAmount.greaterThan(0)) {
        const debited = await tx.financialAccount.updateMany({
          where: {
            id: treasuryAccount.id,
            status: "ACTIVE",
            currentBalance: treasuryAccount.currentBalance,
            reservedBalance: treasuryAccount.reservedBalance || new Prisma.Decimal(0),
          },
          data: { currentBalance: { decrement: normalized.paidAmount } },
        });
        if (debited.count !== 1) {
          throw Object.assign(new Error("Treasury balance changed. Refresh and retry the purchase."), {
            statusCode: 409,
            code: "TREASURY_BALANCE_CONFLICT",
          });
        }
        cashTransaction = await tx.cashTransaction.create({
          data: {
            idempotencyKey: `ADMIN_GOODS_PURCHASE:${purchase.id}:PAYMENT`,
            amount: normalized.paidAmount,
            type: "OUTFLOW",
            fromAccountId: treasuryAccount.id,
            category: "SUPPLIER_PAYMENT",
            partyName: normalized.supplierName,
            invoiceNumber: normalized.invoiceNumber || "",
            referenceId: purchase.id,
            description: `Goods purchase ${purchase.id} — upfront supplier payment`,
          },
        });
      }

      const supplierParty = await ensureAccountingParty({
        partyType: "VENDOR",
        sourceEntityId: supplierPartyKey(normalized.supplierName, normalized.supplierVatNumber, normalized.supplierPanNumber),
        displayName: normalized.supplierName,
        legalName: normalized.supplierName,
      }, { client: tx });
      const journalLines = [
        {
          mappingKey: "INVENTORY",
          debit: normalized.totalAmount,
          credit: 0,
          description: `Admin Hub goods and landed cost ${purchase.id}`,
          accountingPartyId: supplierParty.id,
          supplierName: normalized.supplierName,
        },
        ...(normalized.paidAmount.greaterThan(0) ? [{
          accountId: treasuryAccount.accountingAccountId,
          debit: 0,
          credit: normalized.paidAmount,
          description: `Upfront payment for goods purchase ${purchase.id}`,
          accountingPartyId: supplierParty.id,
          supplierName: normalized.supplierName,
        }] : []),
        ...(normalized.payableAmount.greaterThan(0) ? [{
          accountCode: "2110",
          debit: 0,
          credit: normalized.payableAmount,
          description: `Supplier payable for goods purchase ${purchase.id}`,
          accountingPartyId: supplierParty.id,
          supplierName: normalized.supplierName,
        }] : []),
      ];
      const journal = await postJournalEntry({
        transactionDate: normalized.purchaseDate,
        sourceType: "ADMIN_GOODS_PURCHASE",
        sourceId: purchase.id,
        idempotencyKey: `ADMIN_GOODS_PURCHASE:${purchase.id}`,
        referenceNumber: normalized.invoiceNumber || purchase.id.slice(-12),
        description: `Goods purchased into Admin Hub from ${normalized.supplierName}`,
        createdBy: req.auth?.accountId || "ADMIN",
        lines: journalLines,
        client: tx,
      });

      const accountingDocument = await createAccountingDocument({
        documentType: "BILL",
        documentNumber: `AGP-${purchase.id.replace(/-/g, "").slice(0, 24).toUpperCase()}`,
        partyId: supplierParty.id,
        partyTaxIdType: normalized.invoiceType === "NO_TAX_BILL" ? null : normalized.invoiceType,
        partyTaxIdNumber: normalized.supplierVatNumber || normalized.supplierPanNumber,
        side: "PAYABLE",
        sourceType: "ADMIN_GOODS_PURCHASE",
        sourceId: purchase.id,
        issueDate: normalized.purchaseDate,
        amount: normalized.totalAmount,
        notes: `Supplier bill ${normalized.invoiceNumber || "without invoice reference"}; includes landed cost of NPR ${normalized.landedCostAmount.toFixed(2)}. VAT status: ${normalized.vatStatus}.`,
        idempotencyKey: `ADMIN_GOODS_PURCHASE:${purchase.id}`,
      }, { client: tx });

      if (cashTransaction) {
        await tx.accountingAllocation.create({
          data: {
            documentId: accountingDocument.id,
            cashTransactionId: cashTransaction.id,
            journalEntryId: journal.id,
            allocationType: "CASH",
            amount: normalized.paidAmount,
            idempotencyKey: `ADMIN_GOODS_PURCHASE:${purchase.id}:ALLOCATION`,
            notes: "Initial payment recorded with the goods purchase.",
          },
        });
        await tx.accountingDocument.update({
          where: { id: accountingDocument.id },
          data: {
            allocatedAmount: normalized.paidAmount,
            remainingAmount: normalized.payableAmount,
            status: normalized.payableAmount.isZero() ? "PAID" : "PARTIALLY_PAID",
          },
        });
      }

      let payable = null;
      if (normalized.payableAmount.greaterThan(0)) {
        payable = await tx.accountPayable.create({
          data: {
            accountingPartyId: supplierParty.id,
            title: `Goods purchase ${normalized.invoiceNumber || purchase.id.slice(-8)}`,
            payeeName: normalized.supplierName,
            category: "SUPPLIER_INVOICE",
            referenceType: "ADMIN_GOODS_PURCHASE",
            referenceId: purchase.id,
            totalAmount: normalized.totalAmount,
            paidAmount: normalized.paidAmount,
            remainingBalance: normalized.payableAmount,
            invoiceNumber: normalized.invoiceNumber || "",
            status: accountStatusFor(normalized.paidAmount, normalized.payableAmount),
            priority: "MEDIUM",
            notes: `Supplier payable for Admin Hub goods purchase ${purchase.id}, including landed costs.`,
            settlementHistory: cashTransaction ? [{
              id: cashTransaction.id,
              date: new Date().toISOString(),
              amount: normalized.paidAmount.toFixed(2),
              fromAccountId: treasuryAccount.id,
              accountName: treasuryAccount.accountName,
              transactionId: cashTransaction.id,
              notes: "Upfront purchase payment",
            }] : [],
          },
        });
      }

      const saved = await tx.adminGoodsPurchase.update({
        where: { id: purchase.id },
        data: { journalEntryId: journal.id, payableId: payable?.id || null },
        include: purchaseInclude,
      });
      return { purchase: saved, replayed: false };
    }, { isolationLevel: "Serializable" });
    return res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    return errorResponse(res, error, "createAdminGoodsPurchase");
  }
};

export const reviewAdminGoodsPurchaseVat = async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    const decision = String(req.body?.decision || "").trim().toUpperCase();
    const reason = String(req.body?.reason || "").trim();
    if (!id || !["APPROVE", "REJECT"].includes(decision) || reason.length < 3 || reason.length > 2000) {
      throw Object.assign(new Error("Purchase ID, review decision, and a reason of 3 to 2,000 characters are required."), {
        statusCode: 400,
        code: "INVALID_PURCHASE_VAT_REVIEW",
      });
    }

    const purchase = await prisma.$transaction(async (tx) => {
      const current = await tx.adminGoodsPurchase.findUnique({
        where: { id },
        include: { lines: { include: { costLayer: true } }, stockLocation: true },
      });
      if (!current) {
        throw Object.assign(new Error("Admin goods purchase was not found."), {
          statusCode: 404,
          code: "ADMIN_GOODS_PURCHASE_NOT_FOUND",
        });
      }
      if (!current.vatBill || current.vatStatus !== "PENDING_REVIEW") {
        throw Object.assign(new Error("Only purchases with a VAT bill pending review can be approved or rejected."), {
          statusCode: 409,
          code: "PURCHASE_VAT_NOT_PENDING",
        });
      }

      let vatJournalEntryId = null;
      if (decision === "APPROVE") {
        validateAdminGoodsPurchaseVatApproval(current);
        if (!hasValidVatSupplierIdentity({ taxIdType: "VAT", taxIdNumber: current.supplierVatNumber })) {
          throw Object.assign(new Error("A valid supplier VAT identity is required before input VAT can be recognized."), {
            statusCode: 409,
            code: "PURCHASE_VAT_DOCUMENT_INCOMPLETE",
          });
        }
        const buyerTaxTreatment = await resolveSellerTaxTreatment(current.purchaseDate, { client: tx });
        if (buyerTaxTreatment.taxStatus !== "VAT_REGISTERED") {
          throw Object.assign(new Error("The business was not VAT-registered on the supplier invoice date; input VAT cannot be recognized."), {
            statusCode: 409,
            code: "BUYER_NOT_VAT_REGISTERED_ON_PURCHASE_DATE",
          });
        }
        const [goodsInvoices, giftInvoices] = await Promise.all([
          tx.adminGoodsPurchase.findMany({
            where: { invoiceNumber: current.invoiceNumber, id: { not: current.id } },
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true, supplierPanNumber: true, invoiceType: true },
          }),
          tx.adminGiftPurchase.findMany({
            where: { invoiceNumber: current.invoiceNumber },
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true },
          }),
        ]);
        if ([...goodsInvoices, ...giftInvoices]
          .some((existing) => isDuplicateAdminPurchaseInvoice(existing, current))) {
          throw Object.assign(new Error("This supplier and invoice reference are already recorded for an Admin purchase."), {
            statusCode: 409,
            code: "DUPLICATE_PURCHASE_INVOICE",
          });
        }
        const journal = await postJournalEntry({
          transactionDate: current.purchaseDate,
          sourceType: "ADMIN_GOODS_PURCHASE_INPUT_VAT",
          sourceId: current.id,
          idempotencyKey: `ADMIN_GOODS_PURCHASE_INPUT_VAT:${current.id}`,
          referenceNumber: current.invoiceNumber,
          description: `Recognize verified supplier input VAT for ${current.supplierName}. ${reason}`,
          createdBy: req.auth?.accountId || "ADMIN",
          lines: [
            {
              accountCode: "1150",
              debit: current.vatAmount,
              credit: 0,
              description: `Verified input VAT on supplier invoice ${current.invoiceNumber}`,
              supplierName: current.supplierName,
            },
            {
              mappingKey: "INVENTORY",
              debit: 0,
              credit: current.vatAmount,
              description: `Remove verified input VAT from Admin Hub inventory cost`,
              supplierName: current.supplierName,
            },
          ],
          client: tx,
        });
        vatJournalEntryId = journal.id;
      }

      const activeLocation = await ensureInventoryLocation(tx, {
        kind: "ADMIN_HUB",
        name: "Admin Hub",
      });
      for (const line of current.lines) {
        if (!line.costLayer) {
          throw Object.assign(new Error(`Purchase line ${line.id} is missing its inventory cost layer.`), {
            statusCode: 409,
            code: "PURCHASE_COST_LAYER_MISSING",
          });
        }
        if (decision === "APPROVE") {
          const unitVat = line.vatAmount.div(line.quantity);
          const unitCogs = line.grossAmount.minus(line.vatAmount)
            .plus(line.landedCostAmount)
            .div(line.quantity);
          await tx.manufacturerInventoryCostLayer.update({
            where: { id: line.costLayer.id },
            data: {
              unitCogs,
              unitVatAmount: unitVat,
              vatTreatment: "VERIFIED",
              vatInvoiceVerified: true,
              inputVatRecoverable: true,
            },
          });
        } else {
          await tx.manufacturerInventoryCostLayer.update({
            where: { id: line.costLayer.id },
            data: {
              vatTreatment: "VAT_INCLUSIVE",
              vatInvoiceVerified: false,
              inputVatRecoverable: false,
            },
          });
        }
        await applyInventoryMovement(tx, {
          inventorySkuId: line.inventorySkuId,
          sourceLocationId: current.stockLocationId,
          destinationLocationId: activeLocation.id,
          quantity: line.quantity,
          movementType: "TRANSFER_RECEIPT",
          referenceType: "ADMIN_GOODS_PURCHASE_VAT_REVIEW",
          referenceId: current.id,
          productionCostLayerId: line.costLayer.id,
          idempotencyKey: `ADMIN_GOODS_PURCHASE_VAT_REVIEW:${current.id}:${line.id}`,
          actorId: req.auth?.accountId || "system",
          actorRole: "ADMIN",
          reason: decision === "APPROVE"
            ? `Supplier VAT invoice verified: ${reason}`
            : `Supplier VAT claim rejected; gross cost retained: ${reason}`,
        });
      }
      return tx.adminGoodsPurchase.update({
        where: { id: current.id },
        data: {
          stockLocationId: activeLocation.id,
          vatStatus: decision === "APPROVE" ? "VERIFIED" : "REJECTED",
          vatReviewedAt: new Date(),
          vatReviewedBy: req.auth?.accountId || null,
          vatReviewReason: reason,
          vatJournalEntryId,
        },
        include: purchaseInclude,
      });
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, purchase });
  } catch (error) {
    return errorResponse(res, error, "reviewAdminGoodsPurchaseVat");
  }
};

export const createAdminGoodsInboundFreightBill = async (req, res) => {
  try {
    const purchaseId = String(req.params.id || "").trim();
    const idempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!purchaseId || !idempotencyKey || idempotencyKey.length > 191) {
      throw Object.assign(new Error("Provide the purchase and a valid Idempotency-Key."), {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }
    const normalized = normalizeAdminGoodsInboundFreightInput(req.body);
    const requestHash = crypto.createHash("sha256").update(JSON.stringify({
      ...normalized,
      freightAmount: normalized.freightAmount.toString(),
      vatAmount: normalized.vatAmount.toString(),
      vatRate: normalized.vatRate.toString(),
      grossAmount: normalized.grossAmount.toString(),
      paidAmount: normalized.paidAmount.toString(),
      payableAmount: normalized.payableAmount.toString(),
      billDate: normalized.billDate.toISOString(),
    })).digest("hex");

    const bill = await prisma.$transaction(async (tx) => {
      const replay = await tx.adminGoodsInboundFreightBill.findUnique({
        where: { idempotencyKey },
      });
      if (replay) {
        if (replay.idempotencyRequestHash !== requestHash) {
          throw Object.assign(new Error("This freight idempotency key was already used with different details."), {
            statusCode: 409,
            code: "IDEMPOTENCY_CONFLICT",
          });
        }
        return replay;
      }

      const existingFreightInvoices = await tx.adminGoodsInboundFreightBill.findMany({
        where: { invoiceNumber: normalized.invoiceNumber },
        select: { id: true, invoiceNumber: true, carrierName: true, supplierVatNumber: true },
      });
      if (existingFreightInvoices.some((existing) => isDuplicateAdminPurchaseInvoice({
        supplierName: existing.carrierName,
        supplierVatNumber: existing.supplierVatNumber,
        invoiceNumber: existing.invoiceNumber,
      }, {
        supplierName: normalized.carrierName,
        supplierVatNumber: normalized.supplierVatNumber,
        invoiceNumber: normalized.invoiceNumber,
      }))) {
        throw Object.assign(new Error("This carrier and invoice reference are already recorded."), {
          statusCode: 409,
          code: "DUPLICATE_FREIGHT_INVOICE",
        });
      }

      const purchase = await tx.adminGoodsPurchase.findUnique({
        where: { id: purchaseId },
        include: { lines: { include: { costLayer: true } } },
      });
      if (!purchase) throw Object.assign(new Error("Admin goods purchase was not found."), {
        statusCode: 404,
        code: "ADMIN_GOODS_PURCHASE_NOT_FOUND",
      });

      let treasuryAccount = null;
      if (normalized.paidAmount.greaterThan(0)) {
        treasuryAccount = await tx.financialAccount.findFirst({
          where: {
            id: normalized.paidFromAccountId,
            status: "ACTIVE",
            currency: "NPR",
            accountingAccount: { isActive: true, accountType: "ASSET", normalBalance: "DEBIT" },
          },
          include: { accountingAccount: { select: { id: true, accountName: true } } },
        });
        if (!treasuryAccount) throw Object.assign(new Error("Select an active NPR Treasury account."), {
          statusCode: 400,
          code: "INVALID_TREASURY_ACCOUNT",
        });
        const available = new Prisma.Decimal(String(treasuryAccount.currentBalance))
          .minus(new Prisma.Decimal(String(treasuryAccount.reservedBalance || 0)));
        if (available.lessThan(normalized.paidAmount)) throw Object.assign(new Error("Insufficient Treasury funds."), {
          statusCode: 409,
          code: "INSUFFICIENT_TREASURY_FUNDS",
        });
      }

      const totalNetGoods = purchase.lines.reduce((sum, line) =>
        sum.plus(line.grossAmount.minus(line.vatAmount)), new Prisma.Decimal(0));
      if (totalNetGoods.isZero()) throw Object.assign(new Error("The purchase has no net goods cost."), {
        statusCode: 409,
        code: "PURCHASE_NET_GOODS_MISSING",
      });

      let remainingFreight = normalized.freightAmount;
      let consumedFreightAmount = new Prisma.Decimal(0);
      let inventoryFreightAmount = new Prisma.Decimal(0);
      let consumedVatAmount = new Prisma.Decimal(0);
      let inventoryVatAmount = new Prisma.Decimal(0);

      for (let index = 0; index < purchase.lines.length; index += 1) {
        const line = purchase.lines[index];
        if (!line.costLayer) throw Object.assign(new Error("Purchase cost provenance is missing."), {
          statusCode: 409,
          code: "PURCHASE_COST_LAYER_MISSING",
        });
        const netGoods = line.grossAmount.minus(line.vatAmount);
        const allocated = index === purchase.lines.length - 1
          ? remainingFreight
          : Prisma.Decimal.min(
            remainingFreight,
            normalized.freightAmount.mul(netGoods).div(totalNetGoods).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
          );
        remainingFreight = remainingFreight.minus(allocated);
        const produced = line.costLayer.producedQuantity;
        const consumed = line.costLayer.consumedQuantity;
        const lineConsumedFreight = produced > 0
          ? allocated.mul(consumed).div(produced).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
          : new Prisma.Decimal(0);
        const lineInventoryFreight = allocated.minus(lineConsumedFreight);
        consumedFreightAmount = consumedFreightAmount.plus(lineConsumedFreight);
        inventoryFreightAmount = inventoryFreightAmount.plus(lineInventoryFreight);

        const allocatedVat = normalized.vatAmount.mul(allocated).div(normalized.freightAmount)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        const lineConsumedVat = produced > 0
          ? allocatedVat.mul(consumed).div(produced).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
          : new Prisma.Decimal(0);
        const lineInventoryVat = allocatedVat.minus(lineConsumedVat);
        consumedVatAmount = consumedVatAmount.plus(lineConsumedVat);
        inventoryVatAmount = inventoryVatAmount.plus(lineInventoryVat);

        const grossAllocation = allocated.plus(allocatedVat);
        await tx.manufacturerInventoryCostLayer.update({
          where: { id: line.costLayer.id },
          data: {
            unitCogs: line.costLayer.unitCogs.plus(
              grossAllocation.div(produced || 1).toDecimalPlaces(14, Prisma.Decimal.ROUND_HALF_UP),
            ),
          },
        });
        await tx.adminGoodsPurchaseLine.update({
          where: { id: line.id },
          data: { landedCostAmount: line.landedCostAmount.plus(allocated) },
        });
      }

      consumedFreightAmount = consumedFreightAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      inventoryFreightAmount = inventoryFreightAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      consumedVatAmount = consumedVatAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      inventoryVatAmount = inventoryVatAmount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

      const bill = await tx.adminGoodsInboundFreightBill.create({
        data: {
          purchaseId: purchase.id,
          idempotencyKey,
          idempotencyRequestHash: requestHash,
          carrierName: normalized.carrierName,
          supplierVatNumber: normalized.supplierVatNumber,
          invoiceNumber: normalized.invoiceNumber,
          invoiceEvidenceUrl: normalized.invoiceEvidenceUrl,
          billDate: normalized.billDate,
          vatBill: normalized.vatBill,
          freightAmount: normalized.freightAmount,
          vatAmount: normalized.vatAmount,
          vatRate: normalized.vatRate,
          grossAmount: normalized.grossAmount,
          paidAmount: normalized.paidAmount,
          payableAmount: normalized.payableAmount,
          paidFromAccountId: normalized.paidFromAccountId,
          consumedFreightAmount,
          inventoryFreightAmount,
          consumedVatAmount,
          inventoryVatAmount,
          vatStatus: normalized.vatBill ? "PENDING_REVIEW" : "NOT_CLAIMED",
          createdBy: req.auth?.accountId || "ADMIN",
        },
      });

      if (normalized.paidAmount.greaterThan(0)) {
        const debited = await tx.financialAccount.updateMany({
          where: {
            id: treasuryAccount.id,
            status: "ACTIVE",
            currentBalance: treasuryAccount.currentBalance,
            reservedBalance: treasuryAccount.reservedBalance || new Prisma.Decimal(0),
          },
          data: { currentBalance: { decrement: normalized.paidAmount } },
        });
        if (debited.count !== 1) throw Object.assign(new Error("Treasury balance changed. Refresh and retry."), {
          statusCode: 409,
          code: "TREASURY_BALANCE_CONFLICT",
        });
        await tx.cashTransaction.create({
          data: {
            idempotencyKey: `ADMIN_GOODS_FREIGHT:${bill.id}:PAYMENT`,
            amount: normalized.paidAmount,
            type: "OUTFLOW",
            fromAccountId: treasuryAccount.id,
            category: "SUPPLIER_PAYMENT",
            partyName: normalized.carrierName,
            invoiceNumber: normalized.invoiceNumber,
            referenceId: bill.id,
            description: `Separate freight bill ${bill.id}`,
          },
        });
      }

      const carrierParty = await ensureAccountingParty({
        partyType: "VENDOR",
        sourceEntityId: supplierPartyKey(normalized.carrierName, normalized.supplierVatNumber),
        displayName: normalized.carrierName,
        legalName: normalized.carrierName,
      }, { client: tx });

      const journal = await postJournalEntry({
        transactionDate: normalized.billDate,
        sourceType: "ADMIN_GOODS_INBOUND_FREIGHT",
        sourceId: bill.id,
        idempotencyKey: `ADMIN_GOODS_INBOUND_FREIGHT:${bill.id}`,
        referenceNumber: normalized.invoiceNumber,
        description: `Separate inbound freight bill for Admin goods purchase ${purchase.id}`,
        createdBy: req.auth?.accountId || "ADMIN",
        lines: [
          {
            accountCode: "5100",
            debit: consumedFreightAmount.plus(consumedVatAmount),
            credit: 0,
            description: "Freight cost adjustment for already consumed goods",
          },
          {
            mappingKey: "INVENTORY",
            debit: inventoryFreightAmount.plus(inventoryVatAmount),
            credit: 0,
            description: "Freight cost capitalization for remaining/transferred goods",
          },
          ...(normalized.paidAmount.greaterThan(0) ? [{
            accountId: treasuryAccount.accountingAccountId,
            debit: 0,
            credit: normalized.paidAmount,
            description: "Upfront freight payment",
          }] : []),
          ...(normalized.payableAmount.greaterThan(0) ? [{
            accountCode: "2110",
            debit: 0,
            credit: normalized.payableAmount,
            description: "Carrier payable",
            accountingPartyId: carrierParty.id,
            supplierName: normalized.carrierName,
          }] : []),
        ],
        client: tx,
      });

      const accountingDocument = await createAccountingDocument({
        documentType: "BILL",
        documentNumber: `AGF-${bill.id.replace(/-/g, "").slice(0, 24).toUpperCase()}`,
        partyId: carrierParty.id,
        partyTaxIdType: normalized.vatBill ? "VAT" : null,
        partyTaxIdNumber: normalized.supplierVatNumber,
        side: "PAYABLE",
        sourceType: "ADMIN_GOODS_INBOUND_FREIGHT",
        sourceId: bill.id,
        issueDate: normalized.billDate,
        amount: normalized.grossAmount,
        notes: `Separate inbound freight bill linked to Admin goods purchase ${purchase.id}.`,
        idempotencyKey: `ADMIN_GOODS_INBOUND_FREIGHT:DOCUMENT:${bill.id}`,
      }, { client: tx });

      let payable = null;
      if (normalized.payableAmount.greaterThan(0)) {
        payable = await tx.accountPayable.create({
          data: {
            accountingPartyId: carrierParty.id,
            title: `Inbound freight ${normalized.invoiceNumber}`,
            payeeName: normalized.carrierName,
            category: "SUPPLIER_INVOICE",
            referenceType: "ADMIN_GOODS_INBOUND_FREIGHT",
            referenceId: bill.id,
            totalAmount: normalized.grossAmount,
            paidAmount: normalized.paidAmount,
            remainingBalance: normalized.payableAmount,
            invoiceNumber: normalized.invoiceNumber,
            status: normalized.payableAmount.isZero()
              ? "SETTLED"
              : normalized.paidAmount.greaterThan(0) ? "PARTIALLY_PAID" : "UNPAID",
            notes: `Freight bill for Admin goods purchase ${purchase.id}.`,
          },
        });
      }

      await tx.adminGoodsPurchase.update({
        where: { id: purchase.id },
        data: { landedCostAmount: purchase.landedCostAmount.plus(normalized.freightAmount) },
      });
      return tx.adminGoodsInboundFreightBill.update({
        where: { id: bill.id },
        data: { journalEntryId: journal.id, payableId: payable?.id || null },
      });
    }, { isolationLevel: "Serializable" });
    return res.status(201).json({ success: true, bill });
  } catch (error) {
    return errorResponse(res, error, "createAdminGoodsInboundFreightBill");
  }
};

export const reviewAdminGoodsInboundFreightVat = async (req, res) => {
  try {
    const billId = String(req.params.billId || "").trim();
    const decision = String(req.body?.decision || "").trim().toUpperCase();
    const reason = String(req.body?.reason || "").trim();
    if (!billId || !["APPROVE", "REJECT"].includes(decision) || reason.length < 3 || reason.length > 2000) {
      throw Object.assign(new Error("Freight bill, review decision, and a reason of 3 to 2,000 characters are required."), {
        statusCode: 400,
        code: "INVALID_FREIGHT_VAT_REVIEW",
      });
    }
    const result = await prisma.$transaction(async (tx) => {
      const bill = await tx.adminGoodsInboundFreightBill.findUnique({
        where: { id: billId },
      });
      if (!bill) throw Object.assign(new Error("Freight bill was not found."), {
        statusCode: 404,
        code: "ADMIN_GOODS_FREIGHT_NOT_FOUND",
      });
      if (!bill.vatBill || bill.vatStatus !== "PENDING_REVIEW") {
        throw Object.assign(new Error("Only freight VAT bills pending review can be approved or rejected."), {
          statusCode: 409,
          code: "FREIGHT_VAT_NOT_PENDING",
        });
      }
      if (!/^\d{9}$/.test(String(bill.supplierVatNumber || ""))) {
        throw Object.assign(new Error("A valid carrier VAT identity is required."), {
          statusCode: 409,
          code: "FREIGHT_VAT_DOCUMENT_INCOMPLETE",
        });
      }
      const buyerTaxTreatment = await resolveSellerTaxTreatment(bill.billDate, { client: tx });
      if (decision === "APPROVE" && buyerTaxTreatment.taxStatus !== "VAT_REGISTERED") {
        throw Object.assign(new Error("The business was not VAT-registered on the freight invoice date."), {
          statusCode: 409,
          code: "BUYER_NOT_VAT_REGISTERED_ON_FREIGHT_DATE",
        });
      }

      let vatJournalEntryId = null;
      if (decision === "APPROVE") {
        const journal = await postJournalEntry({
          transactionDate: bill.billDate,
          sourceType: "ADMIN_GOODS_INBOUND_FREIGHT_INPUT_VAT",
          sourceId: bill.id,
          idempotencyKey: `ADMIN_GOODS_INBOUND_FREIGHT_INPUT_VAT:${bill.id}`,
          referenceNumber: bill.invoiceNumber,
          description: `Recognize verified freight input VAT for ${bill.carrierName}. ${reason}`,
          createdBy: req.auth?.accountId || "ADMIN",
          lines: [
            { accountCode: "1150", debit: bill.vatAmount, credit: 0, description: "Verified freight input VAT" },
            { accountCode: "5100", debit: 0, credit: bill.consumedVatAmount, description: "Remove freight VAT from consumed goods COGS" },
            { mappingKey: "INVENTORY", debit: 0, credit: bill.inventoryVatAmount, description: "Remove freight VAT from inventory cost" },
          ],
          client: tx,
        });
        vatJournalEntryId = journal.id;

        const purchase = await tx.adminGoodsPurchase.findUnique({
          where: { id: bill.purchaseId },
          include: { lines: { include: { costLayer: true } } },
        });
        if (purchase) {
          const totalFreightVat = bill.vatAmount;
          let remainingVat = totalFreightVat;
          for (let index = 0; index < purchase.lines.length; index += 1) {
            const line = purchase.lines[index];
            if (!line.costLayer) continue;
            const lineNetGoods = line.grossAmount.minus(line.vatAmount);
            const purchaseNetGoods = purchase.lines.reduce((sum, item) =>
              sum.plus(item.grossAmount.minus(item.vatAmount)), new Prisma.Decimal(0));
            const lineBaseVat = index === purchase.lines.length - 1
              ? remainingVat
              : Prisma.Decimal.min(
                remainingVat,
                totalFreightVat.mul(lineNetGoods).div(purchaseNetGoods).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
              );
            remainingVat = remainingVat.minus(lineBaseVat);
            await tx.manufacturerInventoryCostLayer.update({
              where: { id: line.costLayer.id },
              data: {
                unitCogs: line.costLayer.unitCogs.minus(
                  lineBaseVat.div(line.costLayer.producedQuantity || 1)
                    .toDecimalPlaces(14, Prisma.Decimal.ROUND_HALF_UP),
                ),
              },
            });
          }
        }
      }
      return tx.adminGoodsInboundFreightBill.update({
        where: { id: bill.id },
        data: {
          vatStatus: decision === "APPROVE" ? "VERIFIED" : "REJECTED",
          vatReviewedAt: new Date(),
          vatReviewedBy: req.auth?.accountId || null,
          vatReviewReason: reason,
          vatJournalEntryId,
        },
      });
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, bill: result });
  } catch (error) {
    return errorResponse(res, error, "reviewAdminGoodsInboundFreightVat");
  }
};
