# Distributor Store and Commission Implementation Plan

## Implementation Status

Iterations 1 and 2 are implemented in the repository:

- Prisma rate cards include `commissionBasis`;
- earning rows snapshot commission basis, eligible amount, COGS, and rate;
- the Admin API accepts and validates `NET_SALES` or `GROSS_PROFIT`;
- the Admin distributor profile exposes all existing fixed/service compensation fields
  and the commission basis;
- delivery and counter-sale earnings add commission to delivery/service pay;
- gross-profit commission is floored at zero;
- focused earning tests pass.
- accepted distributor returns can create source-linked commission reversals;
- commission reversal credit notes, journals, and snapshots preserve the original
  earning basis and rate;
- monthly statements expose commission basis, eligible amount, COGS, rate, reversal,
  payable, VAT, and compensation components separately;
- CSV exports include commission and reversal fields.
- Iteration 3 adds distributor store code, initial and maximum stock limits, and
  settlement cycle fields;
- Admin profile updates validate and audit store operational controls;
- stock transfer request and approval paths block transfers that would exceed a
  configured maximum store stock limit.
- Iteration 4 adds an optional refundable deposit lifecycle:
  `NOT_REQUIRED`, `PENDING`, `HELD`, `REFUND_PENDING`, `REFUNDED`, and `REJECTED`;
- held deposits post to the 2191 distributor security-deposit liability;
- refunds require treasury, transfer-reference, and evidence; partial refund
  remaining balance is preserved.
- Iteration 5 adds evidence-based growth recommendations for stock limits and territory;
- stock-limit and territory approvals require Admin review and never mutate automatically;
- growth eligibility uses successful delivery, return, rating, remittance, discrepancy,
  and stock-use thresholds.
- Iteration 6 exposes an evidence-backed COD reconciliation report with gross COD,
  customer collections, pending/verified/rejected remittances, treasury receipts,
  open receivable, and reconciliation status.
- Iteration 7 corrected integration consistency: commission is additive in distributor
  statements, commission reversals reduce commission totals, and commission expense
  posts to dedicated account 6460 separately from delivery or fixed service expense.
- Iteration 8 adds Admin actions to request a refundable deposit, record its receipt,
  and record partial or full refunds. Receipt/refund images now upload privately in
  the authorized hold/refund request, are removed if accounting fails, and are served
  through an Admin-authorized short-lived download URL.
- Iteration 9 adds monthly distributor salary plans. Closed-month earnings prorate by
  effective-date overlap and create the salary payable, expense journal, and payable
  document in one transaction. Salary earnings are included in statements and
  settlement document selection.
- Iteration 10 makes new delivery and counter-sale commission calculations prefer
  the accepted checkout pricing snapshot, which includes checkout discounts and
  adjustments, and resolves output VAT at the sale tax point before applying the
  commission basis. New earning snapshots retain the pricing source, net-sales base,
  COGS, and sales VAT rate. Orders without a valid pricing snapshot continue using
  explicit legacy fields and are labeled as such; historical earnings are unchanged.
- Iteration 11 adds Admin damage/loss adjudication for eligible distributor
  inventory discrepancies. Company compensation posts a company payable;
  distributor liability posts a distributor receivable. Evidence, rationale,
  reviewer, journal, and accounting document are retained, with no automatic
  earnings/deposit offset.
- Iteration 12 values gross-profit commission from the exact consumed fulfillment
  cost-layer allocations, including nonrecoverable input VAT where supported.
  New earnings snapshot their COGS source, and gross-profit accrual fails closed
  when delivered-unit COGS cannot be audited.
- New rate cards use `GROSS_PROFIT`; active legacy `NET_PROFIT` cards are migrated
  to the same sales-less-COGS meaning. Existing earning snapshots are not rewritten.
