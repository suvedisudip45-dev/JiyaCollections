# Accounting Design 04: Target Domain Model And Posting Rules

**Status:** Provisional technical design; the commission policy was superseded by the 2026-10-28 removal decision.  
**Policy decisions:** Original decisions confirmed 2026-09-28; manufacturer commission policy superseded 2026-10-28; accepted-production inventory ownership selected 2026-12-19, pending signed-term/accountant verification.
**Review gate:** Tax account classifications, fiscal-calendar conversion and final statutory reporting require qualified accountant review.

## Design Principles

1. The General Ledger is the authoritative posted financial record; commerce, delivery and treasury state are source evidence, not alternate P&Ls.
2. One posted journal represents one accounting event. Manufacturer payable and manufacturer receivable are opposite views of one party-document balance, not separately posted balances.
3. Events have stable source keys and are safe to retry. No controller fire-and-forget GL calls.
4. Snapshots capture approved commercial terms before posting. Later product, inventory, commission, tax-rate or party-name changes do not rewrite history.
5. Amount calculations use exact decimal arithmetic and a documented NPR rounding rule; JavaScript floating-point math is not the posting authority.
6. Posted entries are immutable. Corrections use linked reversal/adjustment events.
7. Customer returns and supplier/manufacturer returns are distinct events. A customer return requires source-linked sales/VAT and inventory/COGS treatment based on physical receipt and saleability; a manufacturer payable changes only through an evidenced supplier credit or other contract-supported event.

## Owner-Approved Business Rules

| Rule | Approved behavior |
| --- | --- |
| Inventory ownership | User-selected 2026-12-19 working policy: accepted good production units become Aama Clothings inventory and the production payable is recognized at Admin acceptance; at distributor locations Aama remains owner and distributors are custodians. Verify manufacturer title/risk terms and accounting treatment with signed agreements and a Nepal-qualified accountant; the selection is not independent evidence. |
| Sale recognition | Company is seller and collector, including manufacturer-originated orders; revenue and VAT recognized at delivery |
| Customer prices | Product and delivery prices are VAT-inclusive |
| Manufacturer cost recognition | Accepted good units create inventory and the manufacturer bill/payable at Admin acceptance; delivery recognizes COGS and relieves that inventory layer. Never accrue the same production payable again at delivery. |
| Cost snapshot | Lock the agreed unit cost at manufacturer acceptance; no retroactive edits |
| Returns | A confirmed customer return adjusts the sale and COGS/inventory according to physical receipt and saleability. A supplier/manufacturer credit adjusts the production bill/payable only when supported by a supplier credit note or contract evidence; do not infer one from a customer return. |
| Input VAT | Recover only when a verified supplier invoice exists and the business is VAT-registered at acquisition; otherwise capitalize the VAT into inventory/COGS |
| Direct manufacturer sale margin | Platform receivable is direct-sale product revenue less approved COGS; no manufacturer commission rate or accrual |
| Marketing CPA | Accrue per verified benefit redemption; settlement approval controls payout, not recognition |
| NCM settlement | Keep COD receivable and carrier-fee payable gross until bank settlement is confirmed |
| Tax rates | Effective-dated/configurable; current VAT rate is 13%, not a permanent constant |
| Corporate tax | Use effective-dated configurable policy estimates; no statutory rate is assumed by the application |
| Currency/calendar | NPR; Nepali FY Shrawan 1 through Ashadh end, Asia/Kathmandu timezone |
| Readiness | Gate accounting/finance operations only; do not gate catalog or customer order operations |

The 2026-09-28 commission rows in earlier revisions of this design are superseded: manufacturer commission proposals, rates, new accruals, and schema fields have been removed. Historical journals remain unchanged and legacy reversals are retained.

### P5-R14 distributor inventory ownership clarification (2026-11-17)

The confirmed policy is that inventory transferred to a distributor remains owned by Aama Clothings while held there. The distributor has custody and sales/distribution responsibilities, not inventory title. This supersedes any reading of the older “consignment until sale/delivery” rule as applying to distributor-held stock. Transfer and receipt do not create a wholesale sale, distributor-owned inventory, distributor AP/AR, or a second manufacturer payable.

