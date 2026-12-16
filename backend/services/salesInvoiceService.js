import { prisma } from "../config/db.js";
import { resolveSellerTaxTreatment } from "./sellerTaxProfileService.js";
import { ensureTaxDocumentOperation } from "./taxDocumentOperationService.js";

const fail = (message, statusCode = 400, code = "SALES_INVOICE_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

export const listSalesInvoices = async ({ client = prisma } = {}) => {
  const invoices = await client.salesInvoice.findMany({
    include: {
      order: {
        select: {
          orderReference: true,
          orderType: true,
          directOrderType: true,
          distributorId: true,
          distributor: { select: { id: true, name: true } },
        },
      },
      adjustments: {
        orderBy: { occurredAt: "desc" },
        include: {
          taxDocumentOperations: {
            orderBy: { createdAt: "desc" },
          },
        },
      },
    },
    orderBy: { taxPoint: "desc" },
    take: 100,
  });
  const orderIds = [...new Set(invoices.map((invoice) => invoice.orderId).filter(Boolean))];
  const assignments = orderIds.length && client.orderAssignment?.findMany
    ? await client.orderAssignment.findMany({
      where: { orderId: { in: orderIds } },
      select: {
        orderId: true,
        distributor: { select: { id: true, name: true } },
      },
    })
    : [];
  const assignmentsByOrder = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));

  return invoices.map((invoice) => invoice.order
    ? {
      ...invoice,
      order: {
        ...invoice.order,
        assignedDistributor: assignmentsByOrder.get(invoice.orderId)?.distributor || null,
      },
    }
    : invoice);
};

export const recordPaperSalesInvoice = async ({
  id,
  invoiceNumber,
  issueDate,
  evidenceUrl,
  issuedBy = null,
  client = prisma,
  afterIssue = null,
} = {}) => {
  const recordId = String(id ?? "").trim();
  const externalNumber = String(invoiceNumber ?? "").trim();
  const issuedAt = new Date(issueDate);
  const evidence = String(evidenceUrl ?? "").trim();
  if (!recordId || !externalNumber || externalNumber.length > 191) {
    throw fail("A valid internal invoice and the paper bill number are required.", 400, "PAPER_INVOICE_NUMBER_REQUIRED");
  }
  if (!issueDate || Number.isNaN(issuedAt.getTime())) {
    throw fail("Enter the date shown on the paper bill.", 400, "INVALID_PAPER_INVOICE_DATE");
  }
  if (evidence.length > 5000) throw fail("Paper bill evidence URL is too long.", 400, "INVALID_INVOICE_EVIDENCE");

  try {
    return await client.$transaction(async (tx) => {
      const current = await tx.salesInvoice.findUnique({ where: { id: recordId } });
      if (!current) throw fail("Sales invoice record not found.", 404, "SALES_INVOICE_NOT_FOUND");
      if (current.issueChannel !== "PAPER") throw fail("This invoice is not configured for paper issuance.", 409, "INVOICE_CHANNEL_MISMATCH");
      if (current.status === "PAPER_ISSUED") {
        if (current.invoiceNumber === externalNumber && current.issueDate?.getTime() === issuedAt.getTime()) return current;
        throw fail("An issued paper bill is immutable. Record a correction using the approved credit/debit-note process.", 409, "SALES_INVOICE_IMMUTABLE");
      }
      if (current.status !== "PENDING_PAPER_DETAILS") {
        throw fail("Only a pending paper bill can be recorded as issued.", 409, "SALES_INVOICE_NOT_PENDING");
      }
      const sellerTaxTreatment = await resolveSellerTaxTreatment(current.taxPoint, { client: tx });
      if (sellerTaxTreatment.taxStatus === "UNREGISTERED") {
        throw fail("A statutory paper bill cannot be recorded while the business is unregistered.", 409, "STATUTORY_BILLING_UNAVAILABLE");
      }
      const expectedDocumentType = sellerTaxTreatment.taxStatus === "VAT_REGISTERED"
        ? "VAT_TAX_INVOICE"
        : "PAN_BILL";
      if (current.documentType !== expectedDocumentType) {
        throw fail("The paper bill type does not match the tax registration effective on the transaction date.", 409, "PAPER_BILL_TAX_STATUS_MISMATCH");
      }
      const updated = await tx.salesInvoice.update({
        where: { id: current.id },
        data: {
          invoiceNumber: externalNumber,
          issueDate: issuedAt,
          evidenceUrl: evidence || null,
          status: "PAPER_ISSUED",
          billMedium: "PHYSICAL",
          providerStatus: "NOT_CONFIGURED",
          issuedBy: issuedBy ? String(issuedBy).slice(0, 191) : null,
        },
        include: {
          order: { select: { orderReference: true, orderType: true, distributorId: true } },
        },
      });
      if (["VAT_TAX_INVOICE", "PAN_BILL"].includes(updated.documentType)) {
        await ensureTaxDocumentOperation({
          client: tx,
          salesInvoiceId: updated.id,
          operationType: "ISSUE",
          billMedium: "PHYSICAL",
          createdBy: issuedBy,
        });
      }
      if (afterIssue) await afterIssue(current, updated, tx);
      return updated;
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2002") {
      throw fail("That paper invoice number is already recorded.", 409, "PAPER_INVOICE_NUMBER_CONFLICT");
    }
    throw error;
  }
};
