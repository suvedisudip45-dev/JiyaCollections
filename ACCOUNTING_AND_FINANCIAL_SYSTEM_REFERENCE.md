# Accounting and Financial System Reference

This document describes the accounting and finance behavior currently present in this repository. It is an implementation reference for future work, not an assertion that every screen or workflow is a complete accounting subledger or a compliant set of financial statements.

**Important:** The system has a double-entry General Ledger (GL), but it also has older operational finance tables and dashboard calculations that do not always reconcile to the GL. Where those paths differ, this document calls that out rather than treating them as one source of truth. Verify the behavior against the cited code before changing it.

## 1. System map and records

### General Ledger

`backend/services/accountingPostingEngine.js` is the central GL posting layer. It normalizes and validates balanced journal lines, checks the fiscal year/accounting period, applies idempotency keys, records an accounting event and posted journal, and updates GL account balances in a transaction. Posting helpers cover delivered sales, returns, supplier/manufacturer obligations, expenses, asset depreciation, loans, share activity, and other flows.

The accounting APIs in `backend/routes/accountingRoute.js` expose the chart of accounts, journal entries, manual journals and reversals, general ledger, trial balance, GL-derived statements, subledger reconciliation, and fiscal-period controls. These endpoints are permission-protected.

The General Ledger, trial-balance, and real-time posted-statement report paths aggregate using the shared Decimal helper and return monetary amounts as decimal strings; the corresponding Admin pages preserve those strings for exact display. Their balance checks use Decimal equality. Date-only General Ledger and trial-balance filters use half-open Asia/Kathmandu day bounds, while explicit timestamps remain instants. This is a bounded report increment, not a claim that other financial APIs, exports, or subledgers are Decimal-safe or fully reconciled. The current checkout has no verified isolated database endpoint, so these changes have unit/build evidence only.

### Operational finance data

The project also stores operational financial records in models such as `FinancialAccount`, `CashTransaction`, `OperatingExpense`, `DirectIncome`, `AccountPayable`, `AccountReceivable`, `DistributorSettlementRequest`, and `ManufacturerSettlementRequest`. These records support cash operations, requests and portal summaries. Some workflows update these records and post the GL separately or asynchronously; some do not visibly post the GL at all.

The broad finance routes are in `backend/routes/financialRoute.js`; the legacy expense/income routes are in `backend/routes/expenseRoute.js`. Treat an operational cash record, party balance, portal statement, dashboard calculation, and GL balance as different representations unless a specific flow below says they are linked.

## 2. Chart of accounts

The standard accounts and mapping keys are declared in `backend/services/accountingPostingEngine.js`. The following are the principal mappings relevant to current business flows:

| Category | Account | Code | How it is used |
|---|---|---:|---|
| Assets | Cash | 1110 | Cash treasury account |
| Assets | Bank | 1120 | Bank treasury account and manually recorded bank/QR prepayments |
| Assets | Customer accounts receivable | 1130 | Customer AR control |
| Assets | Inventory | 1140 | Merchandise inventory |
| Assets | Input VAT receivable | 1150 | Recoverable VAT in supported supplier-cost cases |
| Assets | VAT tax prepayments / credits | 1165 | Filed-period VAT cash overpayments available to offset a later assessment |
| Assets | NCM COD receivable | 1170 | COD due from NCM in the delivery-sale flow |
| Assets | Payment gateway clearing | 1180 | Legacy chart account only; not an enabled first-release payment method or active payment gateway integration |
| Assets | Distributor COD receivable | 1190 | COD due from the assigned distributor until an evidenced remittance is verified and allocated |
| Assets | Fixed assets | 1510–1530 | Asset classes |
| Assets | Accumulated depreciation | 1590 | Contra-asset |
| Liabilities | Accounts payable | 2110 | General AP |
| Liabilities | Output VAT payable | 2120 | VAT collected on taxable sales |
| Liabilities | Customer refunds/advances | 2140 | Customer refund/advance control |
| Liabilities | Manufacturer payable | 2160 | Manufacturer production, logistics and certain order costs |
| Liabilities | Marketing partner payable | 2170 | Partner settlements |
| Liabilities | NCM carrier payable | 2180 | Accrued for actual carrier fees and cleared when netted against remittance |
| Liabilities | NCM remittance variance suspense | 2185 | Overpayments held pending NCM reconciliation; not automatically recognized as income |
| Liabilities | Distributor payable | 2190 | Admin-verified customer refunds paid by distributors; cleared by a separate treasury payout |
| Liabilities | Term loans | 2510 | Investor/lender debt |
| Equity | Share capital / premium | 3100 / 3200 | Share issuance and capital |
| Equity | Retained earnings | 3300 | Account exists; fiscal-year closing now requires independently approved monthly closes, but remains subject to policy and source reconciliation |
| Equity | Current-year profit/loss / drawings | 3400 / 3500 | Equity accounts |
| Revenue | Product sales | 4100 | Product revenue, excluding VAT |
| Revenue | Delivery revenue | 4200 | Customer delivery charge, excluding VAT |
| Revenue | Collaboration fee | 4300 | Legacy account retained for historical collaboration postings; new collaboration activity is disabled |
| Contra-revenue | Returns / discounts | 4500 / 4600 | Sales returns and discounts |
| Cost | COGS | 5100 | Product cost recognized on sale |
| Cost | Inbound freight / packaging / damage | 5200 / 5300 / 5500 | Cost and inventory-loss accounts |
| Operating expense | Payroll, rent, utilities, marketing, delivery, depreciation, etc. | 6100–6700 | Operating costs |
| Finance expense / other income | Finance expense / other income | 7100 / 8100 | Loan interest and other postings |

The account code is not proof that a particular workflow actually uses the account; for example, 1180 exists in the chart but is not selected by the delivered-sale poster.

### VAT rate configuration

`VatRateVersion` stores append-only VAT rates with effective UTC intervals; only a future rate can be scheduled, and only the latest scheduled rate can be cancelled. Separately, `TaxRegistrationVersion` records `UNREGISTERED`, `PAN_ONLY`, or `VAT_REGISTERED`; no effective registration version means `UNREGISTERED`. Output VAT requires both effective VAT registration and an explicit rate covering the transaction tax point. A missing rate is an error, not a fallback to `TaxConfiguration`. Unregistered sales retain internal accounting snapshots and cannot issue statutory paper bills. Historical transactions without reliable registration evidence require documented reconciliation before external reporting.

Manufacturer production quotes do not prefill a VAT rate. A VAT-applicable quote must include an explicit positive rate and invoice reference; a missing rate is rejected. Distributor service-fee rate-card defaults are zero, but configured rates do not verify supplier invoice evidence or approve input VAT. The schema-default migration changes defaults only and leaves existing production/tax/rate-card rows unchanged, so historical rates still require evidence-based review.

