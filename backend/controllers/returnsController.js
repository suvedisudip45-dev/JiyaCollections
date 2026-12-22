import { prisma } from "../config/db.js";
import { postCustomerReturnAccounting } from "../services/accountingPostingEngine.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { applyCollaborationReturnAdjustments } from "../services/collaborationSalesService.js";
import { requestAccountingActionApproval } from "../services/accountingActionApprovalService.js";
import {
  getSupplierReturnApplicableBills as getSupplierReturnApplicableBillsService,
  getSupplierReturnReconciliation as getSupplierReturnReconciliationService,
} from "../services/supplierReturnCreditApplicationService.js";

// ==========================================
// 1. CUSTOMER RETURNS (RMA & REFUNDS)
// ==========================================
export const createCustomerReturn = async (req, res) => {
  return res.status(409).json({
    success: false,
    code: "RETURN_WORKFLOW_REQUIRED",
    message: "Direct return processing is disabled. Create a return request and complete admin approval, NCM handoff, receipt, and inspection first.",
  });

  try {
    const {
      orderId,
      userId,
      customerName,
      customerPhone,
      items,
      refundMethod = "CASH",
      refundFromAccountId,
      recordAsPayable = false,
      reason,
      inventoryAction = "RESTOCKED", // RESTOCKED, WRITTEN_OFF_DAMAGED
      notes,
    } = req.body;

    if (!customerName || !items || !Array.isArray(items) || items.length === 0) {
      return res.json({ success: false, message: "Customer Name and valid items are required" });
    }

    let totalRefund = 0;
    const processedItems = [];

    for (const item of items) {
      const unitRefund = Number(item.refundAmount || item.unitPrice || 0);
      const qty = Number(item.quantity || 1);
      const lineRefund = unitRefund * qty;
      totalRefund += lineRefund;

      processedItems.push({
        productId: item.productId || item._id || item.id,
        name: item.name || "Returned Item",
        size: item.size || "",
        color: item.color || "",
        quantity: qty,
        unitPrice: Number(item.unitPrice || unitRefund),
        refundAmount: lineRefund,
        condition: item.condition || (inventoryAction === "WRITTEN_OFF_DAMAGED" ? "DAMAGED" : "RESTOCKABLE"),
      });
    }

    // 13% VAT portion embedded in refund
    const vatRefunded = Number((totalRefund - (totalRefund / 1.13)).toFixed(2));

    // Overdraft balance check if refunding immediately from cash account
    if (refundFromAccountId && !recordAsPayable && totalRefund > 0) {
      const refundAccount = await prisma.financialAccount.findUnique({ where: { id: refundFromAccountId } });
      if (!refundAccount) {
        return res.json({ success: false, message: "Selected refund account not found" });
      }
      if (refundAccount.currentBalance < totalRefund) {
        return res.json({
          success: false,
          message: `Insufficient liquid cash in ${refundAccount.accountName} (Balance: Rs ${refundAccount.currentBalance.toLocaleString()}) to pay refund of Rs ${totalRefund.toLocaleString()}. Select 'Record as Payable / Store Credit' to process RMA without immediate cash deduction.`,
        });
      }
    }

    // 1. Create Return Record
    const returnRecord = await prisma.$transaction(async (tx) => {
      const createdReturn = await tx.customerReturn.create({
        data: {
        orderId: orderId || null,
        userId: userId || null,
        customerName: customerName.trim(),
        customerPhone: customerPhone || "",
        items: processedItems,
        totalRefundAmount: totalRefund,
        vatRefunded,
        refundMethod,
        refundStatus: "COMPLETED",
        inventoryAction,
        reason: reason || "Customer Return",
        notes: notes || null,
        },
      });
      await applyCollaborationReturnAdjustments({
        orderId,
        items: processedItems,
        returnedAt: createdReturn.returnDate,
        client: tx,
      });
      return createdReturn;
    });

    // 2. Adjust Inventory based on item condition / action
    for (const item of processedItems) {
      if (item.productId) {
        const product = await prisma.product.findUnique({ where: { id: item.productId } });
        if (product) {
          if (item.condition === "RESTOCKABLE" || inventoryAction === "RESTOCKED") {
            const updatedStock = product.stockQuantity + item.quantity;
            
            let variants = [];
            if (typeof product.variants === "string") {
              try { variants = JSON.parse(product.variants); } catch { variants = []; }
            } else if (Array.isArray(product.variants)) {
              variants = product.variants;
            }

            if (variants.length > 0 && item.size && item.color) {
              variants = variants.map((v) => {
                if (v.size === item.size && v.color === item.color) {
                  return { ...v, quantity: (Number(v.quantity) || 0) + item.quantity };
                }
                return v;
              });
            }

            await prisma.product.update({
              where: { id: product.id },
              data: {
                stockQuantity: updatedStock,
                variants,
              },
            });

            await prisma.stockLog.create({
              data: {
                productId: product.id,
                productName: product.name,
                variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
                previousQty: product.stockQuantity,
                newQty: updatedStock,
                changeQty: item.quantity,
                reason: `Customer Return Restock (RMA #${returnRecord.id.slice(0, 8)})`,
                orderId: orderId || null,
                source: "return",
              },
            });
          } else {
            await prisma.stockLog.create({
              data: {
                productId: product.id,
                productName: product.name,
                variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
                previousQty: product.stockQuantity,
                newQty: product.stockQuantity,
                changeQty: 0,
                reason: `Customer Return Damaged Scrap Loss (RMA #${returnRecord.id.slice(0, 8)})`,
                orderId: orderId || null,
                note: `Written off as unsaleable damage: ${item.quantity} units`,
                source: "damage_scrap",
              },
            });
          }
        }
      }
    }

    // 3. Deduct from Treasury OR Record in Accounts Payable (Liability)
    if (refundFromAccountId && !recordAsPayable && totalRefund > 0) {
      await prisma.$transaction([
        prisma.financialAccount.update({
          where: { id: refundFromAccountId },
          data: { currentBalance: { decrement: totalRefund } },
        }),
        prisma.cashTransaction.create({
          data: {
            amount: totalRefund,
            type: "OUTFLOW",
            fromAccountId: refundFromAccountId,
            category: "REFUND",
            referenceId: returnRecord.id,
            description: `Customer Refund for RMA #${returnRecord.id.slice(0, 8)} (${customerName})`,
          },
        }),
      ]);
    } else if (totalRefund > 0) {
      // Record as Accounts Payable liability
      await prisma.accountPayable.create({
        data: {
          title: `Customer Refund: RMA #${returnRecord.id.slice(0, 8)} (${customerName})`,
          payeeName: customerName.trim(),
          category: "OPERATING_EXPENSE",
          referenceType: "CUSTOMER_REFUND",
          referenceId: returnRecord.id,
          totalAmount: totalRefund,
          paidAmount: 0,
          remainingBalance: totalRefund,
          status: "UNPAID",
          priority: "HIGH",
          notes: `Customer return refund due. Refund Method: ${refundMethod}. Phone: ${customerPhone || "N/A"}`,
        },
      });
    }

    // Post to Double-Entry General Ledger (Sales Returns & Allowances / Output VAT / Cash or AP)
    await postCustomerReturnAccounting(returnRecord, {
      refundFromAccountId,
      recordAsPayable,
    });

    res.json({
      success: true,
      message: refundFromAccountId && !recordAsPayable
        ? "Customer return processed and refund deducted from liquid treasury"
        : "Customer return processed and refund recorded under Accounts Payable (Liability)",
      returnRecord,
    });
  } catch (error) {
    console.error("Create Customer Return Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getCustomerReturns = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const [returns, total] = await prisma.$transaction([
      prisma.customerReturn.findMany({
        orderBy: { returnDate: "desc" },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          distributorCashEvents: {
            where: { eventType: "CUSTOMER_REFUND" },
            orderBy: { occurredAt: "desc" },
            take: 1,
            select: {
              id: true,
              amount: true,
              status: true,
              notes: true,
              paymentMethod: true,
              externalReference: true,
              evidenceUrl: true,
              accountingDocumentId: true,
              journalEntryId: true,
              accountingDocument: { select: { id: true, remainingAmount: true, status: true } },
            },
          },
        },
      }),
      prisma.customerReturn.count(),
    ]);
    res.json(paginatedResponse("returns", returns, pagination, total));
  } catch (error) {
    console.error("Get Customer Returns Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const updateCustomerReturnStatus = async (req, res) => {
  return res.status(409).json({
    success: false,
    code: "RETURN_WORKFLOW_REQUIRED",
    message: "Return status changes must use the reviewed return lifecycle endpoints.",
  });

  try {
    const { id, refundStatus } = req.body;
    const updated = await prisma.customerReturn.update({
      where: { id },
      data: { refundStatus },
    });
    res.json({ success: true, message: "Status updated", returnRecord: updated });
  } catch (error) {
    console.error("Update Customer Return Status Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// 2. SUPPLIER RETURNS (DEBIT NOTES & RECEIVABLES)
// ==========================================
export const createSupplierReturn = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "SUPPLIER_RETURN_CREATE",
      requestKey: req.body.requestKey,
      payload: req.body,
      actor: { accountId: req.auth?.accountId, role: req.auth?.role || "ADMIN" },
      auditContext: {
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
        correlationId: req.id,
      },
    });
    const approvalStatus = result.approvalRequest.status;
    const message = approvalStatus === "PENDING"
      ? result.isReplay
        ? "Supplier return is already awaiting independent Admin approval."
        : "Supplier return submitted for independent Admin approval. Inventory and accounting will not change until approval."
      : approvalStatus === "APPROVED"
        ? "Supplier return approval was already completed and posted."
        : "Supplier return request was previously rejected.";
    res.status(approvalStatus === "PENDING" ? 202 : 200).json({
      success: true,
      code: approvalStatus === "PENDING" ? "ACCOUNTING_ACTION_PENDING" : "ACCOUNTING_ACTION_ALREADY_REVIEWED",
      message,
      approvalRequest: result.approvalRequest,
      isReplay: result.isReplay,
    });
  } catch (error) {
    console.error("Create Supplier Return Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

export const getSupplierReturns = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const [returns, total] = await prisma.$transaction([
      prisma.supplierReturn.findMany({ orderBy: { returnDate: "desc" }, skip: pagination.skip, take: pagination.limit }),
      prisma.supplierReturn.count(),
    ]);
    res.json(paginatedResponse("returns", returns, pagination, total));
  } catch (error) {
    console.error("Get Supplier Returns Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getSupplierReturnInventoryOptions = async (_req, res) => {
  try {
    const balances = await prisma.inventoryBalance.findMany({
      where: {
        quantityOnHand: { gt: 0 },
      },
      select: {
        quantityOnHand: true,
        reservedQuantity: true,
        inventorySku: {
          select: {
            id: true,
            productId: true,
            size: true,
            color: true,
            isActive: true,
            product: { select: { name: true } },
          },
        },
        location: { select: { id: true, name: true, kind: true, isActive: true, inventoryOwner: true } },
      },
    });
    const ledgerManagedProductIds = [...new Set(
      balances.map((balance) => balance.inventorySku.productId),
    )];
    const options = balances
      .filter((balance) =>
        balance.inventorySku.isActive &&
        balance.location.isActive &&
        balance.location.inventoryOwner === "PLATFORM" &&
        ["ADMIN_HUB", "ADMIN_HUB_PENDING_VAT"].includes(balance.location.kind) &&
        balance.quantityOnHand > balance.reservedQuantity
      )
      .map((balance) => ({
        inventorySkuId: balance.inventorySku.id,
        productId: balance.inventorySku.productId,
        productName: balance.inventorySku.product.name,
        size: balance.inventorySku.size,
        color: balance.inventorySku.color,
        sourceLocationId: balance.location.id,
        locationName: balance.location.name,
        locationKind: balance.location.kind,
        availableQuantity: balance.quantityOnHand - balance.reservedQuantity,
      }));
    return res.json({ success: true, ledgerManagedProductIds, options });
  } catch (error) {
    console.error("Get Supplier Return Inventory Options Error:", error);
    return res.status(500).json({
      success: false,
      message: "Supplier return inventory options could not be loaded.",
    });
  }
};

export const getSupplierReturnApplicableBills = async (req, res) => {
  try {
    const result = await getSupplierReturnApplicableBillsService({ supplierReturnId: req.params.id });
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to load bills for this supplier credit.",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

export const applySupplierReturnCredit = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "SUPPLIER_RETURN_CREDIT_APPLICATION",
      requestKey: req.headers["idempotency-key"] || req.body?.idempotencyKey,
      payload: {
        supplierReturnId: req.params.id,
        billDocumentId: req.body?.billDocumentId,
        amount: req.body?.amount,
        reason: req.body?.notes,
      },
      actor: { accountId: req.auth?.accountId || req.auth?.userId, role: req.auth?.role },
      auditContext: {
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
        correlationId: req.id,
      },
    });
    const approvalRequest = result.approvalRequest;
    const isPending = approvalRequest.status === "PENDING";
    const message = isPending
      ? result.isReplay
        ? "Supplier credit application is already awaiting independent Admin approval. No payable balance has changed."
        : "Supplier credit application submitted for independent Admin approval. Payable balances will change only after approval."
      : approvalRequest.status === "APPROVED"
        ? "Supplier credit application was already approved and applied."
        : "Supplier credit application was previously rejected.";
    return res.status(isPending ? 202 : 200).json({
      success: true,
      code: isPending ? "ACCOUNTING_ACTION_PENDING" : "ACCOUNTING_ACTION_ALREADY_REVIEWED",
      message,
      approvalRequest,
      isReplay: result.isReplay,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to apply supplier return credit.",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

export const getSupplierReturnReconciliation = async (_req, res) => {
  try {
    const result = await getSupplierReturnReconciliationService();
    return res.json({ success: true, ...result, readOnly: true });
  } catch (error) {
    console.error("Get Supplier Return Reconciliation Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Unable to reconcile supplier return accounting evidence.",
    });
  }
};