- Iteration 13 adds persisted partial-delivery attempts with delivered SKU
  quantities, attempt-level sale/COD/freight allocations, idempotent inventory
  consumption, separate invoices, and commission earnings. COD OTP challenges
  are bound to the selected quantities; failed OTP attempts persist without
  committing fulfillment changes.
- Iteration 14 expands the read-only historical earning report to detect missing
  earnings for completed self-delivery assignments, missing per-attempt
  earnings, missing attempt history on legacy partial assignments, incomplete
  commission snapshots, and mismatched payable/journal links.
- Distributor settlement cash availability and COD reconciliation use
  source-linked accounting allocations. A payment against a hub-sale receivable
  no longer reduces the COD cash-held balance or appears as a COD treasury receipt.
- Unsold distributor returns remain platform-owned: collected stock moves through
  transit into a return-receipt quarantine location, and damaged or missing units
  create discrepancies for review rather than silently restoring sellable stock.

The following work is still open and is not implied complete by the iterations above:

- validate pricing and COGS across every direct-sale, counter-sale, phone-delivery,
  return, legacy-stock, and discount-allocation variant; direct legacy sales fail
  closed without auditable COGS, but the full historical scenario matrix remains
  to be verified;
- extend source-completeness reconciliation beyond delivered self-delivery
  assignments and attempts to other earning sources where their eligibility can
  be established without guessing historical rates or costs;
- preserve the read-only historical report boundary: missing snapshot values are
  not reconstructed into posted earnings, and financial corrections remain
  separate approved accounting documents;
- run migration and database integration tests against an isolated authorized test
  database, and exercise the workflows in a browser with authenticated test users.

## 1. Goal

Allow an approved distributor that already operates a physical store to:

- receive platform-owned stock for custody and fulfillment;
- fulfill, self-deliver, or hand off assigned customer orders;
- record direct counter sales;
- receive configurable compensation after successful delivery or sale;
- receive weekly or monthly settlements;
- use an optional, refundable security deposit later.

The platform remains the inventory owner. The distributor is a service partner and
inventory custodian. This plan does not create distributor-owned inventory or a
wholesale purchase.

## 2. Approved Business Decisions

1. A distributor can cover only provinces, districts, and NCM branches that pass
   server-side validation.
2. Stock enters the store only through an approved `StockTransfer` and confirmed
   `TRANSFER_RECEIPT`.
3. Assigned customer inventory remains platform-owned and is reserved at the
   distributor location.
4. Commission is calculated only for successfully delivered quantities or
   accepted counter-sale quantities.
5. The admin chooses one commission basis per effective-dated rate card:
   `NET_SALES` or `GROSS_PROFIT`.
6. Commission excludes delivery charges and tax. Refunds and accepted returns
   reverse or reduce the eligible commission.
7. The deposit is deferred to a later rollout.
8. Loss and damage claims are decided case-by-case by Admin using evidence. Approved
   company compensation and approved distributor liability may create separate
   accounting documents; neither may be automatically offset against earnings or
   deposits. A recovery requires a separate, explicit settlement.
9. Commission is an additional earning mode. Existing distributor service
   payments remain supported and must not be replaced by commission:
   - pay per delivered delivery;
   - pay per successfully delivered product unit for store/stock transfer work;
   - counter-sale charge;
   - NCM transfer charge;
   - return/exchange logistics charge;
   - monthly delivery bonus.

## 2.1 Existing and New Compensation Types

The system must support any combination of the following:

| Compensation type | Trigger | Existing field or earning |
|---|---|---|
| Delivery pay | Successful self-delivery | `deliveryCharge` |
| Store dispatch pay | Successful delivered product unit | `stockTransferCharge` |
| Counter-sale pay | Accepted walk-in/store sale | `counterSaleCharge` |
| NCM transfer pay | Assigned NCM-transfer service | `ncmTransferCharge` |
| Return service pay | Distributor receives and inspects an online-store return from a self-delivered order | `returnCharge`; excludes hub-sale and NCM returns |
| Exchange logistics pay | Accepted exchange logistics service | shipping settlement rate |
| Sales commission | Successful sale or delivery | `NET_SALES` or `GROSS_PROFIT` commission |
| Monthly bonus | Closed monthly delivery target | `DistributorBonusPlan` |