The Tax Compliance page stores seller identity, effective tax-registration history, internal sales-invoice snapshots, paper invoice number/date/evidence, VAT return workpapers, IRD-assigned filing cadence and dates, filing references, assessments, accountant-selected adjustment account/journal, and actual payment history. Filing settlement journals are excluded from period VAT activity. Prior filed input-VAT carry-forward is distinct from cash overpayment credit; the latter posts to account 1165 and can be applied against a later filed liability. Ordinary installments are allowed; excess payment requires a reason. When the IRD-assessed amount differs from the ledger estimate, filing requires a reason and active chart account and posts a balanced adjustment to output VAT payable in the same transaction. Subsequent IRD changes can be recorded as dated, referenced amendments with required accountant reasons, immutable revision history, and linked balanced journals; a paid amendment that creates a credit must offset to account 1165. The workpaper compares VAT sales invoice/adjustment registers with posted output VAT, verified expense and evidenced production purchase documents, and opening input-credit balances; it displays the partial purchase register's GL variance rather than implying complete coverage. It does not generate or submit statutory bills or connect to an IRD-approved online billing provider. Other purchases, historical opening balances, returns, timing differences, and all variances require accountant review before filing.

### Corporate income tax policy

`CorporateTaxPolicyVersion` stores effective-dated corporate income tax policies. Admins manage versions using `finance:tax_configure`; a policy contains a configurable base rate, optional progressive brackets, and context-matched rules for rate overrides, discounts, and penalties. Supported context selectors are user ID, taxpayer ID/type, province, district, and location ID. Policy versions are immutable once effective; only the latest future version can be cancelled. Both tax projections and financial statements use the same calculator and the policy effective at the report date. Monthly projections annualize the monthly taxable-income run rate for brackets, then divide estimated annual tax and adjustments by 12. Without an effective policy, the system reports tax as unconfigured rather than assuming a rate. These are estimates, not statutory assessments; policy values and taxable-income treatment must be verified by a qualified tax adviser.

## 3. Customer orders, checkout price and delivery charges

### Checkout total and price lock

The customer order placement flow in `backend/controllers/orderController.js` asks the backend shipping resolver for a quote using the customer district/province, item snapshot and subtotal. The backend then locks the resolved fee into `Order.deliveryFee`; the order `amount` is calculated as item total plus delivery fee minus applicable loyalty/card discounts. The shipping quote is therefore a customer charge, not the same thing as the delivery partner's later earning or the carrier's actual fee.

The quote logic in `backend/services/shippingRateService.js` uses a route override when configured, then same-district, same-province or different-province configured fees. It can apply a free-shipping minimum. Kathmandu, Lalitpur and Bhaktapur are treated as the same district group for this calculation. The current route override mechanism is capped at 50 explicit routes; it is not a table of every district pair. Distributor selection and stock availability are separate inputs to the shipment plan.

### Delivery-sale journal

When delivery is marked complete, `postDeliveredOrderAccounting` in `backend/services/accountingPostingEngine.js` posts a `DELIVERY_SALE` journal (idempotency key `DELIVERY_SALE:<orderId>`). At a high level, the intended lines are:

```text
DR tender / receivable (gross customer total)
    CR product sales (product gross excluding embedded 13% VAT)
    CR delivery revenue (delivery gross excluding embedded 13% VAT)
    CR output VAT

DR COGS
    CR inventory
```

For NCM COD, this posting uses NCM COD receivable 1170. For distributor-collected self-delivery COD, it uses distributor COD receivable 1190 and creates an idempotent distributor receivable document. A pre-paid storefront order uses customer receivable 1130 in the delivered-sale journal; the previously recorded customer advance is applied against that invoice separately. The existing gateway-clearing account 1180 is not selected by this function. The sale's gross total is separated into product and delivery amounts using `Order.amount` and `Order.deliveryFee`; the effective rate for the order timestamp is used to calculate the taxable base and embedded VAT. Admin fixed-NPR price changes overlay the accepted snapshot for this gross total while preserving the original line prices.

For an eligible unpaid storefront order, Admin can record a manually verified,
full bank-transfer or QR prepayment before carrier/driver handoff. Admin can
also record a full COD receipt into an active NPR cash, bank, or wallet
Treasury account before delivery; self-delivery COD can be cleared until
delivery completes, and NCM COD is cleared and verified on the carrier waybill
only before the parcel is sent out for delivery. The receipt increments the
selected Treasury account and posts `DR Treasury / CR customer refunds &
advances payable (2140)`; it does not recognize sales or mark delivery
complete. When the order is actually delivered, the normal sale journal
recognizes revenue and customer receivable, then an idempotent application
journal debits 2140 and credits customer receivable, allocating the advance to
the delivery invoice. Partial receipts are not supported.

The NCM delivery completion path in `backend/services/deliveryService.js` passes the `DeliveryOrder` to the poster, including its `customerDeliveryCharge`. The distributor self-delivery path calls the same poster without a `DeliveryOrder`; the poster therefore uses the locked `Order.deliveryFee` field.

When notifications and SMS are enabled, unpaid distributor COD delivery
requires a short-lived hashed customer OTP bound to the order, assigned
distributor, and exact order amount. When either is disabled, the dashboard
instead requires the distributor to confirm that the full amount was collected;
the cash event remains `PENDING_VERIFICATION` and records this as a distributor
declaration, not OTP verification. The delivery transition, inventory movement,
`DistributorCashEvent`, and accounting-outbox enqueue are transactional. A
distributor's collection is not company cash: it remains an open 1190 receivable
until the distributor submits a bank/wallet reference and a JPG/PNG image of the
transfer evidence, which an Admin verifies.
Verification posts the selected treasury inflow, journal, cash transaction,
receivable allocation, and batch/event status atomically.

For NCM deliveries, only an exact recognized delivered milestone or an explicit
Admin “confirm delivered” decision can start the delivered-sale transaction.
Unknown, negative, conflicting, or stale carrier updates enter the Admin
reconciliation queue and do not change COD/order state, consume inventory, or
enqueue delivered-sale accounting. An Admin decision is recorded with its
investigation note in the delivery event history.

### Distributor return and reimbursement postings

Admin return approval snapshots the configured return-charge percentage
against returned product value. The original delivery fee is excluded from the
refund. For a distributor-routed return, receipt/inspection does not mark the
customer paid and does not create the legacy customer-refund payable. The
distributor records the exact Admin-approved amount, payment method/reference,
and a JPG/PNG image of the refund evidence. Return inspection also requires a
JPG/PNG photo of the returned goods. Admin verification alone completes the
refund and posts:

