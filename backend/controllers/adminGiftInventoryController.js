import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "../services/accountingPartyService.js";
import { createAccountingDocument } from "../services/accountingSubledgerService.js";
import { postJournalEntry } from "../services/accountingPostingEngine.js";
import { recordSystemAudit } from "../services/auditService.js";
import { resolveSellerTaxTreatment } from "../services/sellerTaxProfileService.js";
import { hasValidVatSupplierIdentity } from "../services/manufacturerTaxIdentity.js";
import {
  normalizeAdminGiftPurchaseInput,
  validateAdminGiftPurchaseVatApproval,
} from "../services/adminGiftPurchaseService.js";
import { isDuplicateAdminPurchaseInvoice } from "../services/adminPurchaseInvoiceService.js";

const errorResponse = (res, error, action) => {
  console.error(`${action} error:`, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : "The Admin gift inventory operation could not be completed.",
    ...(error.code ? { code: error.code } : {}),
  });
};

const actorContext = (req) => ({
  actorId: req.auth?.accountId || null,
  actorRole: req.auth?.role || "ADMIN",
  portalSource: "ADMIN",
  ipAddress: req.ip || null,
  userAgent: req.headers["user-agent"] || null,
  correlationId: req.correlationId || null,
});

const supplierPartyKey = (name, vatNumber) => crypto
  .createHash("sha256")
  .update(`${String(vatNumber || "").trim()}|${String(name || "").trim().toLowerCase()}`)
  .digest("hex");

const purchaseHash = (purchase) => crypto.createHash("sha256").update(JSON.stringify({
  supplierName: purchase.supplierName,
  supplierVatNumber: purchase.supplierVatNumber,
  invoiceNumber: purchase.invoiceNumber,
  invoiceEvidenceUrl: purchase.invoiceEvidenceUrl,
  purchaseDate: purchase.purchaseDate.toISOString(),
  vatBill: purchase.vatBill,
  vatRate: purchase.vatRate?.toString() || null,
  grossAmount: purchase.grossAmount.toString(),
  landedCostAmount: purchase.landedCostAmount.toString(),
  paidAmount: purchase.paidAmount.toString(),
  paidFromAccountId: purchase.paidFromAccountId,
  lines: [...purchase.lines].map((line) => ({
    giftId: line.giftId,
    quantity: line.quantity,
    grossAmount: line.grossAmount.toString(),
    vatAmount: line.vatAmount.toString(),
    landedCostAmount: line.landedCostAmount.toString(),
    expiryDate: line.expiryDate?.toISOString() || null,
  })).sort((left, right) => left.giftId.localeCompare(right.giftId)),
})).digest("hex");

const purchaseInclude = {
  lines: {
    include: {
      gift: { select: { id: true, name: true, sku: true, priceValue: true } },
    },
  },
  paidFromAccount: { select: { id: true, accountName: true, accountType: true } },
};

const getKathmanduToday = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return new Date(Date.UTC(Number(value.year), Number(value.month) - 1, Number(value.day)));
};

export const listAdminGiftPurchases = async (_req, res) => {
  try {
    const purchases = await prisma.adminGiftPurchase.findMany({
      include: purchaseInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 100,
    });
    const payables = purchases.length
      ? await prisma.accountPayable.findMany({
        where: {
          referenceType: "ADMIN_GIFT_PURCHASE",
          referenceId: { in: purchases.map((purchase) => purchase.id) },
        },
        select: { referenceId: true, paidAmount: true, remainingBalance: true, status: true },
      })
      : [];
    const payableByPurchaseId = new Map(payables.map((payable) => [payable.referenceId, payable]));
    return res.json({
      success: true,
      purchases: purchases.map((purchase) => ({
        ...purchase,
        payable: payableByPurchaseId.get(purchase.id) || null,
      })),
    });
  } catch (error) {
    return errorResponse(res, error, "listAdminGiftPurchases");
  }
};

export const listAdminGiftTreasuryAccounts = async (_req, res) => {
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
    return errorResponse(res, error, "listAdminGiftTreasuryAccounts");
  }
};

