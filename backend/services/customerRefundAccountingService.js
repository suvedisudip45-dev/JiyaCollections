import { Prisma } from "@prisma/client";
import { postCustomerReturnAccounting } from "./accountingPostingEngine.js";

const fail = (message, code) => Object.assign(new Error(message), { code, statusCode: 409 });

export const postAdminCustomerRefundAccounting = async ({
  client,
  returnRecord,
  restockedInventoryCost = 0,
  damagedInventoryCost = 0,
  postAccounting = postCustomerReturnAccounting,
}) => {
  if (!client || !returnRecord?.id) {
    throw fail("A transaction and saved customer return are required to post its refund.", "RETURN_REFUND_CONTEXT_REQUIRED");
  }
  if (returnRecord.refundPayer === "DISTRIBUTOR") {
    throw fail("A distributor-funded return must not create a customer refund payable; verify the distributor payment first.", "DISTRIBUTOR_REFUND_ACCOUNTING_REQUIRED");
  }
  const ncmFunded = returnRecord.refundPayer === "NCM";
  const refundAmount = new Prisma.Decimal(String(
    returnRecord.approvedRefundAmount ?? returnRecord.totalRefundAmount ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!refundAmount.isFinite() || refundAmount.isNegative()) {
    throw fail("Approved customer refund must be a non-negative amount.", "RETURN_REFUND_AMOUNT_INVALID");
  }
  const exchangeSettlement = returnRecord.refundPolicySnapshot?.exchangeSettlement || null;
  const customerPayableAmount = new Prisma.Decimal(String(
    exchangeSettlement?.customerPayableAmount ?? refundAmount,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!customerPayableAmount.isFinite() || customerPayableAmount.isNegative()) {
    throw fail("Customer refund payable must be a non-negative amount.", "RETURN_REFUND_AMOUNT_INVALID");
  }

  let payable = null;
  const customerName = returnRecord.customerName || "Customer";
  if (customerPayableAmount.greaterThan(0) && !ncmFunded) {
    payable = await client.accountPayable.findFirst({
      where: { referenceType: "CUSTOMER_REFUND", referenceId: returnRecord.id },
    });
    if (payable) {
      if (!new Prisma.Decimal(String(payable.totalAmount)).equals(customerPayableAmount)) {
        throw fail("The existing customer refund payable does not match the approved refund amount.", "RETURN_REFUND_PAYABLE_MISMATCH");
      }
    } else {
      payable = await client.accountPayable.create({
        data: {
          title: `Customer Refund: RMA #${returnRecord.id.slice(0, 8)} (${customerName})`,
          payeeName: customerName,
          category: "OPERATING_EXPENSE",
          referenceType: "CUSTOMER_REFUND",
          referenceId: returnRecord.id,
          totalAmount: customerPayableAmount,
          paidAmount: 0,
          remainingBalance: customerPayableAmount,
          status: "UNPAID",
          priority: "HIGH",
          notes: exchangeSettlement
            ? "Admin-approved exchange-to-return refund, net of verified exchange settlement. Settle this payable to pay the customer."
            : "Admin-approved customer refund. Settle this payable to pay the customer.",
        },
      });
    }
  }

  const journalEntry = await postAccounting({
    ...returnRecord,
    totalRefundAmount: refundAmount,
    refundMethod: ncmFunded ? "NCM" : returnRecord.refundMethod,
    restockedInventoryCost,
    damagedInventoryCost,
    exchangeSettlement,
  }, { recordAsPayable: !ncmFunded, client, exchangeSettlement });

  return { payable, journalEntry };
};