This clarification is limited to the distributor-held stage. It does not decide manufacturer-held title before dispatch or resolve the conflict between current production completion postings and this document's delivery-recognition rules. Loss, damage, shortage, customer-return disposition, contractual liability, and cost restoration remain separate evidence/policy gates. See [P5-R14](./32-inventory-ownership-and-canonical-movement-reconciliation.md).

## Target Logical Model

```text
Source order / delivery / return / redemption / payment
  └── AccountingEvent (immutable source key, version, effective date, payload hash)
        ├── AccountingOrderSnapshot (acceptance-time approved terms)
        │     └── AccountingOrderSnapshotLine (approved unit COGS, quantity)
        └── JournalEntry (unique event key, period, status, totals, reversal link)
              └── JournalLine (account, debit, credit, party, source dimensions)

AccountingParty ── AccountingDocument (AR or AP bill/credit note)
                         └── Payment/Receipt Allocation ── Cash/Bank GL Account

TaxTransaction ── JournalLine
AccountingAuditEvent ── event/journal/document/user
AccountingReconciliationRun ── GL/control account/subledger result
```

## Core Entities

| Entity | Responsibility and constraints |
| --- | --- |
| `AccountingParty` | Stable party type (`CUSTOMER`, `MANUFACTURER`, `MARKETING_PARTNER`, `CARRIER`, `VENDOR`, `PAYMENT_PROVIDER`, `OTHER`), source-entity reference, status and display-name snapshots. Unique by party type + source ID. A party can have both AR and AP documents. |
| `AccountingOrderSnapshot` | One immutable acceptance-time snapshot per order/assignment version: manufacturer, source channel, accepted time, approved COGS, currency and tax configuration reference. Unique order + version. |
| `AccountingOrderSnapshotLine` | Product/variant, accepted quantity, VAT-inclusive agreed unit COGS, approval reference and stable line identity. No proposed/global cost fallback. |
| `AccountingEvent` | Durable outbox event with unique idempotency key, source type/ID/version, effective timestamp, payload/hash, `PENDING/PROCESSING/POSTED/FAILED/BLOCKED`, attempts and error metadata. Retry must not mutate its source payload. |
| COA account mapping | Existing hierarchical accounts plus configurable semantic mappings for sales, VAT, COGS, manufacturer AP, NCM COD/fees, cash/bank clearing, CPA and reversals. Never rely on database IDs. Historical account 6410 entries remain for audit. |
| `AccountingPeriod` | UTC start/end instants derived from verified BS calendar rules, BS label, timezone and `OPEN/SOFT_CLOSED/CLOSED/LOCKED` state. Closed/locked periods reject normal posting. |
| `JournalEntry` | Immutable posted journal linked to event, unique idempotency key, currency, period, reversal relation, creator/approver, timestamps and balanced decimal totals. Drafts do not affect reports. |
| `JournalLine` | Decimal debit/credit, account, optional party/document/order/product/delivery dimensions; exactly one positive side. |
| `AccountingDocument` | Bill or credit note with `RECEIVABLE/PAYABLE` side, party, source, original/allocated/outstanding amounts, currency, dates, due date and status. |
| `AccountingPayment` / `AccountingReceipt` | Immutable cash/bank movement, counterparty, account, method/reference, effective date, amount and stable idempotency/provider reference. |
| `AccountingAllocation` | Applies payment/receipt/credit to open AR/AP documents. Partial payment, advances and unallocated amounts are explicit; allocation cannot exceed open balances. |
| `TaxTransaction` | Tax code/rate snapshot, taxable base, tax amount, invoice/evidence reference and linked journal line. Input VAT requires verified invoice evidence and eligible buyer VAT-registration status at acquisition. |
| `AccountingAuditEvent` | Append-only actor/action/time/source/reason/event/journal/document references; never stores credentials or payment secrets. |
| `AccountingReconciliationRun` | Period/scope/run metadata and differences for GL-to-AR/AP, party, treasury, NCM, inventory ownership events and trial balance. Differences remain visible. |

Use project naming conventions and staged migrations, but preserve these invariants. Existing operational models remain the source of business facts; accounting adapters own the financial representation.

## Posting Matrix

Exact account codes are configurable mappings and require accountant approval. This table describes economic direction, not tax advice.

