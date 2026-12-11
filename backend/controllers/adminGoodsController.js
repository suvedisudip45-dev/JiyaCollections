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
      costLayer: true,
    },
  },
  stockLocation: { select: { id: true, kind: true, name: true } },
  paidFromAccount: { select: { id: true, accountName: true, accountType: true } },
};

const supplierPartyKey = (supplierName, supplierVatNumber) => crypto
  .createHash("sha256")
  .update(`${String(supplierVatNumber || "").trim()}|${String(supplierName || "").trim().toLowerCase()}`)
  .digest("hex");

const purchaseRequestHash = (purchase) => crypto.createHash("sha256").update(JSON.stringify({
  supplierName: purchase.supplierName,
  supplierVatNumber: purchase.supplierVatNumber,
  invoiceNumber: purchase.invoiceNumber,
  invoiceEvidenceUrl: purchase.invoiceEvidenceUrl,
  purchaseDate: purchase.purchaseDate.toISOString(),
  vatBill: purchase.vatBill,
  vatRate: purchase.vatRate?.toString() || null,
  grossAmount: purchase.grossAmount.toString(),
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
      where: { published: true, deletedAt: null },
      select: {
        id: true,
        name: true,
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

      if (normalized.vatBill) {
        const [duplicateGoodsInvoice, duplicateGiftInvoice] = await Promise.all([
          tx.adminGoodsPurchase.findFirst({
            where: {
              supplierVatNumber: normalized.supplierVatNumber,
              invoiceNumber: normalized.invoiceNumber,
              vatStatus: { in: ["PENDING_REVIEW", "VERIFIED"] },
            },
            select: { id: true },
          }),
          tx.adminGiftPurchase.findFirst({
            where: {
              supplierVatNumber: normalized.supplierVatNumber,
              invoiceNumber: normalized.invoiceNumber,
              vatStatus: { in: ["PENDING_REVIEW", "VERIFIED"] },
            },
            select: { id: true },
          }),
        ]);
        if (duplicateGoodsInvoice || duplicateGiftInvoice) {
          throw Object.assign(new Error("This supplier VAT number and invoice reference are already recorded."), {
            statusCode: 409,
            code: "DUPLICATE_PURCHASE_VAT_INVOICE",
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
              product: { published: true, deletedAt: null },
            },
            select: { id: true, productId: true, size: true, color: true },
          });
        } else {
          const product = await tx.product.findFirst({
            where: { id: line.productId, published: true, deletedAt: null },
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
          throw Object.assign(new Error("Every purchased variant must be active and belong to a published catalog product."), {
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
          invoiceNumber: normalized.invoiceNumber,
          invoiceEvidenceUrl: normalized.invoiceEvidenceUrl,
          purchaseDate: normalized.purchaseDate,
          vatBill: normalized.vatBill,
          vatAmount: normalized.vatAmount,
          vatRate: normalized.vatRate,
          grossAmount: normalized.grossAmount,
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
            unitCogs: line.grossAmount.div(line.quantity),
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
        sourceEntityId: supplierPartyKey(normalized.supplierName, normalized.supplierVatNumber),
        displayName: normalized.supplierName,
        legalName: normalized.supplierName,
      }, { client: tx });
      const journalLines = [
        {
          mappingKey: "INVENTORY",
          debit: normalized.grossAmount,
          credit: 0,
          description: `Admin hub inventory purchase ${purchase.id}`,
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
        partyTaxIdType: normalized.vatBill ? "VAT" : null,
        partyTaxIdNumber: normalized.supplierVatNumber,
        side: "PAYABLE",
        sourceType: "ADMIN_GOODS_PURCHASE",
        sourceId: purchase.id,
        issueDate: normalized.purchaseDate,
        amount: normalized.grossAmount,
        notes: `Supplier bill ${normalized.invoiceNumber || "without invoice reference"}. VAT status: ${normalized.vatStatus}.`,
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
            totalAmount: normalized.grossAmount,
            paidAmount: normalized.paidAmount,
            remainingBalance: normalized.payableAmount,
            invoiceNumber: normalized.invoiceNumber || "",
            status: accountStatusFor(normalized.paidAmount, normalized.payableAmount),
            priority: "MEDIUM",
            notes: `Supplier payable for Admin Hub goods purchase ${purchase.id}.`,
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
        const [duplicateGoodsInvoice, duplicateGiftInvoice] = await Promise.all([
          tx.adminGoodsPurchase.findFirst({
            where: {
              id: { not: current.id },
              supplierVatNumber: current.supplierVatNumber,
              invoiceNumber: current.invoiceNumber,
              vatStatus: { in: ["PENDING_REVIEW", "VERIFIED"] },
            },
            select: { id: true },
          }),
          tx.adminGiftPurchase.findFirst({
            where: {
              supplierVatNumber: current.supplierVatNumber,
              invoiceNumber: current.invoiceNumber,
              vatStatus: { in: ["PENDING_REVIEW", "VERIFIED"] },
            },
            select: { id: true },
          }),
        ]);
        if (duplicateGoodsInvoice || duplicateGiftInvoice) {
          throw Object.assign(new Error("This supplier VAT number and invoice reference are already recorded."), {
            statusCode: 409,
            code: "DUPLICATE_PURCHASE_VAT_INVOICE",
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
          const unitCogs = line.grossAmount.minus(line.vatAmount).div(line.quantity);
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