```text
DR sales returns / output VAT reversal
    CR distributor payable (2190)
DR inventory / CR COGS (restockable returned units only)
```

The matching payable accounting document is linked to the distributor party.
Admin payout is separate: it debits 2190, credits the selected NPR treasury
account, creates a cash outflow, and allocates the amount to that specific
payable document in one serializable transaction. Distributor COD receivable
and refund payable are deliberately reported separately until an Admin
explicitly approves an offset in distributor Finance detail. An offset is
limited to the lower of verified refund payable and open COD receivable less
pending remittances; it debits 2190, credits 1190, and allocates both gross
subledger documents in the same serializable transaction. The unique
`DistributorSettlementOffset` record, linked journal, Admin actor, notes, and
audit event preserve the approval history. The existing gateway-clearing
account 1180 remains unselected for non-COD delivered-sale tenders and should
be addressed independently.

## 4. Product cost and COGS

### Current production costing

Manufacturer approval records `approvedUnitCogs`, MOQ, `approvedDeliveryCost`, and VAT treatment. A production request must pass its pre-production requirements, and completion validates actual good/damaged size-color quantities. Good quantities are received into manufacturer inventory through `backend/services/inventoryLedgerService.js` as production cost layers containing `unitCogs`, unit VAT, VAT treatment/rate, supplier invoice reference/verification state, and `unitDeliveryCost`.

The canonical factory location is recorded as platform-owned. The user selected platform ownership and manufacturer payable recognition at Admin acceptance of good production units on 2026-12-19; delivery later recognizes COGS and relieves that layer. Signed title/risk terms and Nepal-qualified accountant review remain unverified, so this is not a legal ownership conclusion or a completed 1140 reconciliation.

For a verified VAT invoice, production completion recognizes input VAT only if the business was VAT-registered on the recorded supplier invoice date; otherwise the supplier VAT is capitalized into inventory cost. Manufacturer payable reflects the gross supplier amount. The cost layer snapshots whether input VAT was actually recoverable so later registration does not retroactively create a credit.

The production completion flow posts the production value for good units to inventory and manufacturer payable: in concept, `DR inventory 1140 / DR input VAT receivable 1150 (verified invoice only) / CR manufacturer payable 2160`. Batch other cost remains allocated across actual good units under the current cost-terms version.

Production cost layers retain:

- `unitCogs`: capitalized cost used as product inventory value and later COGS, excluding input VAT only when actually recoverable.
- `unitVatAmount`, `vatTreatment`, `vatRate`, `vatInvoiceVerified`, and `inputVatRecoverable`: VAT evidence and acquisition-time recoverability snapshot; VAT is recognized at most once.
- `unitDeliveryCost`: packaging/other delivery overhead tracked separately from product cost.

At delivery, production-layer allocations are used to recognize `DR COGS 5100 / CR inventory 1140`. Legacy order cost snapshots can instead recognize COGS and manufacturer payable directly. Legacy costs without an acquisition-time recoverability snapshot remain gross cost; they are not split into a new input-VAT claim based only on a delivery-time invoice flag.

### Cost formula the user described versus implementation

The desired business interpretation discussed for this project is:

```text
per-unit product COGS =
  (direct production cost for the batch + production costs intended to be capitalized)
  / good units produced
```

Factory-to-distributor delivery and other logistics are intended as overhead, not product COGS. The current implementation is narrower: admin-approved `approvedUnitCogs` becomes `unitCogs`; approved delivery/packaging cost is a separate `unitDeliveryCost`. Do not describe the broader total-batch formula as already implemented.

### Dashboard COGS is not one calculation

The finance analytics dashboard's reported gross profit, EBITDA, and profit-before-tax metrics now use `getPostedFinanceSnapshot` and posted journal entries. Its operational product-cost detail, shipment detail, break-even, ROI, and live balance-sheet estimates remain separately labeled estimates; do not combine those estimate fields to recreate reported profitability.

Other report and legacy paths calculate COGS differently. For example, `postSalesOrderAccounting` uses product `costPrice`; the legacy finance statements response explicitly identifies its calculations as `OPERATIONAL_ESTIMATE_NOT_POSTED_GL`. Use the accounting statements/posted journal report as the authoritative P&L, and retain the operational response only as an estimate.

### Admin Hub purchases and distributor custody

Admin goods purchase accounting debits inventory for the goods gross amount
plus non-VAT landed freight/customs recorded on the same supplier bill, and credits
Treasury payment and/or supplier AP. The landed amount is allocated across
purchase lines by net goods cost and capitalized in each line's inventory cost
layer. A separately billed carrier invoice and a separately recoverable VAT
claim on inbound freight are not represented by the Admin Goods field. VAT
approval for a supplier goods bill debits input VAT 1150 and credits inventory
1140; until review, the goods remain in a pending-VAT location.

Separate carrier freight and customs invoices can be recorded against an existing
Admin goods purchase. The bill is posted with the purchase cost-layer true-up:
the cost allocated to consumed units adjusts COGS (5100), while the cost for
remaining or transferred units is capitalized into inventory (1140). This
supports freight received after some units were sold. VAT-bearing carrier bills
remain in PENDING_REVIEW; approval posts input VAT (1150) and removes freight VAT
from COGS/inventory according to the same consumed-versus-inventory split,
while rejection keeps it in gross freight cost.

Admin Hub to distributor movement is consignment custody, not a sale:
dispatch/receipt create no wholesale revenue or distributor receivable. Local
Admin Hub freight is expensed at dispatch and accrued to supplier AP. For NCM,
the actual charge is expensed and accrued only after confirmed delivery; a
changed amount after posting is held for explicit reconciliation. AP settlement
clears the liability and updates shipment settlement status without re-expensing
freight. Good, damaged, and missing receipt dispositions preserve dispatched
cost-layer provenance. Missing Admin Hub stock debits inventory-loss expense
5500 and credits inventory 1140 at receipt, while the related discrepancy stays
open for responsibility review; damaged stock remains costed in quarantine
until its separate inspection/resolution.

## 5. Manufacturer payables, logistics and settlements

Manufacturer production settlement summaries in `backend/services/manufacturerSettlementService.js` derive production payables from manufacturer production journals, logistics payables from `MANUFACTURER_LOGISTICS` journals, and subtract payments/settled settlement requests. The manufacturer settlement payment flow validates outstanding payable and treasury funds, updates cash, posts supplier-payment accounting, updates the request and audit record in one transaction. A LOGISTICS settlement clears the freight payable recognized at dispatch; it does not recognize freight expense again. The 6430 expense remains in the income statement after payment because the shipment cost was already incurred; the amount that clears is the 2160 liability, while the selected cash/bank asset decreases.