Current implementation note: the legacy `ncmTransferCharge` rate-card field
mirrors `stockTransferCharge` for compatibility. Successful NCM deliveries earn
the same per-unit stock-transfer compensation as other delivery channels; NCM
carrier freight is accounted for separately and is not an additional distributor
earning.

These are additive components. For example:

```text
gross payable =
  delivery pay
  + store dispatch pay
  + sales commission
  + approved bonus
  + approved counter-sale/NCM/return service charge

net payable =
  gross payable
  - accepted return/refund reversals
  - COD or remittance adjustments
  - approved settlement deductions
```

Do not continue the legacy behavior that calculates commission as a deduction
from `deliveryCharge`. Commission must be a separate `commissionAmount`, with
its own eligible sales/profit base and snapshot.

An approved rate card must allow Admin to configure each component independently:

- fixed or per-delivery pay;
- per-product-unit store dispatch pay;
- counter-sale charge;
- NCM transfer charge;
- return/exchange logistics charge;
- sales commission basis and percentage;
- bonus plan separately by distributor.

## 3. Commission Model

### 3.1 Commission bases

`NET_SALES`

```text
eligible base =
  product sales amount
  - item-level discounts
  - accepted refund or return amount

commission = eligible base * configured rate percentage
```

The base is product revenue excluding tax and delivery charges.

`GROSS_PROFIT`

```text
eligible base =
  NET_SALES
  - delivered quantity COGS

commission = max(0, eligible base) * configured rate percentage
```

The COGS value must come from the accepted inventory cost layer or documented
admin COGS snapshot used for the order. Recoverable VAT is excluded from COGS;
nonrecoverable VAT is included where the existing cost-layer policy supports it.
Gross profit excludes operating overhead and other period expenses.

`GROSS_PROFIT` must never yield a negative commission:

```text
commission = max(0, grossProfit) * rate / 100
```

### 3.2 Recommended pilot limits

The default may remain 0% until an approved rate card is configured. Do not seed
an undisclosed production rate.

Suggested starting configuration:

| Basis | Starting range | Purpose |
|---|---:|---|
| `NET_SALES` | 5-7% | Simple, predictable, easy for distributors to understand |
| `GROSS_PROFIT` | 15-25% of gross profit | Used when COGS or sales margin differs materially by product |

The admin must be able to configure these in the Admin Hub for:

- a distributor-wide default;
- an individual distributor;
- optionally one product or product family.

The existing product-specific and distributor-specific effective-dated rate-card
behavior should remain the precedence mechanism.

## 4. Settlement Rules

For a successful delivery or counter sale, create an immutable earning containing:

- distributor ID;
- order or counter-sale source ID;
- assignment or source line IDs;
- successful quantity;
- delivery pay;
- per-product store dispatch pay;
- counter-sale, NCM, or return service charge;
- net sales base;
- COGS base;
- commission basis;
- commission rate;
- commission amount;
- delivery/self-fulfillment charge;
- return/refund reversal amount;
- bonus or incentive amount;
- VAT snapshot;
- total payable amount;
- effective rate-card ID;
- accounting document and journal references;
- idempotency key.

Partial deliveries earn commission only for delivered quantities. Undelivered
quantities earn nothing until they are successfully delivered. Cancellations
leave no commission earning.

When a return or refund is accepted, create a linked commission reversal. Reversal
must use the original earning snapshot and source evidence, not recalculate the
commission from a later rate card.

A weekly settlement cycle should include:

1. newly delivered and accepted counter-sale earnings;
2. approved bonus earnings;
3. accepted return/reversal entries;
4. COD remittance and carrier fee reconciliation;
5. pending cash evidence;
6. AP/AR offset or cash payout.