export const listAdminGiftInventory = async (_req, res) => {
  try {
    const inventory = await prisma.adminGiftPurchaseLine.findMany({
      include: {
        gift: { select: { id: true, name: true, sku: true, priceValue: true, isActive: true } },
        purchase: {
          select: {
            id: true,
            supplierName: true,
            invoiceNumber: true,
            purchaseDate: true,
            vatBill: true,
            vatStatus: true,
          },
        },
      },
      orderBy: [{ expiryDate: "asc" }, { createdAt: "asc" }],
      take: 500,
    });
    return res.json({ success: true, inventory });
  } catch (error) {
    return errorResponse(res, error, "listAdminGiftInventory");
  }
};

export const createAdminGiftPurchase = async (req, res) => {
  try {
    const idempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!idempotencyKey || idempotencyKey.length > 191) {
      throw Object.assign(new Error("Provide a valid Idempotency-Key for this purchase."), {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }
    const normalized = normalizeAdminGiftPurchaseInput(req.body);
    const requestHash = purchaseHash(normalized);
    const result = await prisma.$transaction(async (tx) => {
      const replay = await tx.adminGiftPurchase.findUnique({ where: { idempotencyKey }, include: purchaseInclude });
      if (replay) {
        if (replay.idempotencyRequestHash !== requestHash) {
          throw Object.assign(new Error("This purchase idempotency key was already used with different details."), {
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
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true },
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

      const gifts = await tx.giftCatalog.findMany({
        where: { id: { in: normalized.lines.map((line) => line.giftId) }, isActive: true },
        select: { id: true },
      });
      if (gifts.length !== normalized.lines.length) {
        throw Object.assign(new Error("Every purchased gift must be active in the gift catalog."), {
          statusCode: 409,
          code: "GIFT_INACTIVE",
        });
      }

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

      const purchase = await tx.adminGiftPurchase.create({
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
          landedCostAmount: normalized.landedCostAmount,
          paidAmount: normalized.paidAmount,
          payableAmount: normalized.payableAmount,
          vatStatus: normalized.vatStatus,
          paidFromAccountId: normalized.paidFromAccountId,
          createdBy: req.auth?.accountId || null,
        },
      });

      for (const line of normalized.lines) {
        const purchaseLine = await tx.adminGiftPurchaseLine.create({
          data: {
            purchaseId: purchase.id,
            giftId: line.giftId,
            quantity: line.quantity,
            quantityAvailable: line.quantity,
            grossAmount: line.grossAmount,
            vatAmount: line.vatAmount,
            landedCostAmount: line.landedCostAmount,
            unitCost: line.unitCost,
            expiryDate: line.expiryDate,
          },
        });
        await tx.adminGiftMovementLog.create({
          data: {
            purchaseLineId: purchaseLine.id,
            giftId: line.giftId,
            movementType: "PURCHASE_RECEIPT",
            quantity: line.quantity,
            referenceId: purchase.id,
            notes: `Received ${line.quantity} gift(s) from ${normalized.supplierName}.`,
            actorId: req.auth?.accountId || null,
          },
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
            idempotencyKey: `ADMIN_GIFT_PURCHASE:${purchase.id}:PAYMENT`,
            amount: normalized.paidAmount,
            type: "OUTFLOW",
            fromAccountId: treasuryAccount.id,
            category: "SUPPLIER_PAYMENT",
            partyName: normalized.supplierName,
            invoiceNumber: normalized.invoiceNumber || "",
            referenceId: purchase.id,
            description: `Gift purchase ${purchase.id} — upfront supplier payment`,
          },
        });
      }

      const supplierParty = await ensureAccountingParty({
        partyType: "VENDOR",
        sourceEntityId: supplierPartyKey(normalized.supplierName, normalized.supplierVatNumber),
        displayName: normalized.supplierName,
        legalName: normalized.supplierName,
      }, { client: tx });
      const journal = await postJournalEntry({
        transactionDate: normalized.purchaseDate,
        sourceType: "ADMIN_GIFT_PURCHASE",
        sourceId: purchase.id,
        idempotencyKey: `ADMIN_GIFT_PURCHASE:${purchase.id}`,
        referenceNumber: normalized.invoiceNumber || purchase.id.slice(-12),
        description: `Gift inventory purchased into Admin Hub from ${normalized.supplierName}`,
        createdBy: req.auth?.accountId || "ADMIN",
        lines: [
          {
            mappingKey: "INVENTORY",
            debit: normalized.totalAmount,
            credit: 0,
            description: `Admin gift inventory purchase ${purchase.id}`,
            accountingPartyId: supplierParty.id,
            supplierName: normalized.supplierName,
          },
          ...(normalized.paidAmount.greaterThan(0) ? [{
            accountId: treasuryAccount.accountingAccountId,
            debit: 0,
            credit: normalized.paidAmount,
            description: `Upfront payment for gift purchase ${purchase.id}`,
            accountingPartyId: supplierParty.id,
            supplierName: normalized.supplierName,
          }] : []),
          ...(normalized.payableAmount.greaterThan(0) ? [{
            accountCode: "2110",
            debit: 0,
            credit: normalized.payableAmount,
            description: `Supplier payable for gift purchase ${purchase.id}`,
            accountingPartyId: supplierParty.id,
            supplierName: normalized.supplierName,
          }] : []),
        ],
        client: tx,
      });

      const bill = await createAccountingDocument({
        documentType: "BILL",
        documentNumber: `AGF-${purchase.id.replace(/-/g, "").slice(0, 24).toUpperCase()}`,
        partyId: supplierParty.id,
        partyTaxIdType: normalized.vatBill ? "VAT" : null,
        partyTaxIdNumber: normalized.supplierVatNumber,
        side: "PAYABLE",
        sourceType: "ADMIN_GIFT_PURCHASE",
        sourceId: purchase.id,
        issueDate: normalized.purchaseDate,
        amount: normalized.totalAmount,
        notes: `Gift supplier bill ${normalized.invoiceNumber || "without invoice reference"}. VAT status: ${normalized.vatStatus}.`,
        idempotencyKey: `ADMIN_GIFT_PURCHASE:${purchase.id}`,
      }, { client: tx });

      if (cashTransaction) {
        await tx.accountingAllocation.create({
          data: {
            documentId: bill.id,
            cashTransactionId: cashTransaction.id,
            journalEntryId: journal.id,
            allocationType: "CASH",
            amount: normalized.paidAmount,
            idempotencyKey: `ADMIN_GIFT_PURCHASE:${purchase.id}:ALLOCATION`,
            notes: "Initial payment recorded with the gift purchase.",
          },
        });
        await tx.accountingDocument.update({
          where: { id: bill.id },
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
            title: `Gift purchase ${normalized.invoiceNumber || purchase.id.slice(-8)}`,
            payeeName: normalized.supplierName,
            category: "SUPPLIER_INVOICE",
            referenceType: "ADMIN_GIFT_PURCHASE",
            referenceId: purchase.id,
            totalAmount: normalized.totalAmount,
            paidAmount: normalized.paidAmount,
            remainingBalance: normalized.payableAmount,
            invoiceNumber: normalized.invoiceNumber || "",
            status: normalized.paidAmount.isPositive() ? "PARTIALLY_PAID" : "UNPAID",
            priority: "MEDIUM",
            notes: `Gift inventory purchase; bill ${bill.documentNumber}.`,
          },
        });
      }
      const updatedPurchase = await tx.adminGiftPurchase.update({
        where: { id: purchase.id },
        data: { journalEntryId: journal.id, payableId: payable?.id || null },
        include: purchaseInclude,
      });
      await recordSystemAudit(actorContext(req), {
        action: "ADMIN_GIFT_PURCHASE_RECORDED",
        entityType: "AdminGiftPurchase",
        entityId: purchase.id,
        beforeState: {},
        afterState: {
          supplierName: normalized.supplierName,
          grossAmount: normalized.grossAmount.toFixed(2),
          landedCostAmount: normalized.landedCostAmount.toFixed(2),
          paidAmount: normalized.paidAmount.toFixed(2),
          payableAmount: normalized.payableAmount.toFixed(2),
          lineCount: normalized.lines.length,
        },
      }, { client: tx });
      return { purchase: updatedPurchase, replayed: false };
    }, { isolationLevel: "Serializable" });

    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      message: result.replayed ? "Gift purchase already recorded." : "Gift purchase, inventory, and accounting recorded.",
      ...result,
    });
  } catch (error) {
    return errorResponse(res, error, "createAdminGiftPurchase");
  }
};