Open manufacturer settlement requests reserve their unpaid remainder, including requests that have been partially paid. This prevents a second request from reusing the balance. Manufacturers can view paginated request history with requested, paid, and remaining amounts; Admin can filter requests by `PARTIALLY_PAID` as well as other lifecycle states.

Manufacturer payable categories represented in the reviewed flows include:

- Approved production value for accepted good units.
- Certain legacy/direct order COGS and manufacturer commission postings from
  before manufacturer commissions were removed.
- Per-unit packaging/delivery overhead when its production-layer allocation is expensed at order delivery.
- Manufacturer-paid manual/local StockTransfer freight. Dispatch debits delivery expense (6430) and credits manufacturer payable (2160) when the carrier service is performed; settlement later clears the payable against cash. This is separate from product COGS.

Paid manufacturer `LOGISTICS` settlements are allocated oldest-dispatch-first across local shipments. The shipment keeps the cumulative paid amount, so partial settlement is visible as both paid and outstanding freight in Admin finance details. If a paid logistics amount cannot be matched to dispatched local freight, the payment response explicitly flags reconciliation rather than reporting a clean match.

NCM bookings are a separate carrier flow. Do not treat the existence of an NCM booking or a manufacturer logistics payable as proof that it is in the same payable subledger.

Completed distributor return/exchange logistics are recorded as distributor-party accounting bills, so they participate in the distributor's open balance, FIFO settlement allocations, and unified settlement history. New NCM return/exchange logistics liabilities remain in Accounts Payable. A confirmed NCM charge is used when available; otherwise the configured rate is recorded as an estimate. NCM return charges assigned to the customer do not accrue as company payables. Existing legacy distributor logistics payables remain in Accounts Payable and continue to block unified settlement until resolved there.

## 6. Distributor balances and delivery methods

### Distributor delivery statement

`backend/services/distributorFinanceService.js` derives distributor delivery earnings from delivered assignments, returns, incentives, commission/discount, VAT mode and settlement requests. It returns an operational payable balance owed by the platform to the distributor. Its statement explicitly reports `receivables: 0`; it is not a general accounts-receivable ledger between distributor and platform.

The service resolves the distributor's active approved rate card, with a product-specific card before a general card, and a fallback default if none exists. New completed self-deliveries write a `DistributorServiceEarning` with the exact delivery, incentive, commission, effective timestamp, rate-card identifier, and tax treatment used. That event creates one debit to delivery expense 6430, one credit to distributor payable 2190, and a linked payable accounting document in the same delivery transaction. A unique source key prevents duplicate accrual. Distributor service VAT is zero unless a future verified-invoice workflow explicitly supports eligible input VAT; a configured rate is not evidence for a tax claim.

This distributor rate card concerns distributor compensation. It is distinct from the customer-facing destination/origin shipping quote. In particular, the customer charge and distributor payment do not have to be equal.

Admin rate-card revisions create new versions, while closing a card retains its history. Approved rate-card values are not rewritten to update past earnings. The Admin rate editor uses the actual delivery, return, commission-percent, and incentive-amount fields.

Settlement requests backed by these source documents are paid from the recorded earning documents, with the journal clearing 2190, Treasury/cash movement, and document allocations in a serializable transaction. Return/exchange logistics bills and customer-refund payables are included in this distributor balance. Legacy settlement requests retain their older `AccountPayable` path. Historical delivered assignments without a `DistributorServiceEarning` are still displayed using the legacy calculation and must be reconciled before those historical figures are treated as immutable or accounting-authoritative.

### NCM versus distributor self-delivery

- **NCM delivery:** delivered COD sales create an NCM receivable document linked to the source order. The remittance workflow requires those documents to exist and allocates gross COD against only the selected source orders. The actual carrier fee is accrued to expense 6430 and payable 2180 with a party-level bill; the net receipt journal debits cash/bank, clears 2180, and credits NCM COD receivable 1170. The fee bill and COD invoices are allocated in the same serializable transaction as the journal and Treasury cash movement.
- **Distributor self-delivery:** completion consumes distributor inventory and calls the delivered-sale poster. The distributor finance statement separately calculates delivery earnings and settlements. Its COD tender mapping currently shares the NCM COD mapping, as noted above.
- **Stock and goods:** distributor on-hand quantities are inventory-location/ledger concerns, not the same as distributor financial receivables. Distributor replenishment is a `StockTransfer`; it should not be conflated with the customer-order `OrderAssignment`.

### Distributor settlement accounting

For new earning documents, a settlement request does not accrue service expense a second time. Admin payout is limited to open earning-document balances and clears distributor payable control account 2190. Old request-created payables remain supported only for existing settlement requests; do not create a new legacy payable for a delivery that already has an earning document.

The legacy earnings payout request and Admin-issued unified net-balance request remain distinct workflows; an earnings payout is not interchangeable with settling the full distributor receivable/payable position. They are mutually exclusive while either request is active: both request-creation paths and direct unified postings lock the distributor record and reject conflicting active requests, and legacy payout initiation/recording rechecks for an active unified request. A request-token posting is allowed only when it carries that token's idempotency key. This prevents a single payable or receivable from being settled twice while preserving existing request history and status meanings.

## 7. NCM COD and carrier charges

The GL has NCM COD receivable 1170, NCM carrier payable 2180, and NCM remittance variance suspense payable 2185. Delivered COD sales debit NCM COD receivable. An unpaid Nepal COD order with no return or exchange request is marked paid when NCM reports `DELIVERED`; this changes the order payment marker but does not recognize cash or settle the NCM receivable. At NCM remittance, the batch poster records actual cash received, carrier fees, and any variance:

```text
DR cash/bank                   actual net deposit
DR NCM carrier payable 2180    actual carrier fee
DR NCM COD receivable 1170     short remittance variance, if any
    CR NCM COD receivable 1170 total COD collected
    CR NCM variance suspense 2185 overpayment, if any
```

The shared `backend/services/ncmSettlementService.js` lets Admin filter delivered COD settlements by Kathmandu-local date range, manually select up to 100 records, and issue one NCM ticket for that selection. Confirmation records one actual net deposit for the batch, compares it with expected COD less actual carrier fees, and requires a variance category and explanation for a difference. It claims each open settlement, requires matching open NCM COD source documents, accrues a batch-level NCM carrier bill, posts the accrual and settlement journals, allocates the received amount plus carrier fees against COD invoices, links the journal to each included row, increments Treasury by actual cash, and writes the idempotent inflow `CashTransaction` in one serializable transaction. A shortfall remains as open NCM COD receivable; an overpayment is held in account 2185 and a payable suspense document. Both keep the batch in `VARIANCE_OPEN` for follow-up instead of writing off or silently netting the variance. Replaying a processed batch does not post cash or fees twice.