No payout should be available for a failed or ambiguous delivery state.

## 5. Security Deposit

Do not add mandatory deposits to the MVP. A later deposit model should use:

- a refundable deposit liability, not platform revenue;
- a minimum approved stock limit before a deposit is required;
- a distributor-specific deposit amount;
- bank or treasury evidence;
- deposit status: `NOT_REQUIRED`, `PENDING`, `HELD`, `REFUND_PENDING`, or
  `REFUNDED`;
- approved deductions only for unpaid remittances or evidence-backed losses;
- a settlement-linked refund, never a direct arbitrary account reduction.

The initial rollout should be deposit-free with low stock limits and performance
monitoring.

## 6. Store and Stock Controls

Add an admin-operated store profile with:

- approved province and district coverage;
- approved NCM branch coverage;
- optional store code;
- initial and maximum stock limits;
- active/discontinued status;
- monthly sales and delivery quality metrics;
- settlement cycle and settlement account;
- deposit status and deposit amount after phase 2.

No stock-limit increase or opening of a new territory should occur in the client
workflow. Both require admin approval.

## 7. Schema Changes

Add to `DistributorDeliveryChargeNegotiation`:

```text
commissionBasis String
  // NET_SALES | GROSS_PROFIT
  // Default NET_SALES
```

Store a commission basis snapshot on `DistributorServiceEarning`:

```text
commissionBasis       String
commissionEligibleAmount Decimal
costAmount            Decimal
commissionRateSnapshot Decimal
```

Keep existing Decimal precision, effective dates, status, audit, and immutable
version behavior. Do not reuse `commissionAmount` for a different meaning.

If a legacy row has no commission basis, it defaults to `NET_SALES` only in a
read/compatibility adapter. New and revised rows must require an explicit basis.

Later optional deposit fields belong in a dedicated deposit model or lifecycle
model, not on `Distributor` with free-form status fields. Keep phase 1 schema
changes independent of the deposit implementation.

## 8. Backend Implementation

### 8.1 Rate-card API

Extend:

- `POST /api/admin/distributor-rates`
- `PUT /api/admin/distributor-rates/:id`
- `GET /api/admin/distributor-rates`
- distributor rate lookup

Required admin fields:

- `deliveryCharge`;
- `stockTransferCharge`;
- `counterSaleCharge`;
- `ncmTransferCharge`;
- `returnCharge`;
- `commissionBasis`
- `commissionRate`
- effective start/end
- distributor ID
- optional product ID
- optional notes

Validation:

- reject unknown basis values;
- require rate from 0 through 100;
- disallow a new card from starting before the prior card;
- preserve immutable old versions;
- require an admin role and `distributor:admin_review`;
- run all changes through the existing audit and transaction patterns.

### 8.2 Commission calculation

Add a shared service that resolves:

1. active effective-dated rate card;
2. order and assignment successful quantities;
3. net product amount after discounts and accepted returns;
4. line or order COGS for `GROSS_PROFIT`;
5. commission amount;
6. linked earning idempotency key.

The calculation must be shared by:

- self-delivery completion;
- NCM successful-delivery handling;
- direct counter sale;
- reconciliation/backfill;
- return/refund reversal.

Do not calculate or record commission inside the React portal.

### 8.3 Accounting

Use the existing `AccountingParty(DISTRIBUTOR)`, `AccountingDocument`,
`JournalEntry`, `DistributorBalanceSettlement`, and `DistributorCashEvent`
foundation. The implementation must not create parallel distributor ledgers.
Legacy `AccountPayable` and `AccountReceivable` records may remain compatibility
projections until their existing cutover is complete.

#### Distributor payable

Create a payable when a qualifying earning is recognized:

```text
Debit: distributor service/commission expense
Credit: DISTRIBUTOR_PAYABLE
```