export const reviewAdminGiftPurchaseVat = async (req, res) => {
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
      const current = await tx.adminGiftPurchase.findUnique({
        where: { id },
        include: { lines: { include: { gift: true } } },
      });
      if (!current) throw Object.assign(new Error("Admin gift purchase was not found."), { statusCode: 404, code: "ADMIN_GIFT_PURCHASE_NOT_FOUND" });
      if (!current.vatBill || current.vatStatus !== "PENDING_REVIEW") {
        throw Object.assign(new Error("Only purchases with a VAT bill pending review can be approved or rejected."), { statusCode: 409, code: "PURCHASE_VAT_NOT_PENDING" });
      }

      let vatJournalEntryId = null;
      if (decision === "APPROVE") {
        validateAdminGiftPurchaseVatApproval(current);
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
            where: { invoiceNumber: current.invoiceNumber },
            select: { id: true, invoiceNumber: true, supplierName: true, supplierVatNumber: true },
          }),
          tx.adminGiftPurchase.findMany({
            where: { invoiceNumber: current.invoiceNumber, id: { not: current.id } },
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
          sourceType: "ADMIN_GIFT_PURCHASE_INPUT_VAT",
          sourceId: current.id,
          idempotencyKey: `ADMIN_GIFT_PURCHASE_INPUT_VAT:${current.id}`,
          referenceNumber: current.invoiceNumber,
          description: `Recognize verified supplier input VAT for ${current.supplierName}. ${reason}`,
          createdBy: req.auth?.accountId || "ADMIN",
          lines: [
            {
              accountCode: "1150",
              debit: current.vatAmount,
              credit: 0,
              description: `Verified input VAT on gift supplier invoice ${current.invoiceNumber}`,
              supplierName: current.supplierName,
            },
            {
              mappingKey: "INVENTORY",
              debit: 0,
              credit: current.vatAmount,
              description: "Remove verified input VAT from Admin gift inventory cost",
              supplierName: current.supplierName,
            },
          ],
          client: tx,
        });
        vatJournalEntryId = journal.id;
        for (const line of current.lines) {
          const unitCost = line.grossAmount.minus(line.vatAmount).plus(line.landedCostAmount)
            .div(line.quantity)
            .toDecimalPlaces(8, Prisma.Decimal.ROUND_HALF_UP);
          await tx.adminGiftPurchaseLine.update({ where: { id: line.id }, data: { unitCost } });
        }
      }

      const updated = await tx.adminGiftPurchase.update({
        where: { id },
        data: {
          vatStatus: decision === "APPROVE" ? "VERIFIED" : "REJECTED",
          vatReviewedAt: new Date(),
          vatReviewedBy: req.auth?.accountId || null,
          vatReviewReason: reason,
          vatJournalEntryId,
        },
        include: purchaseInclude,
      });
      await recordSystemAudit(actorContext(req), {
        action: `ADMIN_GIFT_PURCHASE_VAT_${decision}D`,
        entityType: "AdminGiftPurchase",
        entityId: id,
        beforeState: { vatStatus: current.vatStatus },
        afterState: { vatStatus: updated.vatStatus, reason, vatJournalEntryId },
      }, { client: tx });
      return updated;
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, message: `Gift purchase VAT evidence ${decision.toLowerCase()}d.`, purchase });
  } catch (error) {
    return errorResponse(res, error, "reviewAdminGiftPurchaseVat");
  }
};