Admins resolve variances explicitly and can post partial amounts. A shortfall collection debits the selected treasury asset and credits NCM COD receivable 1170, allocated only to that batch's remaining COD invoices. An overpayment refund debits suspense 2185 and credits treasury; an overpayment application debits suspense 2185 and credits 1170, allocating both sides to the suspense payable and eligible open NCM COD receivables. Each action requires a payment reference and explanation and writes an immutable `NcmSettlementVarianceResolution` with the journal, allocations, and cash record where applicable. The original signed variance is retained; remaining variance and resolved status are derived from resolution rows. There is intentionally no write-off action or automatic income recognition.

The settlement list defaults to the same three remittable states accepted by the service, so return-pending and already settled rows are not accidentally selected by the Admin batch action. Admin 2FA issuance and resend use cryptographically random OTPs, with a fixed OTP permitted only through an explicit development-only configuration; never configure that override in production.

The NCM bill currently represents the fee netted from a remittance batch, not a separately invoiced fee collected at another date. Use actual settlement values, not only the expected quote. If the carrier later supplies a separate fee invoice, do not accrue it again; reconcile the source document and remittance before posting any additional bill.

## 8. Returns, exchanges and refunds

The delivery return poster reverses relevant sale revenue and VAT using the original order date's effective VAT rate and handles return-related settlement, manufacturer payable/overhead and inventory/COGS reversal where applicable. It retains commission reversal handling only for direct-sale commission journals posted before that feature was removed. New manufacturer direct sales accrue approved COGS only. Customer return approval snapshots the approved charge, non-refundable original delivery fee, refund and VAT portion, and the original effective VAT rate.

For accepted production layers whose manufacturer payable was already recognized at production acceptance, a customer return restores inventory and reverses sale COGS; it does not reverse the manufacturer payable or recoverable input VAT. Legacy delivery-recognized manufacturer costs use their separate compatibility reversal. A supplier return/credit against accepted production is a distinct, evidence-backed event and must not be inferred from the customer's return.

For distributor self-delivery returns, the distributor selects a single payer during QA. If Admin pays, inspection creates the customer refund payable and posts the related return/VAT journal; that payable is settled to the customer through Accounts Payable. If the distributor pays, inspection does not create that customer payable. The distributor sees the approved refund amount and must request an amount adjustment for Admin approval before paying. Once Admin verifies evidence for the exact approved amount, the return journal debits sales returns and output VAT and credits distributor payable control 2190, with a party-level distributor payable document. Admin's later distributor payout/settlement clears that obligation; it does not pay the customer a second time. The backend rejects cross-lane posting to prevent duplicate customer and distributor payables. The older `postCustomerReturnAccounting` path separately posts return/allowance 4500, reverses output VAT, credits cash/bank or refund payable, and can restore inventory/reverse COGS when a restocked cost is provided.

These are separate paths. A return request, exchange request, physical stock receipt and customer refund are not necessarily the same event. Confirm the workflow's final/confirmed transition and stock evidence before assuming revenue, cash, payable and COGS were all reversed.

For NCM returns, the provider's return endpoint marks the original delivered waybill; it does not create a separately documented return waybill. Keep the original COD and its settlement history intact. Record an NCM return carrier fee only when a return-specific fee is explicitly supplied; otherwise use the configured return-logistics estimate when the liability is accrued. Do not reuse the original outbound delivery charge or generic NCM `amount`/`charge` fields as a return fee. The carrier fee is a merchant payable, not a customer charge.

NCM exchanges create two distinct waybills (vendor return and customer replacement). The vendor-return leg is normalized to zero COD. Admin sets a VAT-inclusive customer exchange charge per request, including zero; the signed customer settlement is the replacement item price difference plus this charge. A positive net is collected and a negative net is refunded. For a positive NCM net, replacement-waybill COD is capped at the approved net amount and the updated label is verified before NCM submission is considered successful; NCM collects the entered amount at replacement delivery. Any remainder is waived, including its associated fee/product revenue and VAT. The charge's recognized portion posts to delivery revenue and output VAT, while the signed net controls the receivable/payable. NCM-route net downgrades remain distributor-funded customer refunds with exact-amount evidence. When the replacement is delivered, the accounting poster immediately creates a separate NCM COD receivable invoice and credits NCM Exchange COD Clearing 2186 until the return is inspected and exchange accounting completes. This makes the receivable available to remittance reconciliation before the exchange closes; final exchange accounting clears 2186 instead of creating a duplicate receivable. Admin may include the delivered replacement waybill as a first-class item in an NCM settlement batch, including alongside ordinary deliveries. A confirmed bank receipt is required; exchange COD must not be sent through the ordinary transfer-request flow. Correcting a remittance reverses its allocation and reopens the exchange receivable. Carrier charges for the return and replacement legs remain separate merchant logistics liabilities. Reconcile any carrier-fee deductions against the exchange logistics payable and NCM statement, rather than treating those deductions as a customer payment or silently netting them against the customer settlement.

A verified distributor-funded exchange downgrade creates a distributor-party `DISTRIBUTOR_CUSTOMER_REFUND` payable against control 2190, sourced as `EXCHANGE-<requestId>`. It is included in the distributor's open payable and net settlement position. The dedicated Admin refund-payout action allocates against that payable and credits the selected Treasury account; its `DISTRIBUTOR_REFUND_REIMBURSEMENT` event links to `orderExchangeRequestId` (not `customerReturnId`). Unified net settlements instead link the cash event to the settlement batch and allocate the open payable document there.

## 9. Operating expenses, income and marketing

### Expenses

`backend/controllers/expenseController.js` provides expense categories and paid/payable expense recording. An immediately paid expense checks treasury solvency, updates a `FinancialAccount`, writes a `CashTransaction` and creates an `OperatingExpense`; a payable expense creates an `AccountPayable` and an `OperatingExpense`. Both invoke GL expense posting asynchronously. The finance controller also has a separate `record-operating-expense` endpoint that splits paid and payable portions and now creates an `OperatingExpense` source together with its cash, payable document/allocation, journal, and audit records in one transaction. Exact retries reuse the source and changed-payload retries conflict. The expanded persisted-data route assertions have not been rerun against an isolated database, and finance dashboards, aging, legacy settlement history, exports, and source/subledger/cash/journal reconciliation remain incomplete.

Expense VAT is treated as embedded 13% VAT when `isVatBill` is true unless a VAT amount is explicitly provided. The expense dashboard recognizes marketing as an operating expense category; historical manufacturer commission entries remain mapped to account 6410 for financial-statement audit history, while new manufacturer commissions are no longer generated. Partner CPA, delivery/carrier costs, software, salaries, rent and other categories have separate GL mappings.

### Direct/miscellaneous income