Create one or more payable accounting documents by source component:

- delivery pay;
- per-product store dispatch pay;
- commission;
- counter-sale charge;
- NCM transfer charge;
- approved return/exchange logistics charge;
- monthly bonus.

A service earning may use multiple service expense mapping keys, but it must
create only one authoritative payable balance for the combined earning. Do not
create extra general-ledger entries for report totals.

Recognition triggers:

- self-delivery or confirmed customer delivery;
- accepted completed counter sale;
- accepted stock-dispatch compensation for successfully delivered units;
- accepted NCM or return/exchange service;
- closed monthly bonus period.

Never recognize commission or delivery pay from an order merely being packed,
reserved, shipped, or pending delivery.

#### Distributor receivable

Create a `DISTRIBUTOR_COD_SALE` receivable for COD cash collected on the company's
behalf and a `DISTRIBUTOR_HUB_SALE` receivable for the company's net amount due from
a recorded counter sale. Both represent distributor balances owed to the company,
not distributor-owned stock or revenue. Accepted hub-sale returns create a linked
credit note against the distributor's receivable.

Record customer collection only from evidence-backed customer cash collection:

- customer collection event;
- OTP or accepted payment evidence;
- delivery/manifest source;
- order and payable/receivable document links.

A receivable must not be inferred from delivery status alone unless the existing
delivery policy already defines the COD collection as verified.

#### COD flow

```text
Customer pays distributor:
Debit: distributor COD receivable
Credit: COD/amount owed recognition

Distributor remits to company:
Debit: bank/cash
Credit: distributor COD receivable
```

COD clearing must preserve gross COD, carrier or service fee, and net remittance
as separate values. Do not net fees into the gross COD receivable.

For each COD settlement:

1. reject mismatched or pending evidence;
2. require an active NPR treasury account;
3. require the transfer reference and actual received amount;
4. allocate remittance to open distributor COD documents;
5. create a `CashTransaction` linked to the treasury account;
6. create a `DistributorCashEvent`;
7. create a balancing journal and settlement record;
8. use one idempotency key for replay safety.

#### Unified net settlement

The existing unified settlement supports both directions:

- `COMPANY_COLLECTS`: customer COD or other verified distributor receivable;
- `COMPANY_PAYS`: distributor payables for delivery, commission, store dispatch,
  return/exchange service, and bonuses;
- `OFFSET_ONLY`: both receivable and payable exist and an approved set-off clears
  them together.

Before posting:

- block pending COD remittance review;
- block pending settlement requests;
- block outstanding legacy logistics payables that are not yet ledgered;
- calculate receivable and payable separately;
- calculate net balance;
- reject cash above the applicable net balance;
- require verified customer-collection evidence for COD amounts; hub-sale
  receivables do not require customer tender evidence;
- allocate receipts to their accounting documents so COD and hub-sale balances
  remain distinguishable in statements and reconciliation;
- require a set-off agreement and confirmation for any offset.

Settle in the following order:

```text
1. approved offset of receivable and payable;
2. cash collection or payout for the remaining net balance;
3. allocation to open accounting documents;
4. treasury and journal update;
5. settlement, cash event, audit, and notification.
```

The netting journal must use:

- `DISTRIBUTOR_PAYABLE` for payable reduction;
- `DISTRIBUTOR_COD_RECEIVABLE` for receivable reduction;
- bank/cash for actual movement;
- no offset entry that changes platform revenue or expense.

#### Reversals

Accepted returns, refunds, cancellations, or reversals must not alter a prior
rate card retroactively.

For a commission reversal:

1. locate the original earning and its basis/rate snapshot;
2. calculate the exact reversal from the original earning;
3. create one linked credit note or correction earning;
4. debit `DISTRIBUTOR_PAYABLE`;
5. credit or reverse the original distributor expense mapping;
6. allocate against open payable documents before cash settlement;
7. use a source-linked idempotency key.

