import { accountingDecimal, serializeAccountingDecimal } from "./accountingDecimal.js";

const CONTROL_ACCOUNT_COVERAGE = [
  { accountCode: "1110", label: "Cash on Hand", source: "Mapped Treasury account balances and recorded physical cash-count snapshots", status: "TREASURY_REGISTER_ONLY", gap: "Cash-count snapshots are not automatically tested for coverage or currentness; full cash-control reconciliation remains incomplete." },
  { accountCode: "1120", label: "Bank Accounts", source: "Mapped Treasury account balances and imported bank statement snapshots", status: "TREASURY_REGISTER_ONLY", gap: "Statement snapshots are not automatically tested for coverage or currentness; historical bank-control completeness remains unresolved." },
  { accountCode: "1130", label: "Accounts Receivable", source: "Legacy AccountReceivable records, source-scoped collaboration fee invoices, and AccountingDocument integrity checks", status: "LEGACY_PARTIAL", gap: "Document arithmetic and allocation links are checked separately, but do not establish source completeness or control mapping; COD, gateway, legacy, and other customer receivables are not fully reconciled." },
  { accountCode: "1140", label: "Merchandise Inventory", source: "Current platform-owned balance and production cost-layer records", status: "SOURCE_SCOPED", gap: "The owner selected platform ownership at accepted production; signed-term/accountant confirmation, uncosted/legacy stock, source completeness, physical existence, damaged/in-transit/return treatment, and approved valuation remain unresolved." },
  { accountCode: "1150", label: "Input VAT Receivable", source: "No complete reconciliation source", status: "NOT_RECONCILED", gap: "Tax-credit evidence is not reconciled to the full input VAT GL balance." },
  { accountCode: "1160", label: "Supplier Advances and Prepaids", source: "No complete reconciliation source", status: "NOT_RECONCILED", gap: "Advance and prepaid balances lack a complete account-level reconciliation." },
  { accountCode: "1170", label: "NCM COD Receivable", source: "NCM_COD_SALE accounting documents", status: "SOURCE_SCOPED", gap: "Historical NCM COD and other carrier receivables require migration and reconciliation." },
  { accountCode: "1180", label: "Payment Gateway Clearing", source: "Mapped Treasury balances and optional bank/wallet statement snapshots", status: "TREASURY_REGISTER_ONLY", gap: "Gateway provider settlement reports and complete clearing activity are not reconciled." },
  { accountCode: "1190", label: "Distributor Receivable", source: "DISTRIBUTOR_COD_SALE and DISTRIBUTOR_HUB_SALE invoices and return credit notes", status: "SOURCE_SCOPED", gap: "Legacy distributor receivables outside these sources remain unreconciled." },
  { accountCode: "1195", label: "Distributor Damage & Loss Receivable", source: "DISTRIBUTOR_DAMAGE_LOSS_CLAIM accounting documents", status: "SOURCE_SCOPED", gap: "Only Admin-adjudicated distributor damage/loss cases are covered; other distributor receivable sources remain outside this check." },
  { accountCode: "1510", label: "Computers and IT Equipment", source: "Active FixedAsset register current-cost tie-out", status: "SOURCE_SCOPED", gap: "Machinery and leasehold categories currently map here; physical existence, opening balances, and tax basis remain unverified." },
  { accountCode: "1520", label: "Furniture and Store Fixtures", source: "Active FixedAsset register current-cost tie-out", status: "SOURCE_SCOPED", gap: "Physical existence, historical opening balances, and tax basis remain unverified." },
  { accountCode: "1530", label: "Vehicles and Delivery Fleet", source: "Active FixedAsset register current-cost tie-out", status: "SOURCE_SCOPED", gap: "Physical existence, historical opening balances, and tax basis remain unverified." },
  { accountCode: "1590", label: "Accumulated Depreciation", source: "Active FixedAsset register current-depreciation tie-out", status: "SOURCE_SCOPED", gap: "Historical opening balances and depreciation policy/period approval remain unverified." },
  { accountCode: "2110", label: "Accounts Payable", source: "Legacy AccountPayable records, source-scoped refund AP, and AccountingDocument integrity checks", status: "LEGACY_PARTIAL", gap: "Document arithmetic and allocation links are checked separately, but do not establish source completeness or control mapping; AP settlement clearing, legacy balances, and other manufacturer, carrier, distributor, and partner documents remain incomplete." },
  { accountCode: "2120", label: "Output VAT Payable", source: "Posted sales and return journals", status: "NOT_RECONCILED", gap: "VAT return and payment filings are not reconciled to the full output VAT balance." },
  { accountCode: "2130", label: "Corporate Income Tax and TDS Payable", source: "No complete tax reconciliation source", status: "NOT_RECONCILED", gap: "Tax filings, withholding obligations, and payments lack a full account reconciliation." },
  { accountCode: "2140", label: "Customer Refunds and Advances Payable", source: "Source-linked customer return and exchange downgrade refund payables", status: "SOURCE_SCOPED", gap: "Platform-funded return/exchange refund originals are reconciled exactly; distributor-funded refunds, legacy customer advances, and other customer obligations remain outside this source check." },
  { accountCode: "2150", label: "Partner Profit Distributions Payable", source: "No complete reconciliation source", status: "NOT_RECONCILED", gap: "Open distributions and payment records are not fully reconciled to this control." },
  { accountCode: "2160", label: "Manufacturer Payable", source: "Accepted production bills, delivery-recognized legacy costs, and dispatched local-freight bills", status: "NOT_RECONCILED", gap: "Accepted-production and local-freight sources are checked separately; legacy delivery accruals, other payable sources, and historical balances remain unresolved." },
  { accountCode: "2170", label: "Marketing Partner Payable", source: "Source-scoped Marketing CPA redemption events, journal-to-bill matching, and cash payout allocations", status: "NOT_RECONCILED", gap: "Historical redemption rates, legacy settlements, withholding treatment, and the full control balance remain unreconciled." },
  { accountCode: "2180", label: "NCM Carrier Payable", source: "NCM carrier-fee accruals, bills, allocations, and remittance journals", status: "SOURCE_SCOPED", gap: "The NCM fee settlement path is checked separately; historical fees and other carrier obligations remain outside this check." },
  { accountCode: "2185", label: "NCM Remittance Variance Suspense", source: "NCM overpayment/shortfall settlement journals and variance resolutions", status: "SOURCE_SCOPED", gap: "NCM statements, external ticket evidence, and complete historical variance populations are not established." },
  { accountCode: "2186", label: "NCM Exchange COD Clearing", source: "NCM exchange replacement-delivery COD journals and exchange completion reversals", status: "SOURCE_SCOPED", gap: "Exchange source documents and complete replacement COD/settlement populations require separate reconciliation." },
  { accountCode: "2190", label: "Distributor Payable", source: "DISTRIBUTOR_DELIVERY_EARNING accounting documents", status: "SOURCE_SCOPED", gap: "Refund, bonus, legacy settlement, and other distributor payables are outside this source check." },
  { accountCode: "2191", label: "Distributor Security Deposits", source: "DISTRIBUTOR_DEPOSIT and DISTRIBUTOR_DEPOSIT_REFUND journals", status: "SOURCE_SCOPED", gap: "Deposits are reconciled only for holdings and refunds created through this deposit lifecycle." },
  { accountCode: "2510", label: "Bank Term Loans and Credit Facilities", source: "No loan reconciliation source connected", status: "NOT_RECONCILED", gap: "Lender statements, principal schedules, and interest accruals are not reconciled to this control." },
];

export const buildAccountingControlCoverage = ({ accounts = [] } = {}) => {
  const accountsByCode = new Map(accounts.map((account) => [String(account.accountCode), account]));
  const rows = CONTROL_ACCOUNT_COVERAGE.map((control) => {
    const account = accountsByCode.get(control.accountCode);
    return {
      ...control,
      label: account?.accountName || control.label,
      accountId: account?.id || null,
      accountExists: Boolean(account),
      glBalance: serializeAccountingDecimal(accountingDecimal(account?.currentBalance ?? "0", "GL account balance")),
      status: account ? control.status : "ACCOUNT_MISSING",
      gap: account ? control.gap : "The expected control account is missing from the chart of accounts.",
    };
  });
  const unreconciledCount = rows.filter((row) => row.status !== "COMPLETE").length;

  return {
    coverageStatus: unreconciledCount === 0 ? "COMPLETE" : "PARTIAL",
    controlAccountCount: rows.length,
    unreconciledCount,
    controls: rows,
  };
};