The expense controller supports direct income categories such as direct sales, scrap sales, custom work, printing service, commission and other. It updates Treasury and creates `CashTransaction` and `DirectIncome` records, then calls `postCustomerPaymentAccounting`.

**Important mismatch:** despite a nearby comment describing income as sales/other income, `postCustomerPaymentAccounting` debits cash/bank and credits customer AR 1130 (with optional discount/fine lines). The GL posting does not visibly credit a category-specific income account. DirectIncome's operational record therefore should not be assumed to produce the intended GL income classification.

### Marketing and partner costs

Marketing can be recorded through operating expenses and mapped to marketing expense 6400. Historical manufacturer commission postings remain mapped to 6410; partner CPA and delivery/carrier expenses have dedicated mappings. Depending on entry point, a partner obligation may be a partner payable or an operating expense. Confirm which pathway created it before interpreting the balance.

## 10. Treasury, receivables and payables

`FinancialAccount` represents cash/bank treasury balances, and `CashTransaction` is the operational cash movement history. Treasury accounts are mapped to GL cash/bank/clearing accounts. Opening balances are intended to require an approved opening journal rather than an unbalanced manual entry.

General payable/receivable features also use `AccountPayable` and `AccountReceivable`, while newer GL flows use accounts such as 2110/1130 and accounting-party/subledger relations. These systems coexist. A row in an operational payable/receivable table is not automatically proof of a matching GL control-account posting.

The Accounting Health Treasury-to-GL comparison now aggregates using Decimal, returns decimal strings, and flags any exact nonzero variance rather than accepting a 0.05 tolerance. Admin Treasury Reconciliation also stores bank-statement CSV comparisons and physical cash-count snapshots. It requires exact paisa equality to mark a match, preserves nonzero variances, and never posts an adjustment to Treasury or the GL. These evidence records do not validate user-entered opening balances or establish complete bank/provider coverage; Treasury-to-GL and external wallet/provider reconciliation remain separate controls. Account 1180 may combine wallet and gateway-clearing movements, so its balance must not be interpreted as reconciled provider cash or fully available funds. The Treasury operational account/transaction APIs and related payment/receipt arithmetic are separate paths that still need Decimal review.

Party-control comparisons also use the shared Decimal arithmetic and return decimal strings. They require exact equality; `balanceMatches` reports only whether the selected documents equal the GL amount, while `isReconciled` remains false because the current source populations are scoped. Missing control accounts are identified rather than treated as reconciled zero balances. These checks do not establish completeness of the party population.

Manufacturer and distributor settlement requests are their own workflow records, with distinct permissions and payout rules. For all parties, reconcile party-level requests, treasury transactions, GL control accounts and GL journals before treating the displayed balance as authoritative.

The Admin Payables & Receivables report has separate expense-linked and non-expense party-report readers. Expense-linked `AccountPayable` rows are checked against the linked `OperatingExpense` source for its paid/payable split and payable total; the report returns decimal strings and uses the Kathmandu-local date cutoff for overdue status. Non-expense manufacturer COGS payables, direct-sale margin receivables and qualifying distributor settlement requests are synthesized/classified with shared Decimal arithmetic; the distributor settlement-position API separately aggregates AccountingDocuments, legacy return/exchange logistics payables and pending remittance batches. The corresponding Admin party-row and distributor-position displays consume decimal strings without converting these report amounts to Number. These are report/service checks only: they do not prove persisted source-to-payable/subledger consistency or source-to-journal reconciliation. `Order.amount`, `Product.costPrice` and manufacturer inventory cost fields remain Float-backed source values and cannot regain historical precision already lost in storage. NCM COD and Marketing CPA synthesis, the separate `/api/finance/manufacturer-summary` route, generic non-party Admin rows/payment paths, other dashboards and legacy settlement paths remain outside the bounded conversion. No aging-bucket endpoint or export consumer was found in the inspected paths.

The separate `GET /api/finance/manufacturer-summary` report now uses `manufacturerSummaryReportingService.js` for both manufacturer-scoped and all-manufacturer totals, posted-payable balances, order breakdowns and transaction serialization. Existing authorization, manufacturer workspace context, date-window filters and role-specific report meanings are unchanged. Monetary values in `summary`, `manufacturers[]`, `orders[]` and `transactions[]` are decimal strings; the Admin Payables & Receivables consumer uses decimal comparisons for net positions, payout prefills and balance checks, and the Manufacturer Finance consumer formats summary/order/transaction amounts without `Number`. Existing HALF_EVEN boundaries are retained. The source `Order.amount`, `Product.costPrice` and `ManufacturerInventory` costs are Float-backed, so Decimal cannot recover precision already lost before the report receives those values. No export or aging-bucket consumer was found for this endpoint. The Manufacturer settlement-request-history routes are separately converted as described below; settlement creation and the downstream payout controller's existing Number-based checks/posting were not changed. Service tests and portal builds do not prove persisted source-to-payable or source-to-journal reconciliation; no database was accessed.

The Manufacturer settlement-request histories are exposed by `GET /api/manufacturer/finance/settlement-requests` and `GET /api/admin/finance/settlements`. Both list the stored `ManufacturerSettlementRequest` records and attach related `FinancialPayout`, `CashTransaction`, and journal references by payout idempotency key. The request's `amount` and `paidAmount`, payout `amount`, `settlementAmount`, `adjustmentAmount`, and linked cash `amount` are explicitly serialized as decimal strings; `remainingAmount` is the exact nonnegative difference `max(0, amount - paidAmount)`. Request status remains the stored server status. The request model has no approved-amount or adjustment field; adjustments are represented on payout records, where the existing payout validation disallows negative adjustment amounts. Requests have no direct AccountingDocument link, so this response is a request-history view, not a payable-subledger reconciliation. Manufacturer Finance and Admin Manufacturer Details display the same string amounts, payout cash/payable reduction/adjustment details, and server status without monetary `Number` conversion. All request/payout/cash fields used here are `Decimal(20,2)`; the associated cash and journal records are included as references rather than aggregated into request paid balances. No schema change or export was needed. The separate request-creation path and `getManufacturerSettlementSummary` continue to contain Number arithmetic, and upstream Float-backed legacy source data may have precision loss before a request is stored; this increment does not change creation or payout behavior. No database or persisted source-to-journal reconciliation was performed.