| Event | Debit | Credit | Notes |
| --- | --- | --- | --- |
| Delivered company sale | Customer/channel receivable or actual cash/clearing for VAT-inclusive total | Product and delivery revenue ex-VAT; output VAT payable | Determine tender from actual receipts, not only `Order.payment=true` |
| Accepted good production, valid invoice | Inventory for approved cost excluding recoverable input VAT; input VAT receivable | Manufacturer AP for gross approved production amount | Company ownership is the user-selected working policy; external title and invoice evidence still require review |
| Accepted good production, no valid invoice | Inventory for gross approved production cost | Manufacturer AP for gross approved production amount | No unsupported input VAT claim |
| Delivered production-layer units | COGS for the approved cost; relieve inventory | No new manufacturer AP for the same accepted production layer | Tie the consumed layer and order line to the original production bill |
| Confirmed customer return | Sales return/contra revenue, applicable output VAT correction, customer refund/receivable clearing, and COGS/inventory adjustment only when supported by physical receipt and disposition | Cash/refund payable/customer balance and approved inventory/COGS effect | Link to the original sale; do not reverse manufacturer AP absent an evidenced supplier credit |
| Verified Marketing Partner redemption | Marketing CPA expense | Marketing Partner AP | One accrual per verified redemption; settlement approval controls payout |
| NCM bank remittance | Bank | NCM COD receivable | Clear only on verified bank settlement |
| NCM carrier fee settlement | NCM carrier AP | Bank | Preserve gross COD receivable and carrier payable; any netting is a settlement/offset record |

## PAN-First Tax And Invoice Operations

The seller tax profile resolves to `UNREGISTERED` when no effective-dated status exists; `UNREGISTERED`, `PAN_ONLY`, and `VAT_REGISTERED` are distinct records. Output VAT is calculated only when an effective VAT-registration version and an explicitly effective VAT rate both cover the transaction tax point. A missing rate is an error, not a default-rate calculation. Unregistered sales retain internal accounting snapshots but cannot issue statutory paper bills. PAN status does not represent an income-tax exemption; internal reports are not statutory filings or audited statements.

Supplier input VAT is recoverable only when the supplier invoice is verified and the buyer is VAT-registered at acquisition. Non-recoverable supplier VAT is included in inventory/COGS and the cost layer records whether input VAT was actually recognized, so subsequent VAT registration cannot retroactively create a credit.

VAT filing drafts use posted operational VAT journals, exclude filing netting/payment journals, include opening input/output VAT credits as carry-forward balances, and block overlapping periods or preparation before an earlier return is filed. Drafts are reconciliation aids only: the purchase-taxable-base/invoice register and sales credit-note workflow are incomplete, assessed variances are recorded but do not yet create a classified accounting adjustment, and an external IRD-compatible e-billing provider is not connected. Do not treat the current workflow as a complete return, statutory invoice, or electronic billing compliance.

## Recognition And Event Contracts

1. **Manufacturer acceptance:** inside the acceptance transaction, load the assigned manufacturer’s inventory and terms. Require every ordered product to have `priceStatus=APPROVED` and positive `agreedCostPrice`. Snapshot approved COGS. If any requirement fails, return conflict and do not accept.
2. **Delivery:** NCM `DELIVERED` is an idempotent source event. Consume only the accepted snapshot, never current product/inventory prices. Create sale/VAT/COGS/AP postings once.
3. **Return before delivery:** do not post sale/COGS.
4. **Return after delivery:** `RETURN_REQUESTED` alone is not physical receipt. Reverse only after manufacturer confirms receipt/inspection; link all reversals to delivery postings.
5. **Marketing CPA:** verify card-benefit redemption and snapshot partner/campaign terms; accrue one payable per eligible redemption.
6. **NCM settlement:** status callbacks are evidence, not proof of bank receipt. A verified statement/manual approved receipt clears balances.

## Iteration Order

After the recognition-policy unit tests, add the acceptance snapshot/guard; design/migrate normalized event/party/subledger/journal structures; implement transactional posting/idempotency; wire delivery/return/CPA events; then build reconciliation, reports and UI. Do not run a second authoritative ledger beside the existing GL. Replace/adapt current posting paths in the same cutover iteration before declaring the ledger authoritative.