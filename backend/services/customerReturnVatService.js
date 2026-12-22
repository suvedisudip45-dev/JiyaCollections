import { Prisma } from "@prisma/client";

const ISSUED_PAPER_STATUSES = new Set(["PAPER_ISSUED", "PAPER_BILL_TYPE_MISMATCH"]);

export const findIssuedVatInvoiceForCustomerReturn = async (client, orderId) => {
  if (!orderId || !client?.salesInvoice?.findFirst) return null;
  const invoice = await client.salesInvoice.findFirst({
    where: {
      orderId,
      documentType: "VAT_TAX_INVOICE",
      billMedium: { in: ["PHYSICAL", "ELECTRONIC"] },
      status: { in: ["PAPER_ISSUED", "PAPER_BILL_TYPE_MISMATCH", "ELECTRONIC_ISSUED"] },
    },
    orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      documentType: true,
      status: true,
      billMedium: true,
      invoiceNumber: true,
      issueDate: true,
      providerStatus: true,
      vatAmount: true,
      totalAmount: true,
    },
  });
  if (!invoice) return null;
  if (invoice.documentType !== "VAT_TAX_INVOICE") return null;

  const paperBillIssued = invoice.billMedium === "PHYSICAL" &&
    ISSUED_PAPER_STATUSES.has(invoice.status) &&
    Boolean(invoice.invoiceNumber && invoice.issueDate);
  const electronicBillIssued = invoice.billMedium === "ELECTRONIC" &&
    invoice.status === "ELECTRONIC_ISSUED" &&
    invoice.providerStatus === "SUCCEEDED";
  if (!paperBillIssued && !electronicBillIssued) return null;

  const grossAmount = new Prisma.Decimal(String(invoice.totalAmount ?? "0"));
  const vatAmount = new Prisma.Decimal(String(invoice.vatAmount ?? "0"));
  const taxableAmount = grossAmount.minus(vatAmount);
  if (
    !grossAmount.isFinite() || !grossAmount.isPositive() ||
    !vatAmount.isFinite() || !vatAmount.isPositive() ||
    !taxableAmount.isFinite() || !taxableAmount.isPositive()
  ) {
    throw new Error("The issued VAT invoice has invalid taxable or VAT amounts.");
  }
  return {
    ...invoice,
    effectiveVatRatePercent: vatAmount
      .mul(100)
      .div(taxableAmount)
      .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)
      .toFixed(4),
  };
};

export const resolveCustomerReturnVatRatePercent = async (client, orderId) => {
  const invoice = await findIssuedVatInvoiceForCustomerReturn(client, orderId);
  return invoice?.effectiveVatRatePercent || "0";
};