The bounded manufacturer settlement-creation increment now uses shared Decimal aggregation and exact comparisons in `getManufacturerSettlementSummary` and `POST /api/manufacturer/finance/settlement-request`. The route accepts decimal-string amounts, applies the existing HALF_EVEN boundary, checks exact available production/logistics payable, and creates the request with its audit event in one Serializable transaction. It requires a caller-supplied stable idempotency key; an exact manufacturer/type/normalized amount/notes retry returns the prior request, while changed-payload reuse conflicts. Bounded serialization retries and idempotency-key collision recovery are retained. The API returns decimal strings for finance-summary money and includes domain error codes when provided. Admin manufacturer finance summary fields are rendered with the Decimal-safe formatter. No Manufacturer UI submitter currently calls the creation route, and no payout approval/posting behavior was changed. Controller/service mock tests do not establish persisted concurrency, payable-source, cash, or journal reconciliation. No database or migration was accessed; upstream Float-backed legacy source data and payout posting remain outside this conversion.

The generic Admin `POST /api/finance/settle-payable` initiation and `POST /api/finance/collect-receivable` operations now require a stable idempotency key in the body or `Idempotency-Key` header before database reads. This prevents a caller retry from receiving a newly generated key and creating a distinct payout/collection. Existing Admin UI initiation/collection calls already submit a request key. Payout `CONFIRM`/`FAIL` continues to use its existing payout-ID contract. External or legacy clients that omit keys now receive HTTP 400. The DB-free missing/malformed-key tests prove only early validation, not persisted replay/concurrency or source-to-journal reconciliation.

The bounded R9 receivable-collection increment uses shared Decimal parsing and calculations from request validation through AccountReceivable/CashTransaction updates and `postCustomerPaymentAccounting`. Collection and adjustment inputs must be decimal strings; the Admin caller sends strings, exact HALF_EVEN NPR quantization remains at the posting boundary, and monetary response and collection-history amounts are strings. Same-key retries check recorded request details and changed-payload reuse conflicts. The synthetic direct-manufacturer margin branch now checks its Decimal-derived outstanding source, persists its collection history/balance, cash receipt and journal in the same transaction. The route handles one receivable per request and does not provide multi-document allocation. Direct-margin source calculations still rely on Float-backed Order/Product/ManufacturerInventory fields. Unit and poster tests/builds do not establish persisted behavior; no database was accessed, so source-to-cash/journal agreement and replay concurrency remain unverified.

For generic account-payable payouts, the initiated amount is a reservation/estimate; an independent Admin checker confirms the bank evidence and may enter the actual cash paid and a fine/discount adjustment at confirmation. Confirmation recalculates the liability reduction (`cash + discount` or `cash - fine`), checks it against the open payable after other initiated reservations, reconciles the Treasury reservation delta, then commits the revised payout, cash movement, payable balance, and balanced journal in one transaction. A changed confirmation requires a reason. The supplier-payment journal debits the payable control for the liability reduction, debits fine expense 6700 for a fine, credits Treasury for actual cash, and credits other income 8100 for a discount. This does not bypass the verified-outstanding guard: a net liability reduction above the available payable is rejected. Manufacturer payable payouts use their dedicated handler with the same confirmation-time amount/adjustment evidence and payable/Treasury checks. Marketing CPA and distributor settlement adjustments remain unsupported in their dedicated payout routes. Receivable collections already accept actual cash and adjustment together and post the corresponding AR/GL amounts in one transaction; NCM batches use their separate independently approved actual-deposit variance workflow and suspense/resolution accounting.

## 11. Fixed assets and depreciation

`FixedAsset` stores purchase cost, salvage value, useful life, depreciation method/rate, accumulated depreciation, current book value and status.

The depreciation batch supports:

- **Straight line:** `(purchase cost - salvage value) / useful life months * months requested`.
- **Written-down value:** current book value multiplied by annual depreciation rate divided by 12, multiplied by months requested.

The result is capped at book value less salvage value. Active asset balances are updated, then a GL journal is invoked for `DR depreciation expense 6600 / CR accumulated depreciation 1590`. Damaged/written-off assets are separately reflected by some dashboard calculations and disposal operations.

Implementation caveat: the reviewed depreciation controller updates assets before invoking GL posting asynchronously; it is not one atomic transaction with the GL. The finance analytics dashboard also estimates monthly depreciation independently, using a monthly rate calculation; that estimate is not necessarily the same as a posted depreciation batch.

## 12. Investors, lenders, shares and retained earnings

Relevant models include `PartnerEquity`, `CompanyValuation`, `ShareTransaction`, `ProfitDistribution` and `InvestorLiability`.

- **Partner/share capital:** the GL has share capital 3100 and share premium 3200. Share issue and buyback posting helpers exist. Partner equity/cap table and company valuation are also stored as operational records. For an initial primary issuance with no existing shareholder records, a zero pre-money value issues the initial 100,000 shares to the investor; the investment becomes the post-money value and investor ownership is 100%. The system rejects this case if any shareholder records already exist.
- **Loans:** `InvestorLiability` tracks principal, repayment and outstanding balance; the GL has term loans 2510 and finance expense 7100. Loan disbursement/repayment posting helpers exist, but the reviewed controller updates operational records/Treasury and starts GL posting asynchronously, so a posting failure can leave the records out of sync.
- **Profit distribution:** the calculation currently estimates taxable revenue as gross order revenue divided by 1.13, estimates COGS at a fixed 55% of taxable revenue, subtracts operating expenses, retains a configurable percentage (default 20%), and allocates the remainder by partner ownership. It can create payable records or pay partners from Treasury and record cash transactions.
- **Retained earnings:** `ProfitDistribution` records retained percentage and retained amount; account 3300 exists. Fiscal-year close now posts an idempotent closing journal only after each month has an approved close event; the workflow still requires approved accounting policy and reconciled source balances.

**Profit-distribution caveat:** this is a heuristic operational distribution calculator, not a distribution based on posted GL net profit. Its fixed 55% COGS estimate, order revenue basis, expense inputs, payout records and retained amount should not be treated as audited retained earnings or shareholder equity without reconciliation. No corresponding GL distribution/retained-earnings posting was visible in the inspected controller flow.

## 13. Dashboard and statements: distinguish the sources

There are multiple reporting paths:

1. **Finance analytics dashboard** (`financialController.js`): now includes a `postedAccounting` summary sourced from posted journal lines for period P&L, VAT and closing GL balances. Its operational metrics and itemized cost detail still aggregate orders, returns, operating expenses, cost layers/legacy costs, treasury, receivables, payables, loans, partner capital and assets; they are analytical/subledger estimates, not posted GL totals.
2. **Legacy financial statement calculation**: another controller path derives COGS from product `costPrice`, estimates retained earnings as assets less liabilities and partner capital, and contains an operational cash-flow estimate. It can differ from cost-layer and GL results and must not be used as an audited statement.
3. **Accounting reports** (`accountingController.js`): the General Ledger, trial balance, journals, balance sheet and cash-flow statement use posted journal data. The cash-flow statement classifies net movements in Cash on Hand (1110), Bank (1120), and Wallet/Payment Gateway Clearing (1180) by their journal counterpart accounts; transfers between those accounts are excluded. Because 1180 is shared by Treasury wallets and gateway clearing, it includes all posted movements and balances on that GL account, not only wallet funds. It reports its opening/ending cash-equivalent reconciliation and should be used to verify payments posted to the GL, subject to posting gaps noted here.
4. **Party/portal statements**: manufacturer and distributor services derive payable/settlement summaries from their own journals, cost events, rates and requests; these do not constitute every entity's full GL subledger.