export const writeOffAdminGiftInventory = async (req, res) => {
  try {
    const purchaseLineId = String(req.body?.adminGiftPurchaseLineId || "").trim();
    const distributorInventoryId = String(req.body?.distributorGiftInventoryId || "").trim();
    const writeOffType = String(req.body?.writeOffType || "").trim().toUpperCase();
    const sourceBucket = String(req.body?.sourceBucket || "AVAILABLE").trim().toUpperCase();
    const quantity = Number(req.body?.quantity);
    const evidenceReference = String(req.body?.evidenceReference || "").trim();
    const reason = String(req.body?.reason || "").trim();
    if (Boolean(purchaseLineId) === Boolean(distributorInventoryId)) {
      throw Object.assign(new Error("Select exactly one Admin or distributor gift stock lot."), { statusCode: 400, code: "INVALID_GIFT_WRITEOFF_TARGET" });
    }
    if (!["EXPIRY", "DAMAGE", "LOSS"].includes(writeOffType)) {
      throw Object.assign(new Error("Write-off type must be EXPIRY, DAMAGE, or LOSS."), { statusCode: 400, code: "INVALID_GIFT_WRITEOFF_TYPE" });
    }
    if (!["AVAILABLE", "EXPIRED", "DAMAGED", "MISSING"].includes(sourceBucket)) {
      throw Object.assign(new Error("Stock bucket must be AVAILABLE, EXPIRED, DAMAGED, or MISSING."), { statusCode: 400, code: "INVALID_GIFT_STOCK_BUCKET" });
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw Object.assign(new Error("Write-off quantity must be a positive whole number."), { statusCode: 400, code: "INVALID_GIFT_WRITEOFF_QUANTITY" });
    }
    if (!evidenceReference || evidenceReference.length > 500 || reason.length < 3 || reason.length > 2000) {
      throw Object.assign(new Error("An evidence reference and a reason of 3 to 2,000 characters are required."), { statusCode: 400, code: "GIFT_WRITEOFF_EVIDENCE_REQUIRED" });
    }

    const result = await prisma.$transaction(async (tx) => {
      let giftId;
      let unitCost;
      let expiryDate = null;
      let updatedStock;
      if (purchaseLineId) {
        if (sourceBucket !== "AVAILABLE") {
          throw Object.assign(new Error("Admin gift write-offs must use the available stock bucket."), { statusCode: 400, code: "INVALID_GIFT_STOCK_BUCKET" });
        }
        const line = await tx.adminGiftPurchaseLine.findUnique({ where: { id: purchaseLineId }, include: { purchase: true } });
        if (!line) throw Object.assign(new Error("Admin gift stock lot was not found."), { statusCode: 404, code: "GIFT_STOCK_NOT_FOUND" });
        if (line.purchase.vatStatus === "PENDING_REVIEW") {
          throw Object.assign(new Error("Resolve the supplier VAT evidence before writing off this held gift lot."), {
            statusCode: 409,
            code: "GIFT_VAT_REVIEW_PENDING",
          });
        }
        giftId = line.giftId;
        unitCost = new Prisma.Decimal(String(line.unitCost));
        expiryDate = line.expiryDate;
        if (writeOffType === "EXPIRY" && (!expiryDate || expiryDate >= getKathmanduToday())) {
          throw Object.assign(new Error("Expiry write-off requires a lot whose expiry date has passed."), { statusCode: 409, code: "GIFT_LOT_NOT_EXPIRED" });
        }
        const changed = await tx.adminGiftPurchaseLine.updateMany({
          where: { id: line.id, quantityAvailable: { gte: quantity } },
          data: { quantityAvailable: { decrement: quantity } },
        });
        if (changed.count !== 1) throw Object.assign(new Error("Admin gift stock changed or is insufficient."), { statusCode: 409, code: "GIFT_STOCK_CHANGED" });
        updatedStock = await tx.adminGiftPurchaseLine.findUnique({ where: { id: line.id } });
      } else {
        const inventory = await tx.distributorGiftInventory.findUnique({
          where: { id: distributorInventoryId },
          include: { adminGiftPurchaseLine: true },
        });
        if (!inventory || inventory.status !== "ACCEPTED" || !inventory.adminGiftPurchaseLine) {
          throw Object.assign(new Error("Only costed Admin-origin gift stock can be written off."), { statusCode: 409, code: "GIFT_STOCK_NOT_WRITEOFF_ELIGIBLE" });
        }
        if ((sourceBucket === "EXPIRED" && writeOffType !== "EXPIRY")
          || (sourceBucket === "DAMAGED" && writeOffType !== "DAMAGE")
          || (sourceBucket === "MISSING" && writeOffType !== "LOSS")
          || (sourceBucket === "AVAILABLE" && writeOffType === "EXPIRY")) {
          throw Object.assign(new Error("Write-off type must match the selected distributor stock bucket."), { statusCode: 400, code: "GIFT_WRITEOFF_BUCKET_MISMATCH" });
        }
        giftId = inventory.giftId;
        unitCost = new Prisma.Decimal(String(inventory.adminGiftPurchaseLine.unitCost));
        expiryDate = inventory.adminGiftPurchaseLine.expiryDate;
        if (writeOffType === "EXPIRY" && (!expiryDate || expiryDate >= getKathmanduToday())) {
          throw Object.assign(new Error("Expiry write-off requires a lot whose expiry date has passed."), { statusCode: 409, code: "GIFT_LOT_NOT_EXPIRED" });
        }
        const quantityField = {
          AVAILABLE: "quantityAvailable",
          EXPIRED: "quantityExpired",
          DAMAGED: "quantityDamaged",
          MISSING: "quantityMissing",
        }[sourceBucket];
        const changed = await tx.distributorGiftInventory.updateMany({
          where: {
            id: inventory.id,
            distributorId: inventory.distributorId,
            status: "ACCEPTED",
            [quantityField]: { gte: quantity },
          },
          data: { [quantityField]: { decrement: quantity } },
        });
        if (changed.count !== 1) throw Object.assign(new Error("Distributor gift stock changed or is insufficient."), { statusCode: 409, code: "GIFT_STOCK_CHANGED" });
        updatedStock = await tx.distributorGiftInventory.findUnique({ where: { id: inventory.id } });
      }

      const amount = unitCost.mul(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (!amount.greaterThan(0)) throw new Error("Gift write-off has no positive inventory cost to recognize.");
      const writeOff = await tx.giftInventoryWriteOff.create({
        data: {
          giftId,
          adminGiftPurchaseLineId: purchaseLineId || null,
          distributorGiftInventoryId: distributorInventoryId || null,
          writeOffType,
          quantity,
          unitCost,
          amount,
          evidenceReference,
          reason,
          approvedBy: req.auth?.accountId || null,
        },
      });
      const journal = await postJournalEntry({
        transactionDate: new Date(),
        sourceType: "GIFT_INVENTORY_WRITEOFF",
        sourceId: writeOff.id,
        idempotencyKey: `GIFT_INVENTORY_WRITEOFF:${writeOff.id}`,
        referenceNumber: writeOff.id.slice(-12),
        description: `${writeOffType} write-off of ${quantity} gift(s): ${reason}`,
        createdBy: req.auth?.accountId || "ADMIN",
        lines: [
          { accountCode: "5500", debit: amount, credit: 0, description: `Gift inventory ${writeOffType.toLowerCase()} loss` },
          { mappingKey: "INVENTORY", debit: 0, credit: amount, description: "Remove written-off gifts from inventory" },
        ],
        client: tx,
      });
      await tx.giftInventoryWriteOff.update({ where: { id: writeOff.id }, data: { journalEntryId: journal.id } });
      if (purchaseLineId) {
        await tx.adminGiftMovementLog.create({
          data: { purchaseLineId, giftId, movementType: "WRITTEN_OFF", quantity, referenceId: writeOff.id, notes: `${writeOffType}: ${reason}`, actorId: req.auth?.accountId || null },
        });
      } else {
        await tx.distributorGiftMovementLog.create({
          data: { distributorId: updatedStock.distributorId, giftId, movementType: "WRITTEN_OFF", quantity, notes: `${writeOffType}: ${reason} [${evidenceReference}]` },
        });
      }
      await recordSystemAudit(actorContext(req), {
        action: "GIFT_INVENTORY_WRITTEN_OFF",
        entityType: "GiftInventoryWriteOff",
        entityId: writeOff.id,
        beforeState: {},
        afterState: { giftId, quantity, amount: amount.toFixed(2), writeOffType, evidenceReference, reason, journalEntryId: journal.id },
      }, { client: tx });
      return { writeOff: { ...writeOff, journalEntryId: journal.id }, stock: updatedStock };
    }, { isolationLevel: "Serializable" });
    return res.json({ success: true, message: "Gift inventory write-off and GL posting recorded.", ...result });
  } catch (error) {
    return errorResponse(res, error, "writeOffAdminGiftInventory");
  }
};