For a COD refund paid to the customer:

- reduce or clear the customer's receivable/refund payable as applicable;
- create the distributor refund reimbursement or payable only from approved
  reimbursement rules;
- link the refund to the original order and COD document;
- do not create duplicate payable if an existing earning reversal already handles
  the event.

For an exchange or price difference:

- distinguish distributor COD collection, company receivable, and distributor
  payable;
- preserve the existing source-specific settlement type;
- post no journal until the exchange is approved and financially recognized.

#### Payout controls

Company payment to a distributor requires:

- an open payable balance;
- actual cash/bank movement evidence;
- an active mapped treasury account;
- sufficient treasury funds;
- exact or supported partial allocation;
- transfer/reference evidence;
- admin authorization;
- no active unresolved settlement request unless that request is the source.

Partial payments must allocate to open documents by the existing `dueDate`,
`issueDate`, and `createdAt` order. The payable document must retain remaining
amount and source links.

#### Receivable controls

Company collection from a distributor requires:

- verified customer COD cash collection;
- receivable documents linked to distributor COD sales;
- evidence that funds are not already remitted or pending;
- an active treasury account;
- matching actual transfer amount;
- allocation to open COD documents.

The system must fail closed if collection evidence is ambiguous or duplicate.

#### Snapshot and audit requirements

Every earning or reversal must retain:

- net sales amount;
- COGS amount;
- commission basis;
- commission rate;
- commission eligible amount;
- all fixed/per-unit service charges;
- total payable amount;
- rate-card ID;
- order/assignment/source IDs;
- effective date;
- journal and accounting-document IDs;
- VAT treatment;
- idempotency key.

Every settlement must retain:

- open receivable/payable snapshot;
- direction;
- receivable applied;
- payable applied;
- offset amount;
- cash amount;
- treasury account;
- transfer reference;
- set-off agreement and authority;
- journal and cash transaction IDs;
- posting user and time.

## 9. Admin Hub Changes

Extend distributor detail/rate management with a Compensation section containing:

- pay per successful delivery;
- store dispatch pay per successfully delivered product unit;
- counter-sale charge;
- NCM transfer charge;
- return logistics charge;
- exchange logistics charge where applicable;
- commission basis selector: Net Sales or Gross Profit;
- commission percentage input;
- effective date;
- end date;
- optional product override;
- preview using a sample sales amount;
- active and historical rate list;
- audit/revision history;
- settlement preview and payout balance.

The UI must clearly show the formula and explain that delivery charges and tax
are excluded.

If an existing admin page already displays distributor rates, extend that page
instead of creating a separate disconnected configuration screen.

## 10. Distributor Portal Changes

Add or extend existing distributor screens:

- store coverage and stock limits;
- stock transfer receipt;
- assigned order fulfillment;
- counter-sale entry;
- COD collection and remittance;
- earning breakdown:
  - sales base;
  - COGS base for gross-profit mode;
  - commission rate;
  - commission amount;
  - reversals;
  - settlement status;
- monthly statement and CSV export.

The distributor sees only its own party data and never internal COGS unless the
approved gross-profit compensation agreement explicitly requires disclosure.

## 11. Store Onboarding

The initial workflow should be:

1. applicant registers as `DISTRIBUTOR`;
2. admin validates store, phone, address, province, district, and coverage;
3. admin approves the profile and commission rate card;
4. admin sets initial stock limit and settlement cycle;
5. admin requests or dispatches an approved initial stock transfer;
6. distributor confirms physical receipt;
7. distributor is eligible for assigned orders;
8. performance affects future stock limits and territory expansion.

No deposit or upfront payment is required in phase 1.

## 12. Test Plan

Add focused unit and integration tests for:

- existing delivery pay accrual remains separate from commission;
- per-product store dispatch pay accrues only for successful units;
- counter-sale charge accrual remains separate;
- NCM transfer charge accrual remains separate;
- return logistics charge remains separate;
- bonus earning remains separate;
- compensation components remain additive in settlement totals;
- distributor payable and expense are posted once and remain idempotent;
- COD receivable is created only from verified collection evidence;
- COD remittance clears receivable documents and creates the correct cash movement;
- company payout clears payable documents and updates the treasury account;
- approved offset clears receivable and payable without creating bank movement;
- net settlement rejects cash above the applicable balance;
- net settlement rejects pending remittance or unresolved legacy payables;
- set-off requires an agreement and two-sided authority;
- return/reversal posts against the original earning snapshot;
- partial payout allocations preserve remaining payable document balances;
- settlement replay produces no duplicate journal, cash event, or allocation;
- net-sales commission;
- gross-profit commission;
- zero commission when profit is negative;
- percentage rounding to two decimals;
- product and distributor rate-card precedence;
- effective date boundaries;
- immutable rate-card revision;
- partial delivery commission;
- cancellation earning exclusion;
- idempotent replay;
- return/refund reversal;
- counter-sale earning;
- COD settlement offset;
- legacy row default behavior;
- no payout for failed or ambiguous delivery;
- unauthorized admin/distributor API access;
- distributor cannot modify its own commission basis or rate.

Update existing tests:

- `backend/tests/distributorServiceEarningService.test.js`
- `backend/tests/distributorSelfDeliveryAndFinance.test.js`
- `backend/tests/distributorUnifiedSettlement.test.js`
- `backend/tests/distributorBonusService.test.js`

Database integration tests require `RUN_DATABASE_INTEGRATION_TESTS=1` against an
isolated test database.

## 13. Implementation Phases

### Phase 1: Commission calculation foundation

- add commission basis to effective-dated rate cards;
- update the rate-card API and admin UI;
- add earning basis and eligible amount snapshots;
- implement net-sales and gross-profit calculation;
- preserve existing delivery compensation behavior;
- add unit tests and accounting snapshots.

### Phase 2: Settlement and reversal completion

- complete successful delivery earning accrual;
- add partial-quantity accrual;
- add accepted return/refund reversal;
- add COD remittance and settlement reporting;
- add distributor statement breakdown.

### Phase 3: Physical store operations

- configure store territory coverage;
- set initial and maximum stock limits;
- improve stock receipt checks;
- add direct counter sales;
- add sales, delivery, and remittance dashboards.

### Phase 4: Deposits and growth controls

- add refundable deposit liability and evidence;
- add stock-limit tiers;
- add performance-based territory expansion;
- add quality/damage/remittance adjustments.

## 14. Definition of Done

The implementation is complete when:

- distributor receivable and payable balances reconcile to accounting documents;
- gross COD, fees, and net remittance remain separate and auditable;
- company collection and distributor payout require treasury evidence;
- set-off between receivable and payable requires explicit authorization;
- no settlement double-posts journals, cash, allocations, or cash events;
- every earning and reversal links to a journal, document, source, and rate card;
- return and refund reversals cannot alter the original earning snapshot;
- pending and ambiguous cash states fail closed;
- existing delivery pay, store dispatch pay, counter-sale charge, NCM transfer,
  return logistics, and monthly bonus remain independently configurable;
- settlement totals show each compensation component separately and in aggregate;
- commission is never wrongly treated as a discount against delivery pay;
- the admin can configure `NET_SALES` or `GROSS_PROFIT` by effective-dated card;
- commission is not deducted incorrectly from delivery compensation;
- commission snapshots cannot change after the earning is created;
- successful delivery or counter sale creates one idempotent earning;
- return/refund creates a linked reversal;
- settlement reports show payable and receivable balances separately;
- an audit trail connects earning, journal, document, source order, and rate card;
- partial delivery and negative-profit edge cases pass tests;
- no deposit is required for phase-1 registration;
- migration and existing Prisma data remain compatible.