The General Ledger, Trial Balance, and posted Financial Statements responses include additive `reportBasis` metadata describing the included posted/reversed journal population. The metadata explicitly does not establish source-event completeness or operational subledger reconciliation; Trial Balance debit/credit parity is not a substitute for Accounting Health or independent source evidence.

Use the dashboard's `postedAccounting` section when comparing to posted GL statements. Treat its operational analysis separately and check period boundaries, VAT basis, order status, return timing, cost source and asynchronous posting status before interpreting differences.

## 14. Key implementation gaps and cautions for future work

The following items are directly relevant to improving the accounting design:

1. **First-release tender scope:** storefront checkout defaults to COD; Admin can record a verified full bank/QR prepayment before handoff or a full COD receipt into a selected Treasury account before delivery. Account 1180 is a legacy chart entry and must not be interpreted as an available card tender, active gateway clearing flow, or evidence of provider settlement.
2. **Legacy distributor settlement:** existing delivery-earnings payout requests remain a separate operational flow and should be reconciled against their relevant GL accounts; do not confuse them with COD remittance or the new 2190 customer-refund reimbursement.
3. **Direct-income mapping:** the direct-income controller calls a helper that credits customer AR 1130 rather than visibly crediting an income account.
4. **Non-atomic posting in some flows:** expense, direct income, depreciation, loan/equity and some delivery paths invoke GL posting asynchronously or catch posting errors after changing operational state. In these paths, GL and operational data can diverge.
5. **COGS source differences:** cost-layer allocations, legacy manufacturer cost snapshots, product `costPrice`, and percentage-estimated COGS all coexist.
6. **Profit distributions are estimates:** fixed 55% estimated COGS is not actual batch COGS or GL net income; retained earnings are recorded in the distribution model but not proven to post to 3300.
7. **Payable/receivable systems coexist:** operational `AccountPayable`/`AccountReceivable`, accounting-party journals, supplier settlements and legacy distributor settlements require explicit reconciliation.
8. **VAT treatment varies by pathway:** output VAT requires effective seller VAT registration and an explicit rate, while input VAT requires verified supplier evidence and VAT registration at acquisition. Legacy costs without this snapshot remain gross cost; reconcile historical VAT journals before external filing.
9. **Period-close governance:** monthly close submissions now require a versioned checklist with evidence references and separate preparer/reviewer accounts; approval/rejection/reopen events and snapshots are append-only application records and audit-outbox writes. References are not uploaded or independently verified documents, and this does not establish source reconciliation, professional approval, or a reproducible signed close pack.

## 15. Recommended guardrails for an accounting enhancement

These guardrails apply to the existing and future accounting work:

- Define one authoritative source for posted revenue, delivery revenue, VAT, COGS, logistics, operating expense and cash movement; build dashboards from that source or clearly label estimates.
- Keep order customer delivery charge, NCM's actual fee, distributor's delivery compensation, and manufacturer-to-distributor freight as separate amounts and separate business events.
- Use delivered/order cost allocations from production layers for COGS; capitalize only costs intentionally classified as product cost. Keep outbound/customer and manufacturer-to-distributor logistics as overhead if that remains the chosen policy.
- Record production batch cost inputs with an explicit classification (capitalizable product cost vs overhead), total amount/unit basis, and denominator (accepted good units); preserve source documents and the resulting unit-cost snapshot.
- Keep COD receivable ownership tied to the entity that actually collects/remits it (NCM versus distributor); don't infer the collector from payment method alone.
- Make the operational state change, treasury movement, GL posting and settlement record atomic where feasible. Otherwise, return an explicit posting failure and provide a reconciliation/retry path.
- Preserve idempotency keys for delivery, return, settlement, refund, expense, depreciation, share and loan postings; avoid posting the same source event through both legacy and new pathways.
- Reconcile party-level balances and operational cash/payables/receivables against GL control accounts, including exceptions and unmatched source records.
- Treat retained earnings as a period-close process based on approved GL balances, not as a residual dashboard value or fixed-percentage estimate.

## 16. Source map

- Core posting engine and chart of accounts: [accountingPostingEngine.js](./backend/services/accountingPostingEngine.js)
- Dashboard product costing: [financialDashboardCosting.js](./backend/services/financialDashboardCosting.js)
- Checkout, order total and delivery fee lock: [orderController.js](./backend/controllers/orderController.js)
- Shipping tiers and route overrides: [shippingRateService.js](./backend/services/shippingRateService.js)
- Production approval and completion: [manufacturerProductionController.js](./backend/controllers/manufacturerProductionController.js)
- Inventory ledger and cost layers: [inventoryLedgerService.js](./backend/services/inventoryLedgerService.js)
- Manufacturer settlement summary: [manufacturerSettlementService.js](./backend/services/manufacturerSettlementService.js)
- Distributor statement and settlement request: [distributorFinanceService.js](./backend/services/distributorFinanceService.js)
- Distributor rate cards: [distributorRateCardService.js](./backend/services/distributorRateCardService.js)
- NCM delivery state and accounting call: [deliveryService.js](./backend/services/deliveryService.js)
- Distributor self-delivery state and accounting call: [distributorSelfDeliveryService.js](./backend/services/distributorSelfDeliveryService.js)
- Distributor COD remittance, cash position, and refund-payable payout: [distributorCashSettlementService.js](./backend/services/distributorCashSettlementService.js)
- Distributor-submitted customer-refund evidence and Admin review: [distributorReturnRefundService.js](./backend/services/distributorReturnRefundService.js)
- NCM remittance and delivery settlement controller: [deliveryController.js](./backend/controllers/deliveryController.js)
- Expense and direct-income workflows: [expenseController.js](./backend/controllers/expenseController.js)
- Finance analytics, expenses, depreciation, loans, equity and profit distributions: [financialController.js](./backend/controllers/financialController.js)
- Treasury and cash movement controller: [treasuryAccountingController.js](./backend/controllers/treasuryAccountingController.js)
- Finance endpoints and permissions: [financialRoute.js](./backend/routes/financialRoute.js)
- GL endpoints and permissions: [accountingRoute.js](./backend/routes/accountingRoute.js)
- Financial and accounting models: [schema.prisma](./backend/prisma/schema.prisma)
