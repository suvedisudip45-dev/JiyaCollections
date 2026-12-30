# Architecture and Backend Reference

## Runtime configuration and portal security

The backend reads exact browser origins from `CORS_ALLOWED_ORIGINS` and also accepts configured portal URLs from `ACCEPTED_URL`, `ADMIN_URL`, `FRONTEND_URL`, `MANUFACTURER_URL`, and `MARKETING_URL`. Values are canonicalized to origin-only HTTPS/HTTP URLs, so trailing slashes and default ports do not cause intermittent mismatches. Configure the exact deployed origins separately for local, staging, and production environments. Each portal requires `VITE_BACKEND_URL` at Vite startup/build and production builds require HTTPS. The backend URL is public client configuration, not a secret. Customer Google login/registration uses Google Identity Services' authorization-code popup with sign-in and People API read scopes requested together. Set the same web client ID as `VITE_GOOGLE_CLIENT_ID` in the storefront and `GOOGLE_CLIENT_ID` in the backend; store `GOOGLE_CLIENT_SECRET` only in the backend environment/secret manager. Configure each storefront origin as an authorized JavaScript origin and redirect URI in Google Cloud. Enable People API and add `user.phonenumbers.read` and `user.gender.read` to the consent configuration. While the OAuth consent screen is in Testing, add each developer/test account under its Test users list; production access to sensitive scopes requires completing Google's app verification. The browser sends the one-time authorization code to the backend, which verifies the allowed origin and popup request header, exchanges the code using the server-only secret, verifies the ID token, and reads profile details using the temporary access token. Missing or unshared values go to manual registration; Google tokens are not stored.

Portal API authorization uses the existing session-aware JWT, workspace context, and RBAC middleware. Browser-shipped shared-secret request signing was removed because `VITE_` values are embedded in public bundles and cannot act as confidential credentials. Passwords submitted to the login endpoint use the server-public-key envelope; the matching private key remains backend-only in `PASSWORD_ENCRYPTION_PRIVATE_KEY` or its protected file path. Continue to require HTTPS and enforce authentication/authorization on protected routes.

Application-level PII encryption uses AES-256-GCM through Prisma for mapped
identity/contact fields, customer and portal profiles, OTP and notification
destinations, authentication identifiers, return/exchange/accounting snapshots,
delivery recipients, and selected JSON snapshots. Prisma reads decrypt these
values; exact lookups use separate HMAC blind indexes. Production startup
requires `PII_ENCRYPTION_ENABLED=true` and valid key configuration. Apply the
identity-field migration first and validate/backfill existing records in
isolated staging before deployment. Raw SQL bypasses middleware and requires
explicit handling; external messaging providers receive decrypted
destinations. Encryption keys must be stable backend secret-manager values,
never available to any Vite portal. Database, storage, and backup encryption
remain separate requirements.

## 1. System Architecture

The application is structured as a distributed e-commerce platform with a central API server and multiple portal clients:

```text
Customer storefront (frontend/)        Admin portal (admin/)       Manufacturer portal (manufacturer/)
        |                                      |                                 |
        |-- HTTP REST requests ---------------->|-------------------------------|
                                                    |
                                            Node.js + Express backend (backend/)
                                                    |
                                      MySQL database via Prisma ORM
                                                    |
                                Cloudinary / NCM / separate notification worker
```

### Core runtime flow

1. The client application authenticates via the backend and stores tokens in local storage.
2. A frontend calls backend routes under `/api/*`.
3. The backend validates JWTs, resolves RBAC permissions, and executes business services.
4. Prisma queries and writes are performed against MySQL.
5. Domain services coordinate side effects such as order assignment, delivery handoff, manufacturer inventory updates, or marketing-card redemption.

The API exposes `/health/live` for process liveness and `/health/ready` for
startup/database readiness. The readiness response also reports the derived
stock projection state: product-list reads do not trigger a catalog-wide
synchronization, startup reconciliation runs in bounded pages after the listener
starts, and the distributor inventory ledger remains authoritative for checkout.
A failed projection sync is logged and reported as degraded without falsely
marking the database unavailable. Health responses expose only coarse readiness,
not resource or dependency diagnostics.

Public external-monitor targets are `GET /api/health/uptime` (connection ping),
`GET /api/health/uptime/database` (selected database context),
`GET /api/health/uptime/products` (product-table read), and
`GET /api/health/uptime/inventory` (inventory-SKU table read). Each performs a
small read-only database check, returns `200` on success and `503` on failure,
and does not wait for stock projection or write heartbeat rows. Configure the
four URLs as separate UptimeRobot monitors. Periodic checks may prevent an
inactivity pause on some hosts, but cannot override a provider's sleep policy
or guarantee that application APIs will avoid cold-start delays.

The API emits a lightweight resource snapshot to its configured logs once per
minute: process-start ID, PID, Node version, uptime, RSS/heap, CPU, event-loop
delay, active requests, and Prisma pool open/busy/idle gauges when available.
This is diagnostic telemetry, not a public metrics endpoint; use the hosting
provider's metrics and logs for restart history, NPROC/thread limits, CPU
quotas, file-descriptor limits, and traffic/proxy errors. The source includes a
Railway health-check/restart configuration and a CommonJS entry wrapper for
cPanel Passenger, but repository files alone do not identify which environment
currently serves production. Confirm the configured startup file and inspect
provider logs before attributing intermittent 503 responses to either host.
SIGTERM/SIGINT stops new HTTP connections, lets in-flight requests and outbox
cycles finish, then closes Prisma and Redis within a bounded shutdown window.

The separate notification worker is monitored with
`npm run notifications:health` from `backend/`. This check reports enabled queue
consumer counts and depth, notification counts by channel/status, and the age
of the oldest queued notification; schedule it externally and alert on
backlog or unresolved `FAILED`, `DEAD_LETTERED`, and `UNKNOWN` states. It does
not retry ambiguous provider outcomes. Password-reset codes are random and
challenge-bound; driver production recovery remains explicitly gated.
`npm run ops:exceptions` reports locally tracked carrier/accounting exceptions
without exposing customer data; it cannot enumerate carrier-only NCM orders.
See the [Operations Runbook](docs/operations/operations-runbook.md) for owner,
reconciliation, and escalation expectations.

Orders retain an internal UUID primary key and a separate unique 15-character
`orderReference`. Customer/admin displays use the order reference, and new NCM
delivery submissions send that same value as the carrier vendor reference.

The in-app notification inbox is independent of the outbound SMS/email worker.
It stores recipient account and workspace role, lists the newest ten records
first with cursor pagination, and scopes read/count/update operations to both
values from authenticated context. Order placement, assignment, fulfillment,
and cancellation notify relevant customers, assigned workspaces or drivers, and
Admins where appropriate. Customer return/exchange notifications include the
final decision and an Admin request for additional customer evidence; request
receipt, pickup, carrier receipt, inspection, progress, and refund-completion
changes are not surfaced to customers. NCM order delivery is announced only after a `DELIVERED` status is
applied through a webhook or reconciliation; intermediate carrier statuses are
not customer notifications. Publishing a product stores one shared
announcement; customer feed requests merge it with personal notifications, and
per-customer read receipts are written when a customer opens an announcement or
marks all notifications as read. This avoids creating one notification row per
customer.
`portal_notifications:read` and
`portal_notifications:mark_read` are seeded for supported roles.

## 2. Backend Directory Layout

| Path | Purpose |
| --- | --- |
| `backend/server.js` | Starts Express, configures middleware, mounts route groups |
| `backend/config/` | DB, CORS, Cloudinary, JWT validation, environment config |
| `backend/controllers/` | HTTP request handlers for auth, products, orders, accounting, delivery, returns |
| `backend/routes/` | Router definitions grouped by domain |
| `backend/services/` | Domain logic, RBAC, token generation, delivery/NCM reconciliation, accounting engine |
| `backend/middleware/` | Authentication, sanitization, rate limiting, request-level RBAC |
| `backend/security/` | MFA policies and security-specific code |
| `backend/prisma/schema.prisma` | Canonical database schema |
| `backend/tests/` | Regression tests for order exchange, delivery automation, marketing-card security |
| `backend/notifications/` | Standalone notification worker documentation and setup |

## 3. API Routing Summary

The backend mounts the following major route groups in `backend/server.js`:

| Prefix | Domain |
| --- | --- |
| `/api/auth` | Login, refresh, MFA, OTP, password recovery, logout, authenticated profile-image upload |
| `/api/admin/access` | Access management and RBAC control |
| `/api/admin/accounting` | Permission-protected stock-transfer reconciliation JSON/CSV reader; bounded page, read-only source snapshot |
| `/api/admin-goods` | Admin Hub purchases, Treasury supplier payments/payables, goods receipt, and VAT invoice review |
| `/api/stock-transfers/admin` | Admin review and Admin Hub-to-distributor custody dispatch using local logistics or NCM |
| `/api/admin/inventory-ledger` | Admin inventory-ledger reads, ledger/balance reconciliation, read-only catalog projection reconciliation, and legacy manufacturer/factory stock comparison |
| `/api/admin/product-analytics` | Admin product sales, revenue, return, location, and timeline analytics |
| `/api/admin/discount-analytics` | Admin discount totals and customer/order-level classification analytics |
| `/api/admin/manufacturer-locations` | Province/district coverage for manufacturers used in local pricing |
| `/api/admin/location-discounts` | Dynamic product discounts by province/district and admin overrides |
| `/api/lookups` | Public Nepal province, district, active NCM branch, and covered-area lookups |
| `/api/admin/gifts` | Gift catalog/rules, Admin purchase/VAT/stock/write-off, custody transfers, distributor allocations, and Admin exception review |
| `/api/admin/distributors` | Distributor administration, per-distributor Finance records, paginated settlement-position summaries, and audited distributor stock-return authorization |
| `/api/distributor/gifts` | Distributor gift-stock inbox, allocation decisions, order options, and return/loss recording |
| `/api/distributor` | Distributor direct orders, ledger-backed inventory reads, transfers, delivery, finance, workspace profile, and order-bound warehouse scans |
| `/api/notifications` | Notification service endpoints |
| `/api/portal-notifications` | RBAC-protected, account/role-scoped inbox for Customer, Admin, Manufacturer, Distributor, Driver, and Marketing Partner workspaces; paginated listing, unread count, mark-one-read, and mark-all-read |
| `/api/user` | User profile / account management |
| `/api/product` | Product creation, listing, publish toggles, stock adjustments |
| `/api/storefront-collections` | Public published-collection directory/detail and permission-protected Admin collection management; card/banner images upload to Cloudinary through a secure JPG/PNG/WebP endpoint (10 MB max) that validates MIME type, extension, file signature, and decoded image content; product memberships are managed through the existing product create/update endpoints |
| `/api/cart` | Cart add/update/remove flows |
| `/api/order` | Orders, admin order lookup, customer order reads, admin create order |
| `/api/order/admin/control/:orderId` | Permission-protected Admin order detail with bounded split-shipment, carrier, cash/accounting, and audit history; price adjustments are locked after any payment or handoff; `POST /:orderId/bank-payment` records an Admin-verified bank/QR installment for an online storefront order, capped at its outstanding balance; `POST /:orderId/cod-receipt` records receipt of the remaining COD into a selected Treasury account. Each receipt posts atomically as a customer advance. COD is reduced for self-delivery and NCM; a booked NCM waybill is updated and verified only before out-for-delivery, with uncertain outcomes requiring reconciliation. Routes require `order:control`, `finance:receivable_collect`, and `finance:treasury_read` |
| `/api/order-assignment/admin/control` | Permission-protected Admin failed-order assignment override; reasoned and ledger-reserved |
| `/api/returns` | Customer return/exchange requests with required image evidence, customer evidence follow-up, Admin evidence review and case workflows; Admin supplier-credit reconciliation, eligible later-bill lookup, and audited credit application |
| `/api/shipping` | Shipping config and dynamic rate calculation; checkout quotes return the stock-eligible probable distributor and fail rather than invent a generic rate when no shipping origin can be resolved |
| `/api/customer` | Customer-level operational features |
| `/api/finance` | Finance domain endpoints |
| `/api/accounting` | Accounting, journals, fiscal periods, COA, and independent maker-checker approval requests/reviews |
| `/api/manufacturer` | Manufacturer management |
| `/api/manufacturer-inventory` | Manufacturer stock and inventory adjustments |
| `/api/assignment` and `/api/order-assignment` | Assignment flow |
| `/api/delivery` and `/api/delivery-job` | Delivery lifecycle, NCM webhooks, settlements |
| `/api/marketing-cards` | Marketing card lifecycle, partner/customer operations, Own Store campaigns, Admin product-to-campaign preferences, and distributor pre-handoff card refresh |
| `/api/features` | Public feature flags and admin-only platform feature updates |
| `/api/storefront-content` | Public shared company/store name and logo plus storefront announcement, card, footer, About, Terms & Conditions, and Privacy Policy content with permission-protected admin updates/image uploads |
| `/webhooks`, `/api/ncm-webhook` | Delivery/NCM webhook receivers |

Admin Goods records goods-only supplier purchases against published product
variants. Purchase receipt, stock cost layers, any Treasury outflow, supplier
payable, and journals are committed together. VAT-bill stock is held outside
requestable Admin Hub inventory until evidence review; input VAT is recognized
only after supplier identity, invoice math, and buyer VAT-registration checks
pass. Admin Hub transfer dispatch is consignment custody, not a sale to the
distributor. Local freight creates delivery expense, a carrier bill, and a
settleable carrier payable; purchase and freight settlements allocate against
their source bills. NCM booking uses the existing shared `createOrderOnce`
integration and records the selected active Admin Hub origin branch on the
shipment. The distributor receives stock through the existing shipment receipt
ledger path and can then sell it through the current direct-sale/customer-order
flows, relieving the Admin-purchased inventory to COGS without accruing a
duplicate manufacturer payable.

Gift purchasing is separate from product catalog inventory. Admin gift
purchases create acquisition-cost lots and post to 1140 inventory, Treasury,
AP 2110, and (after verified invoice review) input VAT 1150. Custody transfer
to a distributor has no GL effect; receipt counts distinguish good, damaged,
and missing units. Reward selection uses exact catalog reward value and FEFO
unexpired cost lots. Confirmed gift handoff posts COGS 5100 against 1140; an
intact, non-expired return reverses that posting. If a reserved lot expires
before handoff, the main order delivery continues without a gift, the order is
flagged as `EXPIRED`, and no COGS is recognized. Evidence-backed loss,
damage, and expiry write-offs debit 5500 and credit 1140. Expiry is optional
per lot; legacy manufacturer gift stock remains historical and uncosted.

Distributor logistics routes add manifest/POD and peer-transfer operations under
`/api/distributor/logistics` and `/api/distributor/peer-transfers`. Manifest stop
completion must use the canonical self-delivery/COD workflow and signed,
authenticated evidence upload/retrieval endpoints. Peer stock transfer approval,
dispatch, receipt, discrepancy, dispute, cancellation, and custody operations
remain ledger-backed and tenant-scoped; the UI must not create inventory
movements directly.

`POST /api/auth/profile-image` accepts one JPEG, PNG, or WebP image up to 10 MB.
The authenticated account and active workspace are resolved server-side; only
Admin, Manufacturer, and Distributor workspaces can update their own avatar.
Uploads use the verified image-upload middleware and Cloudinary, while the
account stores the resulting URL and asset ID for all of its workspaces.

Manifest route-order proposals use `POST /api/distributor/logistics/manifests/:manifestId/optimize`
and apply only after explicit review through `PATCH` on the same path. Both
operations require `distributor:logistics_manage` and active distributor
context. No road-routing provider or credentials are configured, so every
current preview is explicitly marked `DETERMINISTIC_FALLBACK` and uses the
existing deterministic priority/time-window/district/city ordering. Fallback
responses omit road-distance and duration fields. The provider-neutral routing
contract sends only random opaque waypoint IDs and validated latitude/longitude;
customer names, contact details, addresses, order/COD details, OTPs, and
evidence are excluded. Provider output must partition every routable waypoint
exactly once and pass metric validation; duplicate, missing, or foreign
waypoints are rejected. Provider failures fall back without exposing provider
details. Applying a proposal rechecks the tenant, manifest state, and
exact source stop order in the existing serializable reorder transaction, so a
stale proposal cannot overwrite a manual reorder or a dispatched route. Manual
reorders continue through the existing endpoint and are marked in
`optimizationSnapshot.lastAppliedOrdering`. No schema migration is required.

Distributor Operations Reconciliation is exposed under
`/api/distributor/operations/reconciliation`, with a bounded manual run at
`POST /runs` and idempotent acknowledgement at
`POST /findings/:findingId/acknowledge`. Routes require the dedicated
`distributor:operations_read`, `distributor:operations_run`, and
`distributor:operations_acknowledge` permissions plus authenticated distributor
context. Checks reuse the stock-transfer reconciliation loader/analyzer and
read scoped discrepancy, manifest/POD, and offline-draft records. Manual runs
use a distributor-row lock and a Serializable transaction so concurrent
source changes cannot be reported as a successful stale absence; conflicts fail
the run instead of closing findings. Query caps/partial coverage are reported
explicitly. Run summaries and acknowledgements use the existing
transactional audit outbox. Stable finding occurrences are persisted in
`DistributorReconciliationFinding`; this control/history metadata does not
replace or modify source records. A successful complete run can close missing
findings as `NO_LONGER_PRESENT`; failed or partial runs never close absent
findings. Acknowledgement remains distinct from resolution. The additive
`20261127184000_distributor_reconciliation_findings` migration is required
before enabling the updated dashboard. No new scheduled-job infrastructure is
introduced.
Wholesale receivables, COD settlement, GL-to-subledger balances, and
inventory-wide ledger/balance totals remain outside this report because those
comparisons require additional authoritative source-link checks.

The separate `/api/driver` workspace is restricted to active `DeliveryDriver`
profiles linked by `DeliveryDriver.accountId`. Driver manifest and stop reads
derive both driver and distributor IDs from the authenticated account, and
stop-completion, COD OTP, and private-evidence requests verify the assigned
manifest/stop before calling existing delivery services. Driver completion reuses
`completeRouteStop` and its atomic self-delivery/COD behavior; no driver route
exposes distributor management permissions. Admin provisioning is limited to
linking an existing active, unlinked driver to an account with the seeded
`DRIVER` role and `access:driver_users_manage` permission. No schema migration
is required. Drivers set their initial password through the existing password
recovery flow in development and test; no initial password is displayed or
logged. Provisioning is rejected in staging, production, and unspecified
environments pending verification of HTTPS SMS delivery, shared rate limiting,
staging checks, and documented recovery operations.

The driver offline-sync endpoint is separate from the distributor-scoped route
and rechecks the authenticated driver, distributor, manifest, stop, and
self-delivery assignment before each synchronization. It records an idempotent
`OfflineDeliverySyncDraft` and calls the existing `completeRouteStop`; it does
not create an alternate delivery, inventory, or accounting workflow. Only
sanitized reconciliation fields and private evidence identifiers are persisted
server-side; OTP values and raw signature data are excluded. The model was
already present, so this addition requires no schema migration.

The canonical inventory architecture and movement contract are specified in
[P6-R2](docs/phase-6/02-canonical-inventory-architecture-and-movement-specification.md).
The specification distinguishes canonical location/SKU balances and ledger
movements from legacy product/manufacturer stock projections and does not
implement a new mutation or migration path.
The static P6-R2A contract freeze
([movement, reservation, cost, idempotency, audit/RBAC, and accounting contracts](docs/phase-6/03-canonical-inventory-contract-freeze.md))
records unresolved business decisions and P6-R3 prerequisites; it does not
authorize production implementation.
The [P6-R2B whole-project readiness audit](docs/phase-6/04-whole-project-erp-implementation-readiness-audit.md)
maps current portal/backend behavior and blockers from static source inspection
only. [P6-R2C](docs/phase-6/05-legacy-to-canonical-inventory-source-mapping.md)
maps legacy/canonical inventory sources and migration gates; it does not
reconcile persisted quantities or authorize a cutover.
The [P6-R2D write-path and warehouse/RBAC design](docs/phase-6/06-inventory-write-path-and-warehouse-rbac-design.md)
freezes the target canonical boundary and proposed warehouse authorization
architecture for static implementation planning only. P6-R2D does not add routes,
Prisma models, migrations or deployed permissions.
P6-R3A has hardened the existing `applyInventoryMovement` boundary and added
database-independent validation/replay tests in
[07-p6-r3a-canonical-inventory-movement-foundation.md](docs/phase-6/07-p6-r3a-canonical-inventory-movement-foundation.md).
No legacy writer was migrated and persisted concurrency/physical reconciliation
remain outstanding.
P6-R3C documents the [receiving and put-away contract](docs/phase-6/09-p6-r3c-receiving-and-put-away-contract.md)
and adds pure lifecycle/quantity validation. No persisted receipt or inventory
accounting behavior was created.
P6-R3D adds the [receipt evidence and persistence readiness design](docs/phase-6/10-p6-r3d-receipt-evidence-and-persistence-readiness.md).
No receipt tables, migrations or receiving API behavior were implemented.
P6-R3E adds the [persistent receiving implementation blueprint](docs/phase-6/11-p6-r3e-persistent-receiving-implementation-blueprint.md)
with proposed receiving models, routes, transactions and release gates. Prisma
and receiving routes remain unchanged.
P6-R3F maps the existing [stock-transfer receipt lifecycle and hardening plan](docs/phase-6/12-p6-r3f-stock-transfer-receipt-hardening-readiness.md)
without persistent changes.
P6-R3G defines [dependency-aware stock-transfer hardening work packages](docs/phase-6/13-p6-r3g-stock-transfer-hardening-implementation-plan.md)
without implementing routes, schema or database behavior.
P6-R3H adds a database-independent canonical dispatch plan and
manufacturer source-location middleware for existing transfer dispatch routes
in [14-p6-r3h-canonical-stock-transfer-dispatch-implementation.md](docs/phase-6/14-p6-r3h-canonical-stock-transfer-dispatch-implementation.md).
P6-R3I adds NCM custody/source fail-closed validation and legacy projection
consistency checks in
[16-p6-r3i-webhook-dispatch-authorization-and-legacy-projection-consistency.md](docs/phase-6/16-p6-r3i-webhook-dispatch-authorization-and-legacy-projection-consistency.md).
P6-R3I adds database-independent NCM custody/source validation and legacy
projection consistency in
[16-p6-r3i-webhook-dispatch-authorization-and-legacy-projection-consistency.md](docs/phase-6/16-p6-r3i-webhook-dispatch-authorization-and-legacy-projection-consistency.md).
P6-R3B adds a reusable server-side [location-scope authorization contract](docs/phase-6/08-p6-r3b-warehouse-location-and-scoped-rbac.md)
and applies it to one distributor inventory-decrease route. No warehouse schema,
account-location assignment or deployed location-scoped RBAC role was added.

Admin direct-order creation revalidates legacy product stock and commits the
order, optional paid-order journal, stock deductions, and `StockLog` audit rows
in one serializable transaction. Distributor allocation follows the commit and
may remain pending; it is not part of that transaction.

Accounting period close uses `/api/accounting/period-close/*` submit, review,
and reopen routes with separate RBAC permissions. The standard checklist is
seeded as a versioned database template; the checklist endpoint returns its
version and items, and submissions pin that version in their immutable event
snapshot. The service validates the selected template and evidence references,
prohibits self-review, changes period status only after approval, stores
sequenced close events, and writes the system audit outbox in the same serializable transaction. Fiscal-year close
and reopen require the underlying monthly approvals and use transaction-scoped
journal posting. The legacy `/toggle-period` endpoint now rejects direct status
changes. `GET /api/accounting/period-close/:periodId/pack` exports a SHA-256
content-hashed internal JSON snapshot only for an approved period that remains
closed, and records the export hash in the audit outbox. Evidence references
are not retrieved or validated; the export is not a digital signature or
statutory report.

Financial action requests are listed at `/api/accounting/approval-requests` and
reviewed through `/api/accounting/approval-requests/review`, with separate
`accounting:approval_read` and `accounting:approval_review` permissions. A
different active Admin must review each request before the financial mutation
executes. The queue currently covers journals/opening balances/reversals, COA
and Treasury setup, VAT actions, fixed-asset write-offs, distributor refund
payouts/netting, settlement corrections, NCM remittance/variance actions,
supplier-return postings, manufacturer and collaboration credit applications,
loan repayments, share buybacks, paid operating expenses, and manual Other
Income receipts. Paid expenses and Other Income have no Treasury/GL effect
until an independent Admin approves; the source entry, cash movement, journal,
and audit records then commit together. Rejected requests do not create
financial records. These entry points use the queue rather than executing
directly. Deployment remains gated on applying required migrations in an
isolated database and completing UAT.

Open manufacturer/distributor NPR `AccountingDocument` amounts can be corrected
through `/api/accounting/party-obligations` and
`POST /api/accounting/party-obligations/:documentId/adjustment-approval`.
Explicitly mapped manufacturer/distributor source types can receive an open
balance adjustment. Admin enters a signed NPR delta, a required reason and
evidence reference, and one or more offset-account allocations that sum exactly
to the absolute delta. The offset accounts must be active, postable, non-Treasury
accounts compatible with the document side. A separate Admin approval
revalidates the document's current, allocated, and remaining amounts, then
updates the open subledger amount, posts a balanced journal to the mapped
control account and offset split, and records the evidence, maker/checker,
before/after amounts, and journal reference in one transaction. This is a
non-cash correction; cash settlements remain separate workflows. The amount
cannot fall below paid/allocated amounts, and a fully waived unallocated
obligation is marked `CANCELLED`, not `PAID`. Closed periods, settled records,
unsupported legacy sources, and non-NPR documents are not editable here.

Financial payouts use a separate maker-checker lifecycle: initiation reserves
the requested amount, and an independent checker confirms bank evidence.
For generic account-payable and manufacturer payouts, that checker may enter
the actual cash paid and fine/discount at confirmation; the backend revalidates
the open payable and other initiated reservations, reconciles the Treasury
reservation to the actual cash amount, and posts the payable reduction,
adjustment journal, and cash movement atomically. A changed confirmation
requires an explanation. Marketing CPA and distributor settlement payouts keep
their dedicated cash-only/approved-amount rules. Receivable adjustments are
posted with the actual receipt, while NCM actual-deposit differences continue
through the NCM settlement approval and variance-resolution workflow.

Invoice-backed customer-receipt corrections identify the receipt `CashTransaction`
ID in this same approval workflow. The reviewer must be independent of the
request maker; execution reverses the linked customer-payment journal and each
invoice allocation, debits the original Treasury by actual cash received, and
records a full-only reversal. The additive allocation self-link migration is
unapplied, and persisted reversal behavior remains unvalidated.

`GET /api/finance/receipt-reconciliation` is a read-only, paginated internal
check behind `finance:treasury_read`. It compares customer receipt records with
their allocations, current invoice balances, Treasury mapping, customer-payment
journals, stored reference reuse, and reversal links. The current schema has no
bank-statement line or independent receipt-evidence source, so supplied payment
references remain unverified and the endpoint cannot report bank settlement,
unmatched statement lines, or external date/amount/currency differences.

`/api/finance/paper-bill-books`, `/paper-bill-allocations`, and
`/paper-bill-orders` provide Admin bill-book/range management and date-filtered
order reporting with VAT-bill, PAN-bill, no-bill, and voided-bill filters.
Inclusive order-date ranges use Nepal-local day boundaries and the report
includes unassigned orders. Bill classification prefers the fulfillment
assignment and falls back to the linked `SalesInvoice` for online sales without
an assignment bill record. The tax page displays sale channel/hub, taxable
amount, effective VAT rate, VAT amount, gross total, paper number, and issue
status; the separate history report is date-filtered and paginated. Admin
order-list and order-control details expose
the recorded physical bill type, number, issue time, and void/adjustment
metadata. Read operations use `finance:tax_report_read`;
book creation, allocation, and return use `finance:tax_configure`. Distributor
`GET /api/distributor/paper-bills/allocations` and
`POST /api/distributor/paper-bills/allocations/:id/accept` list only the
authenticated distributor's allocations and record explicit physical receipt.
New allocations remain unusable while `PENDING_ACCEPTANCE`; successful
acceptance records the account/timestamp and activates the serial range.
Hub sales and packing record a bill medium: `PHYSICAL`, `ELECTRONIC`, or
`NONE`. Physical issuance retains the allocated serial, issuer, and timestamp;
electronic issuance remains pending until a configured provider confirms it;
`NONE` records no statutory bill choice without suppressing the internal sale
or VAT accounting. Online invoices default to electronic pending status.
`SalesInvoice` retains the immutable tax snapshot and medium/status, while
idempotent `TaxDocumentOperation` rows represent future issue/reversal requests
and `TaxDocumentOperationAttempt` rows retain each attempt's outcome and
provider references. These rows store request hashes and response metadata,
not raw customer/tax payloads. No IRD connector or live submission is
configured. Accepted returns append linked `SalesInvoiceAdjustment` records
and reversal operations without rewriting the original invoice. Exchanges
record a reversal against the original invoice and a replacement invoice/issue
operation for the replacement items. For NCM exchanges, Admin approval records
the decision only; a separate Admin action creates/reconciles the NCM return
and replacement waybills. The assigned distributor is notified and
inspects/restocks returned units after carrier return confirmation.
Distributor direct-sale views and Admin Hub Sales expose each linked invoice's
issue status, medium, number, taxable amount, VAT, and return credit-note
adjustments. In-store tender is a distributor-reported source record and is
excluded from online COD evidence reconciliation; online COD continues to use
verified `CUSTOMER_COLLECTION` events and evidence-backed `ONLINE_COD`
remittance batches. Admin verifies each batch and allocates it only to
`DISTRIBUTOR_COD_SALE` receivables.
Electronic bills remain pending until an IRD provider acknowledgement is
recorded.

VAT filing derives output VAT from posted accounting and reconciles invoice
and adjustment sources without filtering by bill medium or provider issuance
status. The workpaper separately exposes bill-medium, issue-provider, and
reversal-provider status breakdowns, so pending or failed e-bills remain
visible without being treated as confirmed issuance or excluded from taxable
sales. These endpoints do not print or submit statutory invoices/credit notes
or call an IRD/third-party e-billing provider.

New physical bill-range allocations begin in `PENDING_ACCEPTANCE`. A distributor
can list only its own ranges and explicitly accept receipt through the
distributor-scoped paper-bills endpoints. Acceptance records the account and
timestamp, changes the range to `ACTIVE`, and is required before bill-number
validation for order packing. Existing active allocations remain usable for
backward compatibility; they predate receipt-confirmation tracking.

Newly initialized databases seed loyalty, marketing cards, and customer letters as disabled by default. Disabling marketing cards blocks new customer scan/claim, distributor card operations, and partner QR validation/redemption/rejection, but read-only card/reward endpoints remain available so existing claims can be used until their own expiry. It does not disable Marketing Partner login, registration, or other authenticated partner portal routes. These feature flags do not affect core production, stock transfer, customer order, or delivery operations.

Marketing collaborations have been decommissioned: the `/api/collaborations`
router is no longer mounted, partner/admin/manufacturer collaboration
permissions are inactive, and collaboration-linked products and bundles are
unpublished/inactive. Existing collaboration tables and posted accounting
records are retained for history; delivery accrual and return adjustment logic
continues to reconcile already-recorded collaboration sales.

### Key route examples from the actual code

- `POST /api/auth/login`
- `POST /api/auth/google/customer` accepts a Google authorization code with the popup CSRF header for initial sign-in. It exchanges the code server-side and signs in an existing customer account by matching the verified Google email. For a new account it reads available People API fields and returns the verified identity to the storefront; the storefront immediately submits registration with the current Terms version and acceptance when a valid Nepal phone is available. The backend creates the session when that phone is unused. If the phone is already registered, it returns the phone prefilled for manual registration; it never links accounts by phone. Missing or invalid phone numbers continue through manual registration. Existing customer profiles are not silently linked without a unified-auth account.
- `POST /api/user/profile/contact` saves a customer's required mobile number to both the unified auth account and customer profile. Customer requests are blocked with `CUSTOMER_PHONE_REQUIRED` until a valid profile number is recorded; profile/session inspection and logout remain available so the customer can complete setup.
- `POST /api/auth/refresh`
- `GET /api/admin/product-analytics/summary`, `/products`, `/locations`, and `/timeline` require the `ADMIN` role and `product:sales_analytics_read`. Each endpoint returns a focused aggregate; timeline requests validate the selected product ID and all date/page/sort filters are checked server-side.
- `GET /api/admin/product-analytics/charts` requires the same Admin role and permission. It returns bounded product, province/district, and distributor comparison series for quantity, item revenue, recorded COGS, completed refunds, and estimated gross product profit; `productId` narrows the distributor comparison to one validated product.
- `GET /api/admin/discount-analytics` and `/filters` require the `ADMIN` role and `product:sales_analytics_read`. The report supports all-time, today, week, month, year, and custom (up to 366-day) ranges, with category, province, district, distributor, and customer filters. It classifies saved item price reductions and order reward snapshots into product, place-wise, loyalty, marketing-card/voucher, combo-bundle, admin, and legacy categories; totals include paginated customer and order details. Canceled orders are excluded. Place-wise pricing replaces, rather than stacks with, the product setting discount. Free-shipping savings and historical orders without original-price snapshots are not inferable from persisted data and are explicitly excluded.
- `GET /api/distributor/product-analytics/summary`, `/products`, `/locations`, and `/timeline` require `distributor:product_sales_read` and authenticated distributor workspace context. Scope is derived from the session, never a client-provided distributor ID; the service omits revenue fields and rejects revenue sorting.
- `PATCH /api/distributor/availability` requires `distributor:availability_update` and authenticated distributor context. Distributor `status` controls workspace eligibility, while `isActive` is the online/order-allocation availability flag; setting `isActive` false must not prevent the workspace from authenticating or re-enabling availability.
- `GET /api/features` and `PATCH /api/features` (the update requires `platform:features_manage`)
- `GET /api/storefront-content`, `PUT /api/storefront-content`, and `POST /api/storefront-content/upload-image` (updates/uploads require `platform:features_manage`; public Terms & Conditions and Privacy Policy pages consume the returned content; images pass secure upload validation before Cloudinary storage)
- `GET /api/admin/distributors/settlement-positions` requires `finance:payables_read` and returns distributor-wise open NPR receivables, payables, pending remittances, and net due. Aggregate net receivable/payable totals are summed per distributor and cannot cross-offset counterparties.
- Customer administration endpoints additionally require the authenticated `ADMIN` role. `GET /api/customer/admin/analytics` returns aggregate active/disabled totals, province/district counts, weekly/monthly/yearly and selected-period account-creation counts, repeat-purchase rate, and all-time order sales by delivery-address province/district. Split-shipment order rows sharing a `checkoutGroupId` count as one transaction for transaction and repeat-purchase counts; revenue, item costs, and per-package carrier charges still sum across shipment rows. Production overhead in the sales estimate uses only overhead recorded on sold order-item cost snapshots, divided by that product's all-time non-cancelled units sold and allocated by location units sold; unsold inventory and produced quantities in cost layers are not overhead inputs. Approximate profit subtracts available product COGS, this allocated overhead, and recorded NCM charges; local distributor delivery expenses, unrecorded carrier charges, returns/refunds, and other operating expenses are not included. It requires `customer:admin_list` and does not return customer identities. `GET /api/customer/admin/search` requires a search of at least two characters or an explicit status, location, or account-creation date filter, supports server-side pagination, and sorts customers by latest non-cancelled order; it requires `customer:admin_list`.
- `GET /api/customer/details/:userId/profile` returns the compact customer profile, customer code, loyalty summary, and aggregate marketing-card scan/claimed/used reward counts (`customer:admin_detail`). `GET /api/customer/details/:userId/orders` and `/letters` return separately paginated history (`customer:admin_orders_read` and `customer:admin_detail`, respectively). The legacy details endpoint accepts `includeOrders=false` to load individual card/reward and other customer-activity records without duplicating the paginated order history.
- `PATCH /api/customer/admin/:userId/status` requires `customer:account_manage`; disabling a customer revokes that account's active sessions and is recorded in the system audit outbox. Letter uploads/deletes require `customer:letter_manage`.
- `POST /api/auth/2fa/send` and `/api/auth/2fa/verify`
- `GET /api/admin/manufacturer-locations`
- `POST /api/admin/manufacturer-locations`
- `GET /api/lookups/nepal` returns canonical `LocationMapping` provinces/districts and active `NcmBranch` records, with optional province, district, and branch filters. The backend caches the combined lookup for ten minutes and invalidates it after NCM branch synchronization.
- `GET /api/admin/location-discounts`
- `POST /api/admin/location-discounts`
- `POST /api/product/add`
- `GET /api/product/list`
- The public product-list endpoint accepts an optional `tier=S|A|B` filter alongside category and subcategory filters; tier filtering is applied in the database before pagination.
- Public product-list/detail, best-seller, and active-offer product payloads use the allowlisted storefront product response rather than raw Prisma records. Active-offer responses include at most the ten products rendered per offer by the customer portal.
- `POST /api/order/place`
- `POST /api/order/:orderId/cancel`
- `GET /api/admin/distributor-applications/coverage` and `PUT /api/admin/distributor-applications/:id/coverage`
- `PUT /api/admin/distributor-applications/:id/profile` updates the registration profile and linked login email/phone transactionally.
- The admin distributor directory and dedicated profile are served from `/api/admin/distributors`: `GET /` requires a search query of at least two characters and supports `page` and `limit`; `GET /:id/profile`, `/login-history`, `/inventory`, `/stock-returns`, `/returns`, `/exchanges`, and `/finance` load focused profile/history sections. `/finance/transactions`, `/finance/settlements`, and `/finance/activity` are separately paginated; activity merges legacy earnings requests, Admin-issued net-balance requests, and unlinked balance settlements while retaining source, cash, journal, payout-evidence, and remaining-amount references.
- `GET` and `PUT /api/admin/distributors/:id/stock-source-access` require the Admin role and `transfer:admin_review`. They read and atomically replace that distributor's manufacturer allowlist and Admin Hub access flag, with changes recorded in the system audit outbox.
- Distributor `GET /api/stock-transfers/catalog` returns only authorized sources; `POST /api/stock-transfers/requests` and distributor edits recheck the saved grant server-side. The database defaults both manufacturer grants and Admin Hub access to denied, so client-side catalog filtering is not the authorization boundary.
- These detail endpoints require the `ADMIN` role plus section permissions (`distributor:admin_detail`, `distributor:admin_sessions_read`, `distributor:admin_inventory_read`, `distributor:admin_stock_return`, `distributor:admin_returns_read`, `distributor:admin_exchanges_read`, or `distributor:admin_finance_read`). The seed does not grant `distributor:admin_*` permissions to distributor workspaces. Profile and rate changes reuse the audited admin profile and approved rate-card endpoints.
- `GET /:id/damage-loss-cases` is scoped to eligible unadjudicated distributor discrepancies and requires `distributor:admin_stock_return`. `POST /:id/damage-loss-cases/:discrepancyId/review` records an idempotent, evidence-backed Admin decision; company compensation additionally requires `finance:payable_settle`, and distributor liability additionally requires `finance:receivable_collect`. Company compensation creates a payable and expense journal; distributor liability creates a separate receivable and recovery journal. Non-financial resolution and rejection are also recorded. Claim postings never create an automatic earning/deposit offset; any later net settlement must use the existing explicit Admin set-off agreement workflow.
- Distributor stock-return APIs are `GET /:id/stock-returns` (inventory-read permission), `POST /:id/stock-returns` (idempotent request; dedicated stock-return permission), and `PATCH /:id/stock-returns/:returnId/review` (approve quantities or reject; dedicated permission). `POST /:id/stock-returns/:returnId/collections` records partial/full physical handovers, carrier references, evidence, and idempotent collection batches, moving stock to collection-specific transit locations. `POST /:id/stock-returns/:returnId/collections/:collectionId/receipt` records complete receipt counts, evidence, and discrepancies. `POST /:id/stock-returns/:returnId/collections/:collectionId/inspection` records an idempotent, quantity-reconciled warehouse condition assessment and proposed disposition routes. `POST /:id/stock-returns/:returnId/collections/:collectionId/disposition` can release only explicitly restock-reviewed quantities from return quarantine to sellable Admin Hub inventory; other dispositions stay quarantined. `POST /:id/stock-returns/:returnId/discrepancies/:discrepancyId/reviews` appends an idempotent investigation note/evidence record and marks an open discrepancy `UNDER_REVIEW`; it cannot assign responsibility, resolve the case, adjust stock, or post a journal.
- Admin inventory operations also expose cycle-count review (`GET /:id/cycle-counts`, `POST /:id/cycle-counts/:countId/review`), scheduled damaged-goods pickup (`GET/POST /:id/damaged-goods-collections`, `POST /:id/damaged-goods-collections/:collectionId/collect`), and Admin-created store sales (`POST /:id/store-sales`). Cycle-count approval revalidates the recorded on-hand snapshot and posts ledger adjustments; stale counts are rejected. Pickup scheduling reserves damaged quantities, while collection confirmation records only the physically handed-over quantities in return quarantine. Store sales reuse the distributor direct-sale inventory/accounting path and do not record customer tender evidence.
- Admin-issued distributor settlement requests store a snapshot allocation plan by receivable/payable document and source. Approval/payout applies cash and set-off allocations only to those planned documents rather than silently reallocating FIFO across another sale source; the saved source/document snapshot remains available for history.
- Existing `GET /api/stock-transfers/admin?distributorId=...` and `GET /api/order-assignment/admin/all?distributorId=...` provide paginated inbound transfer and order/delivery history for the selected distributor. They are admin-role protected and accept the focused detail permissions in addition to their general listing permissions.
- Distributor detail remains separate from the manufacturer profile even when both profiles share an `AuthAccount`; the detail page links to the existing manufacturer page. Distributor inventory value is explicitly estimated from current product price/cost fields, not historical cost layers. The financial statement currently reports platform receivables as zero; it is not a general accounting-party receivables ledger.
- Admin distributor stock-return requests are separate from customer returns and replenishment `StockTransfer`s. All inventory is platform/admin-owned; distributor and return locations track custody rather than legal title. A request requires idempotency and is revalidated at review. Approval moves approved, unreserved units to a distributor-custodied `RETURN_HOLD` location. Collection batches move only handed-over units to collection-specific transit locations; receipt moves physically received good/damaged units to a return-specific `RETURN_RECEIPT` quarantine location. Damaged/missing counts open `InventoryDiscrepancy` records; missing units stay in transit pending investigation rather than being prematurely removed as a loss. Investigation notes and evidence are append-only under `InventoryDiscrepancyReview` and do not determine liability or disposition. A separate inspection records count allocations, condition notes, evidence, and a proposed review route without moving stock or authorizing disposition. These custody stages do not create an inventory acquisition, post GL entries, or perform impairment, donation, disposal, or sale. Production cost layers remain the carrying-cost source where available. Generic Treasury outflows do not create inventory cost layers and must not be used to capitalize the same goods again when settling a payable. A non-tax `OUTFLOW`/`EXPENSE` may carry a validated stock-return ID in `CashTransaction.referenceId`; return detail displays those linked transactions without changing their expense posting. Admins can export a CSV audit report containing the full return event history, SKU/collection/inspection details, evidence references, investigation notes, and linked operating expenses. Financial disposition still requires the applicable Nepal reporting framework and tax treatment to be implemented and versioned.
- The manufacturer directory links to `/manufacturers/:manufacturerId`, a dedicated admin detail page. It reuses the existing paginated manufacturer profile/update, production-request, stock-transfer, and settlement-request APIs. Focused APIs under `/api/admin/manufacturers/:id` provide paginated factory ledger inventory, manufacturer finance summary, and paginated journal transactions; each requires the ADMIN role and a matching `manufacturer:admin_*` section permission. The profile editor synchronizes an edited email to the linked login account; contract/account status changes remain on the existing contract-status flow. Inventory quantities come from factory `InventoryBalance` records, while production data distinguishes approved unit COGS from per-unit overhead.
- `GET /api/finance/manufacturer-summary` reports range-filtered order and cash activity separately from current posted COGS payable and direct-sales margin receivable balances. Direct-sale margins prefer each accepted order item's COGS snapshot; current direct receivables include recorded sales collections. Manufacturer payable payouts and direct-margin collections remain separate transactions, with no automatic AP/AR offset.
- `GET /api/order-assignment/admin/unassigned` lists pending customer orders for admin retry through `POST /api/order-assignment/assign`
- `GET /api/distributor/warehouse/order-scans/:contextType/:contextId` reads scoped scan progress, including each exact recorded scan code; `POST /api/distributor/warehouse/order-scans` records or voids one SKU scan for `ORDER_PICK`, approved customer/NCM return receipt, exchange return, or exchange replacement. Mutations validate the active order/request, expected SKU and remaining quantity, and per-scan good/damaged condition where applicable. Final fulfillment links active serialized `ORDER_PICK` scans to inventory consumption so the resulting unit sale retains its order association. Serialized return/exchange scans require the exact sold unit QR, verify its order association, and return purchaser contact only in the authenticated distributor-scoped scan progress. A distributor assignment confirmed as `DELIVERED` also qualifies the order for return/exchange eligibility if the parent order or delivery record has not yet caught up. Packing/inspection/dispatch confirmation remains the only point that changes order state, inventory, refund, or accounting; inspection payload conditions must match the recorded return scans.
- Distributor order details and Admin order, return, and exchange details expose sold serialized unit codes only when the item carries the matching explicit inventory-unit IDs; unit codes are never inferred from same-variant sale order. Distributor return-request UI intentionally omits them. Admin exchange details associate replacement unit codes with their exchange request.
- `POST /api/returns/exchange/customer`
- `POST /api/returns/exchange/admin` and `POST /api/returns/customer/create` let authorized Admins initiate order-scoped exchange/return cases. Admin creation records a window override and still requires confirmed delivery, valid original route, and unclaimed quantities; it opens a case only and does not directly issue a refund, move stock, or dispatch a parcel.
- `GET /api/returns/customer/admin/checkout-group/:orderId` returns the delivered sibling orders and remaining claimable item quantities for Admin review. `POST /api/returns/customer/admin/multi-hub` and `POST /api/returns/exchange/admin/multi-hub` accept one Admin submission grouped by child order and atomically create linked order-scoped cases. Each child retains its own hub, NCM/self-delivery workflow, settlement, and journal; customer/guest order ownership remains anchored to the selected checkout group.
- `GET /api/returns/exchange/customer/replacement-options` returns only positive, unreserved platform-stock SKUs at the distributor linked to the customer's delivered order; it verifies order ownership and scopes inventory to that delivery distributor.
- `GET /api/returns/exchange/distributor`, `POST /api/returns/exchange/distributor/:id/process`, `POST /api/returns/exchange/distributor/:id/delivery-otp`, `POST /api/returns/exchange/distributor/:id/payment-evidence`, and `POST /api/returns/exchange/distributor/:id/submit-ncm` for distributor exchange tasks, customer-OTP handoff verification, exact-amount self-delivery price-difference proof, and assigned-distributor NCM booking with replacement package details. The delivery OTP endpoint is available only after self-delivery replacement dispatch and requires secure SMS configuration. The distributor list includes completed historical NCM exchanges by original assignment/delivery ownership even when legacy rows lack the current distributor field.
- `POST /api/returns/exchange/admin/:id/payment-review` for Admin verification or rejection of distributor-submitted price-difference proof
- `GET /api/returns/exchange/admin` (admin exchange list; serializes the related order's `BigInt` date as a decimal string for JSON clients)
- NCM exchange approval does not create carrier waybills. The assigned distributor submits approved NCM exchanges through `POST /api/returns/exchange/distributor/:id/submit-ncm`, entering the replacement package weight, description, and delivery instructions. The request creates separate standard return and replacement orders; a confirmed rejection can be resubmitted without recreating a saved first-leg waybill. Downgrade exchanges wait for exact distributor refund evidence before submission.
- `POST /api/returns/exchange/admin/:id/exception-resolution` records an Admin retry request and notifies the assigned distributor; it does not call NCM. It can also close an exchange only when no physical handoff occurred and NCM legs are confirmed stopped, or convert a received and inspected exchange to a standard return.
- `POST /api/returns/exchange/admin/:id/retry-ncm` is limited to normalizing/reconciling existing NCM waybills; new exchange bookings belong to the assigned distributor, and ambiguous outcomes require Admin reconciliation.
- `POST /api/returns/admin/ncm/reconcile-active` reconciles up to 25 active NCM return/exchange cases whose local record has not changed for the configured stale window (15 minutes by default). `npm run returns-exchanges:ncm-reconcile` provides the same one-shot operation for a single-concurrency external scheduler; it is disabled unless `NCM_RETURN_EXCHANGE_AUTO_RECONCILIATION_ENABLED=true`. Every carrier status entry is persisted as raw `NcmStatusHistory` before normalized state application, with source and leg identifiers.
- `POST /api/returns/customer/request` and `GET /api/returns/customer/requests`
- `GET /api/returns/customer/admin/requests` and `POST /api/returns/customer/admin/:id/decision`
- `GET /api/returns/customer/admin/requests/order/:orderId` and `GET /api/returns/exchange/admin/order/:orderId` provide order-scoped history for the authorized order-detail view; create-only roles cannot read the unfiltered admin lists. Admin-created returns stay pending independent Admin review; customer return auto-approval policy applies only to customer-submitted requests. Admin order details allow creation after the customer's product or hub-sale return window, but do not allow undelivered or already-claimed quantities.
- `POST /api/returns/customer/admin/:id/ncm-waybills` registers the pickup and distributor drop-off IDs created through NCM's refund flow; Admin-funded returns require zero COD on both live labels, while NCM-funded returns retain each label COD separately from the editable approved customer refund amount
- `POST /api/returns/customer/admin/:id/refund-payer` supports the one-time audited NCM-to-Admin takeover for an already-approved return only after distributor receipt and before inspection/accounting/payment; it fetches both current labels, requires zero COD on both, refreshes the locally recorded values, and creates or synchronizes the unpaid customer refund payable to the approved amount
- `/:id/inspection` and `/:id/refunded` complete the local customer-return workflow
- `POST /api/returns/customer/admin/:id/resolve-ncm` for verified ambiguous return outcomes
- `POST /api/returns/customer/distributor/:id/inspection` lets the assigned distributor record returned NCM item quantities and condition after carrier receipt; good units are restocked to its hub ledger and damaged units are quarantined with discrepancies. Admin then finalizes the return/refund without recording a duplicate stock receipt.
- `POST /api/returns/customer/admin/:id/exception-resolution` records a manual pickup retry or closes an unhanded-over return without refund, inventory, or GL posting
- `POST /api/returns/customer/admin/:id/reconcile-ncm` polls the pickup and drop-off waybills' full status histories, including after distributor receipt or refund completion. It replays usable timestamped events oldest-first without a fixed history cap, reports the latest raw carrier status, and identifies skipped/unusable entries. It also retries exact NCM order-detail charge lookup when the fee is unresolved; estimates are never accrued. For completed legacy NCM refunds, it rebuilds missing NCM refund subledger documents from the posted return journal. The Admin UI warns when exact charges remain unavailable; return-event metadata retains the Admin actor and `NCM_POLL` source.
- NCM customer-return approval does not create or mark carrier orders. Admin selects NCM or Admin as the refund payer during approval; the approved customer refund amount remains adjustable before NCM confirms a successful pickup refund. Admin-funded returns create a company payable and require both NCM pickup and drop-off label COD values to be zero. For an already-approved NCM-funded return, the one-time audited Admin takeover is available after distributor receipt and before inspection/accounting/payment only if NCM has not paid and both current labels report zero COD; it refreshes both local COD values and creates or synchronizes the customer payable. For NCM-funded returns, the approved refund is paid by NCM after a successful pickup status and its net NCM receivable credit is recorded as an `NCM_RETURN_REFUND` credit note. That credit can be selected in a later actual NCM remittance batch and is allocated against both the NCM COD invoice and the credit note exactly once; unused credits remain open. Pickup-COD variances and any NCM over-refund payable reconcile to GL controls 1170/2185. The separately recorded drop-off COD does not determine the refund offset. Confirmed NCM return offsets reduce the expected bank deposit independently from carrier fees and are itemized in `NcmSettlementBatchItem`. Both branches register pickup and distributor drop-off IDs through `POST /api/returns/customer/admin/:id/ncm-waybills`, store them in `CustomerReturn.ncmReturnPickupOrderId` and `ncmReturnDropoffOrderId` (with the drop-off ID retained in `ncmReturnOrderId` for compatibility), and link the drop-off leg to the return stock transfer. `CustomerReturn.distributorId` retains the distributor recorded on the original `DeliveryOrder`; the assigned distributor records physical receipt/inspection and ledger restock at `POST /api/returns/customer/distributor/:id/inspection`. Admin's later inspection/finalization does not duplicate that stock receipt. Webhooks and manual status reconciliation distinguish the customer pickup leg from distributor drop-off leg. NCM exchanges remain separate: return COD is zero, positive net settlement is replacement COD, and downgrade refunds require distributor evidence.
- NCM exchange approval only records the Admin decision. The assigned distributor submits the two standard `/api/v1/order/create` legs using its replacement package weight, description, and delivery instructions; the return leg goes to the distributor hub at zero COD, and the replacement leg goes to the customer with only the approved positive net settlement as COD. Created waybill IDs are persisted independently, so a confirmed rejection of the replacement leg can be retried without recreating the saved return leg. Admin reconciles both carrier histories, normalizes/verifies existing waybills, and controls customer settlement; Admin exception `RETRY` actions notify the distributor rather than creating carrier bookings. Admin may register waybill IDs already created outside the API after verifying them. The distributor inspects the returned item after Admin carrier reconciliation confirms arrival, restocking good units and quarantining damaged units with open discrepancies. NCM exchange upgrade COD is posted as a separate NCM COD receivable; negative net settlements still require distributor refund evidence. NCM return/exchange carrier costs are payable only when the exact `delivery_charge` is read from NCM order detail; shipping-rate quotes and configured rates remain estimates and cannot create an NCM payable.
- `GET /api/returns/customer/manufacturer` for the manufacturer's inbound return queue
- `POST /api/returns/exchange/admin` for an admin-created exchange case
- `GET /api/delivery/admin`
- `POST /api/delivery/admin/:id/reconcile` polls NCM and applies the returned status. If the live lookup fails or has no processable status, it can replay the latest recognized failed webhook payload for the same NCM order through the normal delivery transaction. Without a usable stored event, lookup failures return 502; local inventory/accounting transition failures are rolled back, queued for Admin review, and return 500.
- `POST /api/delivery/webhook/ncm/order-status` stores and applies NCM status callbacks. A failed `Delivered` transition is queued for Admin review while the webhook still returns 500 so NCM can retry.
- `POST /api/delivery/admin/reconcile-active` reads and applies current NCM status for up to 25 active customer deliveries per request; supports keyset continuation via `afterId`.
- Optional `npm run delivery:ncm-reconcile` is an externally scheduled, disabled-by-default one-shot poll for stale active NCM deliveries. It skips records flagged for Admin review and uses `SCHEDULED_RECONCILIATION` audit events.
- `GET /api/delivery/admin/ncm/deliveries` and `/api/delivery/admin/self-deliveries` provide separate paginated, database-backed admin monitors with Kathmandu-local date filters; `GET` detail routes load order, status-event, return/exchange, distributor-rating, and settlement data on demand.
- `GET /api/delivery/admin/settlements/candidates` returns date-filtered delivered NCM COD candidates plus completed NCM return-refund credits awaiting offset; ordinary COD is selectable only when positive `codCollected` and a fresh (24-hour) `COMPLETED` NCM payment-status sync are both present. Delivery status or expected COD alone cannot establish collection/remittance. `GET /api/delivery/admin/settlements/batches` lists recent bulk remittances. Admin can select up to 100 delivery/exchange waybills and return-credit items for `/api/delivery/admin/settlements/confirm`; expected deposit is gross COD less exact carrier fees and selected return credits, and the actual deposit plus any explained variance is bank-evidence-backed. Each waybill and return credit remains separately itemized and linked to its accounting document. Return-credit offsets are not valid carrier transfer requests, and unused credits remain open. The uploaded bank evidence URL is retained in the maker-checker approval payload and is required when the independent checker executes the remittance. Stock-transfer freight is excluded. COD transfer requests validate bank and account-holder names as text and account numbers as digits on both the Admin UI and backend before calling NCM; upstream 4xx responses return sanitized provider field errors without echoing submitted bank values.
- `/api/delivery/admin/ncm/*` exposes bounded, permission-protected documented NCM reads and explicit tools (status comparison is limited to selected known local IDs; ticket, comment, webhook, redirect, branch, rate, label, staff, and customer operations). `GET /api/delivery/admin/ncm/tickets` serves active/closed ticket summaries from `NcmSupportTicket` without contacting NCM. NCM ticket-creation responses return the ticket ID as a scalar `ticket` field; successful support-ticket and COD-settlement ticket create/detail/reply/close operations upsert that local index. Definite NCM redirect rejections (HTTP 400 or a successful HTTP response with a rejection body) return a sanitized provider reason as a client validation error; upstream 5xx/timeout outcomes remain ambiguous and must be reconciled before retrying. Mutating calls are audited, and ambiguous provider outcomes are not retried automatically.
- `POST /api/delivery/admin/:id/resolve-ncm-handoff`
- `POST /api/delivery/manufacturer/return` requests an NCM return for an eligible manufacturer/distributor delivery. The request remains `RETURN_REQUESTED`; it does not set physical `returnedAt`, mark the order fully returned, reverse COD/payment, or post a refund/restock/accounting adjustment. A linked marketing-card reward is suspended while the carrier return is pending and restored if NCM cancels or rejects the return. Delivery settlement writes are part of the webhook transaction and failures propagate for retry.
- `GET /api/marketing-cards/admin/cards`
- `GET /api/marketing-cards/admin/analytics` returns filtered Own Store campaign scans, unique scanners, redeemed offer types, scan locations, and actual checkout discount totals; it requires `marketing_card:admin_manage`.
- `GET /api/marketing-cards/admin/partners/:partnerId/analytics` returns partner-scoped campaign, distributor, and province/district aggregate reporting; it requires `marketing_card:analytics_read`.
- `GET /api/marketing-cards/partner/analytics` returns only aggregate scan and redemption reporting scoped to the authenticated partner. Both analytics routes accept optional `from`, `to`, `campaignId`, `province`, and `district` filters. Date bounds are inclusive Kathmandu calendar dates; scan counts represent unique cards successfully scanned, and scanner counts are distinct customers. Actual discount currency totals are available only for Own Store checkout rewards; partner-store QR redemptions do not record purchase totals or applied discount amounts.
- `POST /api/marketing-cards/customer/cards/scan`
- `GET /api/admin/gifts/catalog`, `POST /api/admin/gifts/catalog`, `DELETE /api/admin/gifts/catalog/:id` (archive)
- `GET /api/admin/gifts/tiers`, `POST /api/admin/gifts/tiers`, and `POST /api/admin/gifts/assign-distributor`
- `GET/POST /api/admin/gifts/reward-campaigns` and `POST /api/admin/gifts/reward-campaigns/:campaignId/codes` manage scheduled digital reward campaigns and encrypted one-time code inventory; all require `loyalty:level_manage`
- `GET /api/loyalty/my-purchase-rewards` returns only the authenticated customer's issued, winning digital rewards; it requires `customer:order_read`
- `GET /api/admin/gifts/stock` and `GET /api/admin/gifts/orders` provide bounded Admin inventory and un-packed assignment views; `GET /api/admin/gifts/orders/:orderId/options` and `PUT /api/admin/gifts/orders/:orderId/gift` support exact-value replacement before packing
- `GET /api/distributor/gifts/inbound` and `POST /api/distributor/gifts/:id/respond`
- Distributor receipt acknowledgement includes the counted quantity received; only accepted, acknowledged available stock can be allocated.
- `GET /api/distributor/gifts/order-options/:orderId` returns eligible gifts only from the authenticated distributor's accepted, available inventory
- `GET /api/manufacturer-inventory/my/:productId/movements` returns that manufacturer's paginated per-variant stock adjustment history; `POST /api/manufacturer-inventory/update` stores quantity changes and history rows atomically
- `GET/POST/PATCH /api/distributor/orders/direct` list, create, and update direct distributor hub orders; `GET /api/distributor/orders/direct/daily-summary?date=YYYY-MM-DD` reports shop-recorded walk-in customer tenders by Kathmandu-local date and payment method; `GET /api/distributor/inventory` preserves its SKU-level response for existing consumers, while `?groupBy=product` groups variants and aggregates on-hand, reserved, available, and damaged quantities; `GET /api/distributor/inventory/:inventorySkuId/details` returns scoped ledger movement history
- `GET /api/distributor/inventory/barcode/:code` resolves eight-character unit codes, legacy unit QR codes, and SKU codes for the authenticated distributor; short unit codes are case-insensitive, and the printed eight-character SKU ID suffix also resolves when it uniquely matches an active SKU
- `GET /api/manufacturer-production/dashboard` returns manufacturer-scoped factory balance and completed/inspected production metrics
- `GET /api/manufacturer-production/requests/:id/qr-labels` returns manufacturer-scoped QR label data only after Admin accepts production; newly serialized units use their unique eight-character unit code, while historical stock without unit rows retains SKU-level labels
- At the distributor `letter_ready` transition, the backend automatically selects one exact-value physical gift for the whole checkout group from already-assigned distributors' accepted stock, prioritizing matching district, then province, then other eligible assigned hubs; choice among equivalent stock is randomized. Allocation reserves stock atomically, and the gift is exposed in the hub packing checklist for confirmation; delivery transitions deduct the reserved unit. A card gift claim creates a pending customer entitlement for a future checkout; additional entitlements are retained when one checkout can receive only one physical gift. Admin replacement uses only the same distributor's accepted exact-value stock and atomically rejects orders that have entered packing. `POST /api/distributor/gifts/returned/:orderId` records an explicit returned-or-lost decision.

Physical gift assignment is automatic and backend-authoritative. A scanned-and-claimed Own Store card gift creates an entitlement, and selecting a loyalty reward with a configured gift creates an exact-value entitlement for that checkout. Checkout reserves the selected loyalty entitlement first, otherwise the oldest pending card or loyalty gift entitlement. At the distributor `letter_ready` transition the backend chooses one exact-value gift for the checkout group from already-assigned distributors' accepted inventory, preferring matching district, then province, then other eligible assigned hubs; any catalog category may match. When no assigned distributor has matching stock, the order continues without a gift, and the reserved entitlement returns to the pending queue only after every shipment in the checkout group is packed, allowing a later checkout to retry it. Order-value rules do not create physical gift entitlements. Allocation reserves the selected batch atomically and writes a distributor movement log. On assignment detail reads and distributor gift-inventory refreshes, the backend reconciles legacy un-packed unsupported gift assignments: it clears the checklist item, restores the reserved unit to available stock, and cancels the stale entitlement; packed orders, valid claimed-card gifts, and assigned loyalty gifts are preserved. The packing checklist confirms the assigned gift; delivery consumes the reserved unit. Admins can replace a gift only before packing with same-value accepted inventory from the assigned distributor. Legacy manufacturer gift rows remain for historical records; the manufacturer gift-stock routes are no longer mounted.

Scheduled digital rewards use separate campaign, voucher, and outcome records rather than physical `GiftCatalog` inventory. Admin can edit campaign triggers, customer-facing terms, odds, date window, and award cap; create the campaign as a draft; import one-time voucher codes; then activate it. At order creation the backend snapshots matching purchase-time terms, draws at most once per checkout group, reserves a winning code, and uses a keyed fingerprint to prevent duplicate code imports. Code ciphertext is authenticated-encrypted with `PURCHASE_REWARD_VOUCHER_SECRET`; the secret is backend-only and must remain stable. Storefront and Admin-created linked-customer orders prepare outcomes; a winning code becomes visible in the customer's Profile only after all non-cancelled checkout orders are delivered and paid. NCM delivery, distributor self-delivery, verified COD handover, and direct distributor counter-sale tender all reach the same idempotent issue path. Manufacturer-direct sales are excluded until their payment flow can provide a verified per-order customer receipt; aggregate receivable balances are not sufficient proof to issue a customer reward. Cancellation and completed returns reconcile pending/issued outcomes against the remaining qualifying orders; an issued third-party code can only be revoked externally if its provider supports revocation.

Direct hub orders are created as `DIRECT_DISTRIBUTOR`, scoped to the authenticated `req.distributorId`, and deduct each selected SKU through the distributor inventory ledger in the same transaction as order and assignment creation. The deduction consumes unreserved stock by FIFO cost layer and snapshots COGS/VAT recognition data on the order item, so both walk-in and phone sales carry their inventory cost into the delivered-sale journal. Legacy stock without cost-layer provenance uses the admin-controlled product cost as a COGS fallback and reduces inventory; confirmed returns reverse the same inventory cost and payment account. Legacy version-1 per-unit delivery/other cost is expensed separately against manufacturer payable; version-2 batch other cost is already included in unit COGS. For walk-in `HUB_VISIT` sales, the distributor may choose whether to apply each product's Admin-configured `Product.discount`; the backend recomputes the selected percentage from the current product record and ignores client-supplied prices. Phone orders do not accept this selection, and arbitrary distributor-entered discounts remain disabled. The saved order item and version-3 pricing snapshot retain catalog price, accepted price, applied percentage, and product-discount provenance. Product-discounted merchandise totals drive the customer charge, sales/VAT posting, and counter-sale commission base; any separate order-level reward discount remains separately recorded. The distributor must record full customer tender as cash, QR, or card; QR/card require a transaction reference. A `HUB_SALE_CUSTOMER_TENDER` event records the shop-held customer payment separately from company remittance. Walk-in and delivered `PHONE_ORDER` sales both recognize a company receivable from the distributor (control 1190), not company cash or a customer receivable; the distributor remits that balance through net settlement with Admin. The walk-in daily summary is a shop-reported tender view, not a company receipt or settlement confirmation. An Admin-configured 0–365-day hub return window (default 7; 0 disables returns) is snapshotted on each walk-in sale, and the hub must physically receive the return by the inclusive deadline. Hub Visit returns and exchanges route to the selling distributor only when the order and assignment identify the same distributor; phone orders retain their delivery-channel routing. Admin-created exchanges for guest walk-in sales preserve the recorded customer name and phone without requiring a customer account. Accepted hub returns credit distributor receivable and reverse the sale's counter-sale and stock-transfer compensation in full; the distributor refunds the customer, and the company does not create a separate refund payable. They do not use manufacturer assignments or `ManufacturerInventory`; the manufacturer direct-order API is no longer mounted.

Distributor customer-order delivery is selected after package details are complete. The distributor chooses self-delivery or NCM and places the assignment on hold; held assignments are excluded from the ordinary hub queue. A held order can switch delivery methods, and a self-delivery order can switch to NCM before dispatch. NCM-to-self switches cancel a local NCM draft only after confirming that no NCM order ID, ambiguous submission attempt, or carrier-progress state exists. A dispatched self-delivery order may switch to NCM only with an explicit hub-return confirmation and reason; the transition reschedules active route stops and supersedes pending delivery OTPs. Distributor delivery and stock-transfer earnings are accrued only upon successful self-delivery completion, so switching to NCM does not create distributor delivery earnings. Self-delivery is permitted when the customer's district matches the distributor's registered or active coverage district, or when both have the same exact city and the same province. District matching rejects conflicting province values; city matching is exact, not address-proximity matching. Self-Delivery Management lists self-delivery orders in a paginated table with customer, destination, payment/COD, status, configured expected delivery charge, and order details. Distributors can dispatch an order individually or submit up to 50 selected assignments through `POST /api/distributor/orders/self-delivery/bulk-dispatch`; each assignment follows the existing dispatch transaction and returns an individual success or failure result. Delivery-attempt inventory ledger keys remain assignment/attempt scoped and use a compact hash suffix when the full SKU, location, and cost-layer key would exceed the ledger's 191-character limit. NCM-held orders are managed from the distributor NCM desk, where the distributor can submit selected orders as separate NCM bookings in one action. Each order keeps its own booking, waybill, and failure result; this is not a carrier-side multi-parcel booking. Existing NCM submission and reconciliation safeguards remain in use. Self-Delivery Management only lists self-delivery assignments and excludes assignments with an active NCM delivery record, including legacy records.

Distributor self-delivery lists, route stops, and driver manifests show the remaining COD after Admin-recorded customer prepayments and verified collections, using the same outstanding-balance calculation as delivery confirmation. They do not label the gross order total as the amount to collect.

The distributor NCM desk provides on-hold, failed NCM, active booked, delivered, and all-NCM views, with order details, product image, payment/delivery state, creation time, and any likely-delivery date found in persisted NCM event payloads. The Booked view excludes delivered orders; Failed NCM contains failed submissions without an NCM order ID. It does not infer an ETA when the carrier has not provided one. Its list and bulk-book routes require authenticated distributor context and `distributor:assignments_read`.

The NCM order list shows the outstanding COD balance after Admin-recorded prepayments for held or retryable orders, and the persisted carrier COD for booked waybills. NCM booking calculates the outstanding balance, while Admin-recorded partial payments on an existing waybill update both the carrier COD and the local delivery record before the receipt is committed.

Admins can submit package details from Order Assignments and request NCM
delivery for a distributor-assigned order. The request uses the assigned hub's
pickup branch and the standard NCM order-creation contract. For distributor
orders, the assigned distributor's NCM pickup branch is the NCM pickup origin
(`fbranch`); the customer's selected NCM branch, or saved customer city/location
for older orders, is the destination (`branch`). Manufacturer-originated
bookings continue using the assigned manufacturer's pickup branch. Customer-order
carrier status is updated from NCM webhooks and persisted in the database;
customer-order reads do not poll NCM status/detail APIs. Webhook success is
returned only after the event and status update have been saved. NCM delivery
charges are platform/admin settlement amounts, not partner payables.
The customer checkout delivery charge is kept separate from the NCM carrier
fee. NCM gross fee, discount, and net fee are recorded separately; remittance
and carrier-fee accounting use the net fee, while customer COD remains unchanged.
When NCM does not provide discount data to the integration, Admin can record
the gross fee and discount from the NCM order details before confirming
remittance. The update is audited and locked after settlement.
Admin can resolve recorded bulk-remittance variances through a dedicated
permission-protected route. Shortfalls are collected against the remaining
batch COD receivables; overpayments can be refunded or offset against open NCM
COD receivables. Each partial resolution is idempotent and transactionally
links its journal, cash movement where applicable, document allocations, and
immutable evidence record. The original signed variance is retained, and no
automatic write-off or income recognition is performed.
Customer-delivery statuses are matched against exact normalized NCM status/event
aliases; negative, conflicting, generic, and unmapped responses set
`DeliveryOrder.ncmReconciliationRequired` without changing the last trusted
delivery/order/assignment state, COD, inventory, or accounting. Older recognized
milestones cannot rewind later local states. Admin's NCM reconciliation queue
is available in the delivery monitor; “Reconcile from NCM” fetches the provider
status endpoint and applies only recognized milestones. Admin decisions to
confirm delivery or confirm it was not delivered require an investigation note
and are recorded in `DeliveryEvent`. Only confirmed delivery enters the
delivered-sale inventory and accounting transaction.

For unpaid distributor self-delivery COD, when `SELF_DELIVERY_OTP_ENABLED`
(default `true`), notifications, and SMS are enabled, the distributor requests
a short-lived, hashed customer OTP bound to the assigned order, distributor,
and authoritative COD amount. A partial delivery also binds the OTP to a hash
of the selected SKU quantities and
attempt amount; changing the selection supersedes the challenge. When a
validated pricing snapshot exists, full-order COD is its `finalPayableTotal`
(which already includes delivery); legacy orders without a valid snapshot use
the legacy `amount + deliveryFee` calculation. Partial attempts allocate
accepted merchandise value and delivery fee by SKU/quantity, with the final
attempt taking any rounding residual. When the feature flag or either notification setting is disabled, the
distributor explicitly confirms collection for that attempt and the cash event
is marked pending verification. The `DistributorDeliveryFulfillmentAttempt`
is the idempotent record of delivered quantities, COD, fee allocation, and
consumed cost snapshots. Each successful attempt separately consumes inventory,
creates its delivered-sale accounting outbox event and invoice, and accrues
attempt-level commission; the fixed delivery compensation is earned only once.
The order is marked paid only when verified COD collections cover the full due.
Attempt, inventory, distributor cash event, earning, audit, and accounting-outbox
writes are committed together.
The delivered-sale journal debits `DISTRIBUTOR_COD_RECEIVABLE` (1190), not
carrier receivables or company cash. Distributors submit remittance amount,
reference, and a JPG/PNG transfer evidence image; Admin verification rechecks the open receivable
inside a serializable transaction, posts the treasury receipt, creates a cash
transaction, and allocates the amount to the distributor's receivable documents.

Storefront orders default to COD. Admin may record one or more manually verified
bank/QR installments for an online storefront order, each capped at the exact
remaining order balance. The receipt and Treasury/journal postings are atomic;
the order remains COD and unpaid until cumulative verified payments cover the
full payable. The local delivery COD and self-delivery OTP/partial-attempt
collection are calculated from the outstanding balance after prepayments.
Booked NCM COD is updated and verified before the parcel is sent out for
delivery. If NCM state or the local commit is uncertain after an attempted
waybill update, the delivery is marked for reconciliation rather than treated
as successfully updated. Admin can also record receipt of the remaining COD
balance into Treasury. These manual accounting workflows do not change
delivery status and are not payment-provider integrations. Marketing cards
remain promotional benefits and do not process or represent payment.

When a confirmed full delivery return reverses a COD sale, its journal clears
only the remaining carrier/distributor receivable and restores applied Admin
payments to customer-advance liability. Each application is linked to the
return's reversal journal so retries cannot apply the reversal twice. This
accounting reversal does not itself execute a cash refund.

Admin return approval snapshots the configured percentage charge against
returned product value; the original delivery fee is excluded. For distributor
returns, receipt and inspection only create a refund task. Return inspection
records a JPG/PNG photo of the returned goods. The distributor submits a
JPG/PNG payment evidence image for the exact approved amount, and an Admin must verify
it before the return completes and the company recognizes a distributor payable
(2190). Admin payout is a separate idempotent operation against an active NPR
treasury account and the specific payable document. Gross receivables and
payables remain separately recorded; an Admin may explicitly approve an offset
through the distributor Finance detail. The offset is capped at the lower of
open COD receivable less pending remittances and verified refund payable, then
posts a balanced 2190/1190 journal and allocates both subledger documents in
one serializable transaction. Offset history and an audit event are retained.

The Admin distributor Finance detail derives gross receivable, gross payable,
and signed net balances from all open party accounting documents; it never
stores a mutable net-balance counter. Admin issues a partial or full net
settlement request, tracked by `DistributorSettlementRequestToken`; issuing a
request does not post accounting. For company collections, the distributor
submits a transfer reference and evidence, then Admin verifies the received
funds. For company payouts, Admin records the completed transfer and evidence,
then the distributor acknowledges receipt. The accounting posting allocates
the lower gross side first (FIFO), then posts the remaining cash movement.
Posting creates one balanced journal, Treasury cash transaction, document
allocations tagged `CASH` or `OFFSET`, a batch record, and an audit event in one
serializable transaction. A posted cash movement requires a transfer
reference and active NPR Treasury account. An offset requires a set-off
agreement reference and explicit Admin confirmation; gross AR/AP documents
remain visible. Pending legacy COD remittances and legacy pending distributor
payout requests block new unified requests until reviewed. The workflow
requires explicit Admin confirmation and a recorded set-off reference as an
internal business control; the application does not make legal
determinations.

The legacy earnings payout request and Admin-issued net-balance request remain
separate business records and are not interchangeable. Request creation is
serialized on the distributor row and rejects an active request in the other
workflow; direct balance postings reject an active net-balance request unless
they are posting that request with its own idempotency key, and legacy payout
initiation/recording also rechecks active unified requests to prevent
overlapping payments. Admin finance activity presents both request types and
unlinked posted balance settlements in one paginated history.

Completed distributor return/exchange logistics create source-linked payable
bills under the distributor accounting party, and those bills are included in
the same statement and unified settlement allocation flow as other open
distributor liabilities. Existing logistics entries held only in legacy
`AccountPayable` remain separately visible and block unified settlement until
resolved there. NCM return/exchange liabilities remain in Accounts Payable;
confirmed carrier charges are preferred over configured estimates, and
customer-paid NCM charges do not accrue as company payables.

Manufacturer post-production QA now enters `PENDING_ADMIN_ACCEPTANCE`; inventory
and production cost layers are recorded only after Admin accepts the reported
good-unit counts. Damaged/scrap counts are excluded from stock, production COGS,
recoverable input VAT, and the manufacturer payable; only accepted good units
are used to calculate the production bill. In that same transaction, accepted
good-unit value and input VAT is posted to inventory/input VAT against manufacturer payable only
when the manufacturer profile declares VAT with a 9-digit ID, the supplier invoice is
verified and dated, and the buyer's VAT registration was effective on the
invoice date. The idempotent production bill snapshots the manufacturer's PAN
or VAT ID and records the gross payable; supplier VAT that is not recoverable
is capitalized into inventory. The cost layer snapshots recoverability.
Delivery consumes that cost layer and relieves
inventory without accruing the payable a second time. Legacy stock with
delivery-recognized costs retains its existing
path. Manufacturer payouts allocate against production and delivery bills;
returns create supplier credit notes only when a delivery bill exists. New
distributor settlement requests without earning documents do not accrue AP from
the requested amount and remain blocked until historical earnings are
reconciled. Manufacturer, distributor, and generic payable payouts require an
active NPR Treasury account mapped to the correct cash/bank/wallet GL account.
Older distributor settlement requests retain their legacy payout lifecycle;
new Admin-issued requests reconcile COD and posted distributor payable
sources together through the party subledger.

Generic supplier-return credit notes are applied only to later-issued payable
bills for the same stable VENDOR party and currency. The serializable application
updates both documents, records paired offset allocations against the existing
return journal, and writes audit evidence without posting a second journal.
Admin can read a supplier-return reconciliation report; it only classifies
matched and missing/duplicate legacy evidence and does not backfill or reclassify
old supplier receivables.

Marketing-partner fee credits can be offset against a later open collaboration
invoice for the same partner and currency. The Admin endpoint is protected by
`finance:receivable_collect`; it verifies both source documents and their
posted 1130 journals, applies paired allocations in a serializable transaction,
and writes audit evidence without posting a second journal. Cash refunds of
unapplied partner credits are not part of this flow.

Manufacturer request availability reserves the remaining unpaid amount of
both `PENDING` and `PARTIALLY_PAID` requests. Manufacturer finance history is
available through a paginated, manufacturer-scoped endpoint, while Admin can
filter settlement requests by partial-payment status. Both histories enrich
each request with its payout attempts, treasury account, transfer and bank
evidence references, and the linked cash transaction and payment journal when
posted; this uses payout idempotency keys rather than ambiguous manufacturer-
wide cash references.

The settlement-request creation route uses the shared Decimal summary for exact
payable eligibility and requires a client-supplied stable idempotency key.
Request creation, availability validation, and audit-outbox evidence are
transactional; exact retries reuse the existing request and changed payloads
conflict. This increment has mock unit-test evidence only; it does not establish
persisted concurrency or source-to-journal reconciliation.

Manual local stock-transfer dispatch requires and stores the carrier contact
phone for follow-up by Admin, manufacturer, and distributor users. It posts
delivery expense 6430 and manufacturer payable 2160 together with an idempotent
shipment-linked payable bill.
Manufacturer logistics payouts allocate against these freight bills separately
from production bills; unmatched paid amounts remain explicitly unallocated.
Accounting Health reports source-scoped 2160 journal-to-bill comparisons for
accepted production requests and local freight shipments. It does not reconcile
legacy delivery-accrued costs, other manufacturer payable sources, or opening
balances, so the manufacturer payable control remains incomplete.
The same health report compares platform-funded customer-return and exchange
downgrade refund AP originals with their source-linked 2110 journal credits.
It displays paid and outstanding AP amounts but does not reconcile payment
clearing, distributor-funded refunds, legacy AP, or the full 2110 control.
For accounts receivable, it separately compares collaboration-fee invoice
totals, their receivable documents, and the 1130 invoice debits. Existing
document allocations are checked against the document balances and their linked
posted 1130 receipt journals. This does not establish a collaboration
collection workflow, cover unlinked or legacy collections, or complete the
1130 control. Return credits that exceed current-period fees are posted as
signed collaboration credit notes; zero-net adjustments issue without a
zero-value document or journal. Verified credit notes can be offset against
later open invoices for the same partner and currency through the
finance-controlled application flow. Cash refund of an unapplied credit remains
unsupported.

Marketing CPA redemption posts expense 6420 and partner payable 2170 with a
source-linked payable bill in the same transaction. The partner
`BENEFIT_REDEEMED` event stores the captured CPA rate and redemption reference;
the accounting poster uses that captured rate. Accounting Health compares
these source events with journals and bills to flag missing/duplicate records,
reversals, and mismatches. Older events without rate metadata remain unknown;
customer-claimed checkout rewards are not CPA accrual evidence. Admin Payables
lists these bills and supports evidence-backed cash-only payouts through
`MARKETING_CPA_PAYABLE`: initiation reserves an NPR mapped-Treasury balance;
confirmation atomically debits 2170, credits the mapped Treasury GL account,
records the cash movement and bill allocation, and audits the result. A failed
payout releases its reservation. Correcting a confirmed payout requires
returned-funds evidence and posts a linked reversal; it cannot be voided as
unexecuted. This flow does not calculate or clear TDS/withholding, discounts,
or fines; any amount not paid in cash remains open. The legacy
`MarketingPartnerSettlement` model is not used or backfilled. Historical
settlements and the full 2170 control remain unreconciled.

Manufacturer-to-distributor stock-transfer booking resolves the destination
branch from the distributor profile and validates origin and destination
against active `NcmBranch` records. A catalog-matched branch marked
`UNVERIFIED` is promoted to `VERIFIED` during booking; explicitly rejected or
unavailable branches remain blocked. The booking query must select the same
branch and status fields displayed in portal shipment views.

Manufacturer stock quantity edits are captured in the `ManufacturerInventoryMovement` ledger per size/color variant. Each stock-in or stock-out event retains before/after quantity, signed delta, required reason, optional note, authenticated actor, and timestamp in the same database transaction as the current inventory update. This follows established inventory audit practice of retaining adjustment history instead of relying on the latest on-hand balance alone.

Factory production receipts are not storefront inventory. `Product.stockQuantity` and each product variant's available quantity are synchronized only from unreserved balances at active distributor locations. Production completion therefore leaves storefront stock unchanged; dispatched stock remains unavailable while in transit; confirmed good receipt at a distributor makes it available. Allocation reserves distributor balances, and delivery/direct hub fulfillment consumes the reservation and on-hand balance through auditable ledger movements. Cancellation releases the distributor reservation. These transitions, direct hub sales, and evidence-backed distributor stock decreases recalculate the product projection. Startup reconciles the product projection from distributor ledger balances before the API begins listening.
The Admin inventory-ledger audit exposes bounded, read-only comparisons. The catalog projection report compares `Product.stockQuantity` and configured variant quantities against available platform-owned balances at active distributor locations. The factory report compares paged `ManufacturerInventory` rows with matching factory-location ledger on-hand quantities; it intentionally does not compare the two models' reserved counters or discover ledger-only rows with no legacy record. Product pages are limited to 100 and each balance scan to 10,000 rows; a reached cap marks the page incomplete instead of reporting matches. Neither report adjusts stock, verifies physical counts or legal ownership, nor replaces ledger-entry-to-balance reconciliation.

The legacy `POST /api/finance/record-operating-expense` accepts decimal-string monetary values and writes an `OperatingExpense` source, paid/payable split, Treasury cash movement, supplier payable and BILL allocation where applicable, journal, and audit event in one transaction. Exact idempotent retries reuse the source; changed-payload reuse conflicts. The posted-GL cash-flow report uses Decimal aggregation and decimal-string serialization. Selected expense/payable fields use fixed-precision Decimal storage under the P4.2 migration, but finance dashboard, tax-estimate, legacy operational cash-flow, and legacy settlement-history Number conversions, historical conversion evidence, and full source-to-subledger/journal reconciliation remain open. The staged migration was verified only in isolated `clothing_test`; it is not deployment evidence.

## 4. Request / Response Lifecycle

The backend uses a deterministic middleware pipeline:

1. Correlation IDs and API security headers are attached before request parsing.
2. Request logging and active-request tracking include preflights and parser errors.
3. CORS runs before JSON parsing and route auth; valid
   `OPTIONS` preflights terminate here without reaching authentication.
4. `express.json({ limit: "1mb" })` parses JSON payloads without retaining a
   duplicate raw-body buffer.
5. Cache invalidation and sanitization run before route handling.
6. Route authentication and authorization execute before controllers call
   services and Prisma.
7. Request-body failures return explicit 400/413 responses; a final error
   handler logs correlation and error identifiers, returns 403 for denied CORS
   origins, and avoids exposing internal exception details in 5xx responses.

`CORS_ALLOWED_ORIGINS` must contain the exact deployed portal origins. Existing deployment-specific portal URL variables are also accepted as fallbacks, and origin values are normalized before comparison.
Unconfigured origins are logged and receive 403 rather than being surfaced as
an Express-default 500. Keep this allowlist explicit; do not enable wildcard
origins or bypass it to fix a preflight failure.

## 5. Security and Authentication

### Auth model

The current implementation uses JWT-based access + refresh tokens and a session table (`AuthSession`) that tracks:

- `jti`
- `tokenFamilyId`
- `issuedAt`, `expiresAt`, `revokedAt`
- `tokenType` (`ACCESS` / `REFRESH`)
- account and IP metadata

The actual validation logic is in:

- `backend/middleware/unifiedAuth.js`
- `backend/config/jwt.js`
- `backend/config/cors.js`
- `backend/services/tokenService.js`

Refresh tokens are kept in portal-scoped HttpOnly cookies and are never returned in JSON or stored by the portals. For existing sessions created before portal-scoped cookies were introduced, refresh accepts the legacy `refresh_token` cookie only when the requested portal cookie is absent; the token's portal is still validated during rotation, which issues a scoped cookie and clears the legacy cookie.

Each portal keeps access JWTs in page memory, restores/refreshes sessions through the HttpOnly refresh cookie, and retries a failed protected request once with the rotated access token. Only non-secret refresh expiry metadata is stored in localStorage. Refresh requests require a non-empty, exact allowlisted Origin; HTTPS deployments behind a reverse proxy must preserve `X-Forwarded-Proto: https`, and `CORS_ALLOWED_ORIGINS` must include each portal origin. Refresh cookies are scoped to `/api/auth`, use `HttpOnly`, and are marked `Secure; SameSite=None` for production or forwarded HTTPS requests.

### Role and permission model

The schema includes:

- `Role`
- `Permission`
- `RolePermissionMapping`
- `AuthAccountRoleMapping`

Authorization is enforced through a centralized `authorize` middleware that resolves account permissions from the RBAC service and checks required permission strings such as `product:create`, `order:list_admin`, `delivery:admin_list`, `access:roles_read`, and `marketing_card:admin_manage`.

The built-in broad `ADMIN` role is synchronized by the seed for the active account identified by the required `ADMIN_EMAIL`; active role mappings for other Admin accounts are deactivated while their custom mappings remain. Seeding restores the configured owner account's `ADMIN` role and active status without resetting its password. Admin workspace membership is derived from each assigned role's `portalScope`, while effective permissions continue to come from the assigned role-permission mappings; this allows scoped custom Admin roles to sign into the Admin workspace without receiving the built-in role's permissions. Only that configured primary Admin can create Admin accounts, edit Admin profiles, assign Admin roles, or change Admin account status; the backend enforces this in addition to the UI restriction. The built-in `ADMIN` role is not assignable through user management. The configured owner cannot be edited, reassigned Admin roles, or deactivated through Admin user management, and there is no hard-delete route for Admin accounts. The seed fails closed if the configured owner is missing or inactive, and records role changes in both access-management audit history and the system audit outbox. Review existing Admin assignments and back up the database before running this seed in an established environment. Custom roles cannot receive the `all:function` authorization bypass.

The Admin UI additionally gates individual category, offer, review, and journal-reversal actions by their matching permission. These controls are only UX; backend route authorization remains authoritative. Generic journal reversal requires an authenticated actor and a reason and is restricted to `MANUAL_JOURNAL` entries, so source-backed transactions must use their originating correction workflow.

Portal users includes linked Distributor accounts through the distributor application list and review endpoints. Activation and suspension continue to follow the distributor status-transition rules; for manufacturer-distributor dual-role accounts, review changes only the Distributor role mapping and preserves the Manufacturer workspace.

The admin-only `platform:features_manage` permission protects changes to the singleton `PlatformFeatureConfig`. The public read endpoint supplies flags for storefront, marketing-partner, and distributor portals. Backend customer/distributor feature-sensitive card, loyalty, letter, and fulfillment endpoints enforce their flags; customer card/reward reads are retained while marketing cards are disabled, and checkout may use only an already-claimed, unexpired reward. For distributor order fulfillment, an active, unexpired card in the hub's available inventory must be attached before packing or delivery handoff; when no such card is available, fulfillment may proceed without one, and any expired linked card is cancelled and unlinked. Marketing Partner login and portal routes remain available when marketing cards are disabled. Client-side hiding is only the corresponding UX. Disabling letters skips the required-letter validation without deleting `LetterDelivery` or customer story-assignment progress, so the same persisted progression remains available when letters are re-enabled. IRD online billing has a master switch and a separate all-distributor-hubs switch, both disabled by default; the hub switch is effective only when the master is enabled. Tax-document queue and attempt creation reject work when the applicable switch is off, retaining invoice and reversal records for later. The switches do not configure the provider or submit bills by themselves.

The same permission protects admin updates to the singleton `StorefrontContentConfig`. Admins manage the canonical company/store name and optional light-theme/dark-theme logos there; the public endpoint supplies them to the storefront, Admin, Manufacturer/Distributor, and Marketing portals for shared identity, logos, and page titles. The customer storefront persists its selected theme in local storage and uses the matching logo in the header, footer, and browser icon; legacy `logoImage` remains a fallback. The initial company name is Pokhara Threads, and the branding migration updates only known legacy defaults while preserving custom names. The endpoint also supplies an uncapped ordered list of announcement messages, which the storefront displays together in its existing scrolling marquee; legacy primary/secondary fields remain synchronized for compatibility. It also supplies four fixed homepage carousel portals and up to four optional Explore Shop slides, three policy/benefit cards, footer description/contact details, About page content, and ordered sign-up Terms & Conditions. Carousel slide IDs and destinations are fixed; admins edit each slide's heading, description, desktop image, and optional mobile image. The storefront uses the mobile image below 768px and falls back to the desktop image when no mobile image is set; absent desktop images use the configured text wordmark or catalog imagery. Recommended source sizes are 1920 × 820 px for desktop/tablet and 1080 × 1440 px for mobile. Optional Explore Shop slides appear only after an admin adds them. The new-in-store and featured-product portals omit prices and discounts. Customer registration and social-profile activation require the current terms version and create an append-only `CustomerTermsAcceptance` record in the same transaction as account activation. Each record retains the exact accepted terms snapshot, SHA-256 version, server timestamp, source, IP address, and user agent. Long-form descriptions retain newline and paragraph whitespace through request sanitization and storefront rendering. Each benefit card stores its image URL, title, and description; uploaded images are checked by the secure image-upload middleware and stored in Cloudinary.

Newly generated marketing-card codes use the `PKR-` prefix; existing AAMA-prefixed codes remain valid for legacy cards.

Social-profile activation also creates an active `AuthAccount`, assigns the CUSTOMER RBAC role, and links it to the existing `User` profile in the same transaction as terms acceptance; login then uses the unified-auth account credentials. Code-verified legacy social profiles that were marked active without an `AuthAccount` can complete this linking flow. New emails entered during Admin direct-order creation are checked against unified accounts and legacy customer, Admin, manufacturer, and marketing-partner profiles. A valid email saved on the original Admin order is immutable during activation and subsequent Admin direct-order creation. If no email was saved, activation requires the customer to supply one; generated `@inactive.local` placeholders are never presented as customer email addresses.

Own Store campaign creation and public/organization card assignment use the additional `marketing_card:own_store_manage` and `marketing_card:custom_assign` permissions. Public, marketing-partner, and custom-organization Own Store cards are available to signed-in customers without a delivered-order ownership check only after the corresponding explicit assignment; generated but unassigned cards are not customer-eligible. The backend checks this assignment before code verification, QR scan, reward reveal/claim/activation, and again when claimed rewards are listed, applied at checkout, reserved for gift fulfillment, or handed to a customer. The first successful QR scan consumes a physical card; the backend rejects subsequent scans by the same or another account. The campaign's `maxScansPerCustomer` setting (default one) limits each account across those assignment types for the campaign lifetime, in addition to the weekly campaign cap of five; organization-assigned cards also have a two-per-organization campaign lifetime cap. Distributor-assigned Own Store cards follow a separate order-reward path: attachment records the distributor and order, and only the account on that delivered order can scan and claim the card. These distributor-issued cards are exempt from the weekly, campaign-account, and organization scan caps, so the same customer can claim a separate card reward from multiple eligible orders; each physical card remains single-use. Physical card stock is assigned to active distributors, with receipt and order attachment performed under distributor context. An attached fulfillment card is valid only while its campaign is active and both its campaign end date and card expiry date have not passed. If it becomes invalid before fulfillment, the old card is cancelled and unlinked, the distributor portal attempts to attach an eligible replacement from received stock, and fulfillment is blocked until a valid card is attached. Customer scan quotas and reward eligibility are enforced in backend services; `POST /api/marketing-cards/customer/claim-reward` claims eligible Own Store discounts, vouchers, and gifts, and `GET /api/marketing-cards/customer/rewards` lists unexpired claims for checkout along with the minimum-order and geographic criteria used to pre-filter ineligible discount/voucher options. Campaign creation validates whole-number benefit percentages, fixed quantities, and a combined percentage ceiling of 100; percentage shares are accumulated across generated cards rather than rounded independently for each batch. Generation and all assignment paths recheck campaign status, campaign end date, and card expiry within the transaction. Partner rejection is recorded as a card-scoped, idempotent `CARD_REJECTED_BY_PARTNER` event; it blocks subsequent customer and partner use without creating a redemption attributed to a possibly unrelated customer. Admin can review an active rejection in the card tracker and clear it through `POST /api/marketing-cards/admin/cards/:cardId/rejection/resolve`, providing a required 1–500 character reason. The backend removes legacy `REJECTED` redemption rows and appends `CARD_REJECTION_REVERSED` within one serializable transaction; the reversal references the rejection it clears, so state does not depend on timestamp ordering and a later partner rejection remains auditable and effective. Admin configures optional `MarketingBenefit.rewardValidityDays`; at claim, the backend snapshots `MarketingBenefitRedemption.rewardExpiresAt = claimedAt + validityDays`. The campaign `endsAt`, card `cardExpiresAt`, and reward timestamp are separate: campaign/card dates govern their existing attachment, scan, and unclaimed-card rules, while a claimed reward remains usable after those dates until `rewardExpiresAt`. Blank validity means no expiry. Legacy `MarketingBenefit.expiresAt` remains a deadline for new claims; the compatibility migration preserves its expiry on existing claimed rewards and backfills configured validity from each historical claim timestamp. A return suspension preserves the original claim timestamp and expiry. If a reward has already been used, an approved return prevents reuse but does not retroactively alter the completed downstream order.

Marketing-card QR tokens are deterministic HMACs of each card ID using `JWT_REFRESH_SECRET`; only the token hash is stored. The Admin print endpoint recomputes the original token and logs the print without rotating it. Legacy random-token cards cannot be reversed from their hashes; the print flow requires explicit confirmation before replacing an unused, unattached legacy card's QR, after which future reprints are stable. Keep `JWT_REFRESH_SECRET` stable while those cards need reprinting.

Checkout accepts a single explicit reward choice (`CARD`, `LOYALTY`, or `NONE`) and applies no reward when the choice is omitted. Card discounts are recalculated and validated from the claimed reward on the server, including its per-redemption expiry, while redemption is changed to `REDEEMED` in the same transaction as order creation. Card and loyalty benefits cannot be stacked; storefront and direct-hub loyalty reward uses are rechecked under a customer-row lock when their order is created and are counted only for active orders that actually applied a loyalty reward. Loyalty tier progress is projected from delivered, paid orders, deducts accepted return line values, removes fully returned/cancelled purchases, and counts a split checkout once. A physical Own Store card's gift benefit creates an entitlement only after the customer scans and claims that card; expired card-gift claims are excluded from checkout reservation.
Own Store percentage discounts may set an optional `MarketingBenefit.maxDiscountAmount`; checkout applies the lower of the percentage discount, that cap, and the eligible item subtotal.

Own Store `MarketingBenefit.productTier` and loyalty `CustomerLevel.productTier` accept `ALL`, `S`, `A`, or `B`. Checkout uses backend-loaded product tiers and applies discounts only to matching-tier line subtotals; free shipping and non-discount loyalty perks require at least one matching-tier product. Claimed card gifts stay pending until a matching-tier order can reserve them. Admin may edit Own Store reward definitions only while the campaign has no generated cards or batches, avoiding retroactive changes to issued rewards.

### MFA / portal rules

- Privileged-portal MFA is enabled by default and controlled by the backend `MFA_ENABLED` environment variable (`true` or `false`). When enabled, `isMfaEnforced()` and token validation require MFA across login, refresh, workspace switching, and authentication middleware. When explicitly disabled, privileged portals use password-only authentication and MFA challenge endpoints are unavailable. Notification configuration does not change the MFA policy; with MFA enabled, unavailable notification delivery prevents privileged sign-in.
- The code supports admin two-factor challenges and portal-specific authentication flows.
- Password-change enforcement is active for admin accounts with `mustChangePassword`.
- Admin, Manufacturer/Distributor, and Marketing Partner password changes use purpose-bound RSA-OAEP-256 + AES-256-GCM envelopes, require the current password, reject password reuse, and enforce an 8-character minimum with uppercase, lowercase, number, and special-character requirements. Configure `PASSWORD_ENCRYPTION_PRIVATE_KEY` as a backend-only RSA PKCS#8 private key of at least 3072 bits, or set `PASSWORD_ENCRYPTION_PRIVATE_KEY_FILE` to a protected key file outside the public web root; production and non-loopback environments must use HTTPS. The public-key endpoint reports `PASSWORD_ENCRYPTION_KEY_MISSING` when the backend process has no key and `PASSWORD_ENCRYPTION_KEY_INVALID` when the configured value cannot be parsed or is not a sufficiently strong RSA key. The envelope is transport protection, not a replacement for TLS or browser/XSS controls.

### Password recovery

`POST /api/auth/password-reset/request`, `/resend`, `/verify`, and `/complete` implement SMS-only password recovery for CUSTOMER, MANUFACTURER, DISTRIBUTOR, and DRIVER accounts. The backend `PASSWORD_RESET_ENABLED` environment variable controls the entire recovery flow and defaults to `true`; setting it to `false` blocks requesting, resending, verifying, and completing a reset, including challenges already issued. Requests require both the login email and contact number to match the same active account, and the account's primary role and active profile must match the selected portal; driver recovery additionally requires an active linked driver and active distributor. Alternate workspace roles do not authorize cross-portal recovery. Eligible and ineligible requests return the same generic response shape and message. Requests enqueue encrypted SMS through the notification outbox. Before creating the challenge or queuing SMS, the backend atomically enforces one request per rolling seven days and at most three per UTC calendar month. Quota limits suppress challenge creation while retaining the generic response; IP rate limits return HTTP 429 and cover request, resend, OTP verification, and completion.

Each challenge uses a cryptographically random eight-digit OTP (`crypto.randomInt`), persisted only as an HMAC-SHA256 hash bound to the challenge ID and password-reset purpose. The code is valid for `OTP_EXPIRY_MINUTES`, allows `PASSWORD_RESET_MAX_ATTEMPTS` attempts (default 5, range 1–10), and can be resent after `PASSWORD_RESET_RESEND_COOLDOWN_SECONDS` (default 60) up to `PASSWORD_RESET_MAX_RESENDS` times (default 3). Resend invalidates the previous code. Atomic conditional updates enforce one-time OTP verification and attempt limits. Verification issues a random, short-lived `tfaToken`; its lifetime is controlled by `PASSWORD_RESET_TFA_TOKEN_LIFETIME_MINUTES` (default 5, range 1–30), and only its keyed hash is persisted. Password completion consumes the token once, updates the bcrypt hash, and revokes all active account sessions in one transaction. The UI returns to the ordinary login flow; it does not create a session automatically. Password-reset and portal-MFA challenges have distinct purposes and HMAC domains. Development/test recovery is supported; driver production recovery is default-off and requires the explicit `PASSWORD_RESET_DRIVER_ENABLED=true` flag plus complete environment configuration. Admin driver provisioning remains blocked until production SMS delivery, shared rate limiting, and recovery operations are verified. The existing quota fields are in the checked-in `0_init` baseline; no new migration is required.

### Security features currently active

- CORS whitelist via `CORS_ALLOWED_ORIGINS` (comma-separated deployed portal origins) and built-in localhost allowances
- API `nosniff`, frame-denial, referrer-policy, and CSP headers; production responses also set HSTS
- JSON-body limits and sanitization middleware
- Auth rate limiting for login and public registration flows
- Session revocation and invalid-token checks
- Restricted token headers (`Authorization`, `token`, `adminToken`, `manufacturerToken`)

### Security caveats

- The repo explicitly warns in `backend/notifications/README.md` not to place real secrets in `.env.example` or frontend config.
- Some notification and incoming-SMS flows are disabled by default and intentionally require manual validation.

### Location-aware pricing and distributor assignment

Place-wise pricing is tied to the distributor selected by checkout, not manufacturer service coverage. The pricing layer canonicalizes the customer's Nepal province/district and matches a `LocationProductDiscount` by product, customer district, and selected distributor. Checkout selects the distributor from active hubs and distributor-ledger stock; manufacturer coverage and `ManufacturerInventory` do not affect this price. Split shipments resolve each product line against its own hub. The resulting distributor, district, discount, and unit price are frozen in the order snapshot. If the selected hub's stock changes after a place-wise discount is quoted, allocation does not silently fall back to another hub at that price; the order stays pending until it can be fulfilled by the priced distributor. Existing rules without a `distributorId` remain legacy all-distributor rules.

After creating a storefront or admin order, the order API waits for the distributor allocation engine. It first prefers one active distributor with sufficient platform-owned distributor-ledger stock for every requested product variant and quantity. If none exists but active hubs collectively cover the cart, it plans separate product orders by stock-bearing hub (splitting a variant quantity across hubs when required), then creates one independently assigned order and delivery per product/hub pair. Each product order stores only its own item lines; orders from one checkout share an indexed `checkoutGroupId`. The checkout's configured split-shipment fee is applied once to the group, with separate door-to-door and door-to-hub rates. Routing priority is: same registered district; exact configured service-district coverage; matching NCM pickup branch; same province; then any stocked active distributor nationwide. If no service areas are configured, the registered province/district remains the default coverage. This prioritizes a locally registered stocked hub over a remote hub that merely lists the customer district as a service area, so the route rate reflects the local hub's actual origin. Each tier is ranked by distributor quality rating, then rating count, then stable ID. Allocation uses only province, district, and NCM branch—not street address or free-form city proximity. Shipping quotes and final order creation use the selected `province` before the legacy `state` field and normalize district labels before calculating the route rate. When the likely distributor and customer are in the same district/service zone (including the Kathmandu Valley cluster), delivery is door-to-door only; otherwise customer checkout and admin social orders may select door-to-door or NCM door-to-hub pickup. Same-province, cross-province, and split-shipment door-to-door/door-to-hub tariffs are independently configurable in Shipping Settings. Order creation recalculates the selected method and fee server-side. Stock reservation and each `OrderAssignment` creation are transactional; there is no manufacturer fallback. If combined stock is insufficient, the API returns per-variant required and available quantities for active distributors. Distributor assignment history remains visible in the distributor Orders list after an order is placed on the delivery queue or handed to NCM; the assignment detail is read-only after queue handoff or carrier booking/delivery, and the status-update API rejects further fulfillment edits.

Customers and authorized Admins may start one return or exchange request from a child order in a multi-hub checkout. Customer endpoints verify ownership; Admin endpoints require the matching `returns:admin_create` or `exchange:admin_create` permission. The backend validates every child against the same checkout group, then creates one parent `CheckoutReturnExchangeRequest` and fans it out to the existing order-scoped workflows in one serializable transaction. Admins may override the customer return window, but both customer and Admin creation still require delivered orders and enforce remaining claimable quantities. Each child applies its own assigned-hub inventory, NCM or self-delivery route, refund/settlement payer, carrier legs, and accounting. A mixed NCM/self-delivery request is one submission but not one shared parcel or journal. Exchange replacement stock remains tied to that child's original hub; cross-hub replacement sourcing is not implied. The parent idempotency key and request hash make retries safe, while each child case remains independently reviewable and settleable.
An Admin with the dedicated `order:control` permission may explicitly select a distributor for a failed, unassigned online order. The endpoint requires an audit reason, validates the selected hub is active and eligible, reserves all requested variants transactionally, and does not fall back if that hub lacks stock. Admins may also reroute an existing distributor assignment from assigned/pending acceptance through packing, provided self-delivery has not been dispatched and no NCM pickup request has reached the carrier. A locally prepared NCM draft may follow the reassignment only when its submission is not ambiguous; the new hub must have a pickup branch. The assignment table exposes the control through the pre-handoff stages. This transaction reserves the target hub's exact SKU quantities, releases the source hub's matching reservation, synchronizes storefront stock, updates a prepared NCM draft, and returns any attached marketing card to `AVAILABLE` under its existing distributor ownership. The card-to-order link is removed, so the new hub must attach one of its own available cards before delivery handoff. The reason is recorded in the audit outbox. Any reservation mismatch, concurrent fulfillment change, or target stock shortage aborts the transaction. Manufacturer assignments and orders already cancelled or handed to a carrier cannot use this reroute operation. The existing distributor-priority allocation path is unchanged for automatic assignment and ordinary retries.

An Admin with `order:control` may update the delivery address of an active online or admin-direct customer order with a reason. The address update preserves unrelated customer/social-order metadata and records only changed field names in the audit log. Once an NCM order ID exists, Admin must use the NCM carrier redirect action; ambiguous NCM submission attempts also block a local-only address change. For active self-delivery manifests, the service updates pending/in-transit route-stop recipient/address snapshots in the same transaction and notifies the assigned distributor. A separate NCM carrier redirect synchronizes local order address and delivery charges only after the carrier accepts it.

Admins with `order:control` can also advance an assigned order through the next validated fulfillment stage from its control timeline. The endpoint requires a reason and uses the normal acceptance transaction when accepting an assignment, including manufacturer cost snapshots and production-layer allocation. Later stages reuse the fulfillment state machine, card/checklist prerequisites, gift allocation, and packing lifecycle based on the assigned hub type. Admin control cannot roll stages backward or alter carrier/delivery statuses; it is disabled once a delivery record exists. Each successful Admin stage update is recorded in the system audit outbox.

The admin financial dashboard calculates product COGS from accepted per-order cost snapshots first, then from production cost layers completed by the selected month (weighted by produced units) for distributor-fulfilled inventory. Approved manufacturer inventory cost is the next fallback, with `Product.costPrice` retained only for legacy products without approved cost records. Its live balance-sheet inventory value sums current on-hand stock in platform-owned inventory locations (excluding stock recorded as lost), valuing cost-layered units using their production COGS and falling back to `Product.costPrice` only for uncosted or legacy stock. Manufacturer-to-distributor transportation and logistics overhead is sourced separately from dispatched MANUAL `StockTransferShipment` records in the selected dispatch month: each shipment's `freightCharge` is counted once, and the detail identifies its local delivery partner and stock transfer. Order-level delivery/other-cost snapshots and weighted product cost-layer overheads are not used for this finance category; NCM carrier charges remain separate. The posted financial statement's account 6430 likewise excludes legacy per-order delivery-sale overhead journal lines; actual carrier settlements, local transfer freight accruals, and recorded delivery expenses remain included, with shipment freight booked once at dispatch. Recorded fixed and marketing expenses are itemized from the selected month's operating-expense records. The existing authenticated `finance:dashboard_read` route protects both summary and detail data.

The posted Profit & Loss statement recognizes COGS when a distributor-fulfilled order is delivered, not when production is approved or completed. Distributor receipt ledger movements retain the production cost-layer ID from the stock-transfer shipment allocation; self-delivery fulfillment and NCM delivery consume those received layer quantities, persist the consumed cost snapshot on the order for audit/history, pass the exact unit COGS and overhead into the delivery journal, and post the delivery sale and inventory relief in the same transaction. The self-delivery path must pass the full order and transaction client to the accounting poster. Transfers received before this provenance tracking was deployed remain uncosted in the ledger and are not backfilled with guessed production layers.

Admin selects the manufacturer, product SKUs and quantities, fabric/GSM, target date, and batch plan when creating a production order. The manufacturer submits per-piece pricing and batch expenses as a quote; the order stays out of production until an admin approves the quoted terms. The manufacturer then completes the required pre-production checks before starting, followed by post-production QA before stock receipt. Production quote terms capture VAT treatment as exempt, inclusive, or exclusive plus rate and supplier invoice reference. Admin approval records whether the invoice was verified. Production receipt recognizes input VAT only if the supplier invoice is verified and the business is VAT-registered at acquisition; otherwise VAT is included in inventory cost. The manufacturer payable remains gross. Cost layers retain the input-VAT recoverability decision so later registration cannot create a retroactive credit.

The Admin Tax Compliance page stores seller PAN/legal identity and effective `TaxRegistrationVersion` history (`UNREGISTERED`, `PAN_ONLY`, `VAT_REGISTERED`). Missing registration history resolves to `UNREGISTERED`. Output VAT requires both an effective VAT-registration window and an explicit effective `VatRateVersion`; missing rates fail instead of using a fallback. Delivered-sales and return journals resolve registration/rate by transaction tax point; unregistered delivered sales retain internal-only accounting snapshots. Customer-return VAT is reversed only when the order has an actually issued VAT invoice (paper invoice number/date or successful electronic issue); otherwise the full refund is posted to Sales Returns without an output-VAT reversal. Return VAT is derived from the issued invoice's recorded taxable and VAT amounts, not the current tax registration or a legacy return VAT snapshot. This same issuance check applies to confirmed-delivery and distributor hub-sale returns. Unpaid platform-funded customer-return and exchange-downgrade liabilities use control 2140; settlement checks the source journal so legacy 2110 refunds clear their original control. Customer refunds appear separately from supplier payouts in the financial-statement cash-flow details, while posted Sales Returns remain in contra-revenue account 4500. Paper-bill issuance and recording are rejected while unregistered and must match the effective registration type. Internal records do not generate or submit a statutory bill or connect to an IRD e-billing provider. Operating-expense input VAT remains unclaimed until Finance verifies supplier VAT identity, invoice evidence and amount reconciliation and confirms buyer registration on the invoice date; approval reclassifies VAT to GL input VAT. Manufacturer production VAT recovery also requires retained invoice evidence and buyer registration at acquisition. VAT return drafts exclude netting/payment journals, include opening input/output VAT credits, reconcile covered sales and partial purchase sources to the GL, and reject overlapping periods. Filing and later IRD amendments preserve the assessed amount/reference/reason and post linked balanced journals; these are accounting records only, not statutory submission. Other purchase sources, returns, opening balances, and any source/GL variance remain for accountant reconciliation. Admin date entry and report periods use date-only Bikram Sambat values (`YYYY-MM-DD`) with explicit `calendar: "BS"` semantics. The backend performs the authoritative conversion to Asia/Kathmandu day boundaries. Financial report ranges retain their BS default; single-date tax mutation endpoints without a calendar preserve their previous input interpretation for backwards compatibility. The same mapping is used for accounting reports, journal filters/manual entries, fiscal periods, tax/VAT effective dates, payments, paper-bill reports, filing periods, partnership profit-distribution periods, and loan start dates. Fiscal-year setup requires exact Shrawan 1-through-Ashadh-end boundaries and transactionally creates 12 continuous BS accounting periods from the configured mapping. Verify periods and all documents with a Nepal-qualified accountant before filing.

Corporate income tax estimates use the shared `corporateIncomeTaxService` and effective-dated `CorporateTaxPolicyVersion` records, not a built-in percentage. Admin policy versions support a base rate, progressive brackets, and validated context rules for user/taxpayer/location matching, rate overrides, discounts, and penalties. The Tax Compliance API accepts optional preview context; financial statements use the same policy resolver. Monthly projections annualize the monthly taxable-income run rate for bracket calculation and divide the estimated annual liability by 12. Missing policy is reported as unconfigured, and estimates are not filing assessments. Policy configuration must be reviewed by a qualified tax adviser.

Distributor delivery earnings are recognized for completed self-delivery assignments and completed direct phone orders, using the approved delivery compensation; assignments with a corresponding NCM `DeliveryOrder` never create self-delivery earnings. Hub walk-in sales accrue the separately approved counter-sale compensation under `COUNTER_SALE`, plus any per-unit `STOCK_TRANSFER` earning, posted to expense against distributor payable 2190. Admin rate-card revisions create versions rather than rewriting historical values. Physical acceptance of a hub-sale return creates idempotent compensation reversals: counter-sale earnings are prorated by returned merchandise value, and stock-transfer earnings by returned unit count, capped at the original payable less previous reversals. Payable credit notes and matching expense reversals follow those amounts. Credit notes offset open service-earning bills; unapplied credit remains in the subledger and is carried to future service-earning documents. A merchandise return does not reverse compensation for completed delivery assignments. Payouts allocate earning documents and clear 2190; legacy settlement records remain visible for reconciliation and are not double-accrued for new deliveries. Distributor service VAT is not claimed without verified supplier-invoice evidence.

Admins configure a per-distributor stock-transfer compensation per product unit on the general rate card. It accrues only after successful delivery, across NCM, self-delivery, direct phone orders, and hub walk-in sales; failed, stale, and repeated NCM events do not accrue it. The amount is additional to the configured channel-specific delivery or counter-sale compensation. Each earning snapshots its rate-card version, delivered unit count, and per-unit rate, creates an idempotent distributor payable, and posts to expense account 6440 against distributor payable 2190. A later merchandise return does not reverse completed-delivery compensation. Historical NCM-only `NCM_TRANSFER` earnings remain visible as stock-transfer compensation without being recreated.

The distributor rate editor exposes separate approved amounts for self-delivery/phone delivery and hub counter sales. The additive migration `20261101110000_distributor_compensation_channels` adds the counter-sale rate and tracks how much of each negative reversal has been applied to payable documents; apply it and regenerate Prisma Client before deploying the updated flow.

Delivered NCM COD creates party receivables against control 1170. NCM delivery status alone does not mark an order paid or COD collected. A recognized customer-collection status with a recorded sync timestamp may mark the customer payment; only a fresh (24-hour) `COMPLETED` payment status plus positive `codCollected` makes ordinary delivery COD selectable for remittance. Admin can select eligible waybills within a Kathmandu-local date range and create one NCM transfer request for the batch. Confirmation records one actual net deposit; carrier fees clear payable control 2180, shortfalls remain open against NCM COD receivables, and overpayments remain in suspense payable 2185 until reconciled. Exchange COD candidates and settlement validation also require a completed NCM payment status synced within 24 hours; the distributor refreshes this status from replacement-waybill detail at completion and can refresh it again from the exchange dashboard. The selected delivery links, batch journal, Treasury movement, and cash transaction are committed serializably. Accounting Health compares open NCM COD, distributor COD, NCM carrier-fee, and distributor-earning documents with controls 1170, 1190, 2180, and 2190 respectively. It also compares each stored GL account balance with journal-derived balances across posted and reversed journals; opening balances without posted journal support remain visible as variances. Its balance-sheet coverage registry enumerates the 23 configured control accounts and distinguishes source-scoped checks from legacy-partial, treasury-register-only, and not-reconciled controls; it does not infer a complete source balance. Legacy/opening balances are not auto-converted; Finance must review and approve a documented cutover. These checks do not reconcile all legacy and other-party documents, so overall accounting coverage remains partial until those sources are migrated and reconciled.
The same Accounting Health response includes a read-only `accountingDocumentIntegrityReconciliation` over all `AccountingDocument` rows. It checks document status/balance arithmetic, allocation totals, reversal links, and allocation journal references, and groups balances by side/source type (credit notes reduce net open balances). It is explicitly an integrity check, not a complete source-event inventory or a mapping of every document to a GL control; legacy `AccountPayable`/`AccountReceivable` coverage and overall AR/AP coverage remain partial.

Admin Treasury exposes `GET /api/finance/treasury-reconciliations`, `POST /api/finance/treasury-reconciliations/statement-preview`, `POST /api/finance/treasury-reconciliations/bank-statement`, and `POST /api/finance/treasury-reconciliations/cash-count`. Statement imports accept mapped CSV bank/wallet rows with either a signed amount column or debit/credit columns. Statement lines auto-match only a unique same-Kathmandu-date, same-signed-amount `CashTransaction`; a supplied bank reference must also exactly match a stored payment reference. Opening/closing balance continuity, unmatched statement lines, unmatched book movements, and adjusted closing variance are retained with the run. Cash counts compare to the selected cash account's current register balance and require a written reason for a variance over NPR 0.01. No route changes Treasury balances or posts journals; there is no independent-review step, and an imported statement remains evidence rather than proof of a complete bank reconciliation.

For NCM carrier fees, Accounting Health additionally matches each 2180 accrual journal to its payable bill, allocation, and 2180 debit in the linked NCM remittance journal. This is limited to the current NCM fee settlement flow; it does not establish historical carrier or broader 2180 completeness.

Fixed-asset depreciation uses a separate financial book and provisional tax-estimate book. The Admin obtains a preview for the current configured BS month; posting requires that preview hash to still match asset balances/settings and creates at most one run per period. Eligible days are pro-rated from the available-for-use date; the financial book uses the selected straight-line or reducing-balance method and its journal lines retain asset IDs. Tax-book estimates remain separate from GL. Existing balances are retained as opening balances, not retroactively recalculated. This per-asset estimate is not a Nepal IRD tax-block pooling or filing calculation and requires local tax review.

Accounting Health ties active fixed-asset gross cost and book accumulated depreciation to controls 1510–1530 and 1590 using the existing acquisition/disposal category map. It also checks arithmetic within the separate tax register, without comparing tax balances to GL or asserting statutory treatment. The check remains current-balance and source-scoped; physical existence, historical opening balances, and depreciation-policy approval remain outside its coverage.

The inventory check compares Account 1140 with current platform-owned `InventoryBalance` quantities and production cost-layer movements, counting only exact quantity matches with valid positive layer COGS. It flags unmatched/unvalued quantities and sensitive location types instead of using product retail/cost-price fallbacks. This source-scoped view does not prove historical or supplier-stock completeness, legal ownership, physical existence, or approved valuation treatment.

NCM batch corrections require a mode, reason, and external evidence reference. In one serializable transaction they reverse the remittance, carrier-fee and every variance-resolution journal; write compensating cash and negative allocation records; restore COD document balances; cancel the batch-only carrier-fee and overpayment-suspense documents; mark variance resolutions reversed; restore each delivery's captured pre-batch state; and mark the original batch `REVERSED`. Corrected deliveries can be included in later batches without deleting prior batch history. Corrections fail closed if a journal, document, allocation, treasury balance, or prior delivery state cannot be matched. Historical batch items created before prior-state capture cannot be automatically corrected.

Admins configure service districts through the Service-area coverage tab in Distributor Management. Saving coverage replaces that distributor's district list and records the change in the system audit outbox. Customers may submit or edit one distributor rating per delivered order through `POST /api/review/distributor/:orderId`; the endpoint verifies order ownership, delivery, and the assigned hub, then recalculates the distributor's aggregate rating inside the transaction.

Checkout shipping preview calls the same distributor-selection logic without reserving inventory. Only distributors with a valid registered province/district origin are eligible, even if their service-area coverage is configured; legacy manufacturer-linked distributors can resolve that origin from their canonical district city or NCM pickup branch. This keeps quoted and actual shipment routes resolvable. A hub with the full cart is preferred over split fulfillment, including when a higher-priority hub has only partial stock. Any distributor included in a checkout shipment plan is only a preference during final assignment: if its stock is no longer sufficient, allocation continues through the location tiers and assigns a stocked hub. Single-hub orders use the selected hub's route rate; split orders list the supplying hubs and use the admin-configured flat split fee once (unless existing free-shipping or loyalty rules waive it). Order creation reruns the quote and allocation plan server-side and persists the fee on one product order in the group. Existing district-only consumers retain their prior same-/different-district calculation when they do not provide a shipment origin.

Approving manufacturer distributor access copies the manufacturer's business name, phone, address, city, NCM pickup branch, pickup address/contact/window, and return instructions into the linked distributor profile. Distributor pickup verification starts as `UNVERIFIED`. Approval retains a valid existing distributor origin; otherwise it resolves the origin from the manufacturer's canonical district city, then NCM pickup branch, then the first active manufacturer location in province/district order. The origin is saved on the distributor and upserted as its initial service area so upgraded hubs remain eligible for stock-based allocation and route-specific shipping rates. Admins can edit the profile in Distributor Management; distributors can update business/contact/location and pickup details from the distributor workspace's Pickup Profile page.

A failed NCM courier-booking request must remain in a failed state (`submission_failed`, `failed_to_book_courier`, or equivalent) and must never be converted to a success label by the UI. The backend is the only component allowed to transition the delivery state to a successful carrier booking state.

Bulk stock-transfer NCM bookings use the documented `/api/v1/order/create`
payload; the optional NCM `vref_id` is omitted because NCM rejects the full
internal transfer identifier as too long. A confirmed NCM order ID is retained
as the shipment's dedicated NCM order ID and compatibility external reference.
Booking acceptance is `BOOKED`, with factory inventory and cost-layer quantities
reserved until the first pickup/custody event. That event atomically moves stock
to transit and consumes its reservations once; carrier delivery remains
separate from distributor receipt, inspection, and ledger posting. Shipment
webhook events are persisted idempotently, and normal manufacturer/distributor
tracking reads the database. Only admin reconciliation calls NCM status/detail
APIs and can recover a missed custody event. Production webhook authentication
requires the configured secret; `User-Agent` is not authentication. The
customer-delivery status mapper is case-insensitive, treats duplicate reports of
the current canonical state as idempotent across status casing even when their
event timestamp is older, and recognizes `Arrived at <branch>` while updating
the recorded destination branch. The Admin status comparison also returns a
normalized match result while preserving NCM's raw status. Ambiguous statuses
such as `Not delivered` remain queued for reconciliation rather than being
treated as a confirmed delivery attempt.
manufacturer can request an NCM return through the
documented vendor return endpoint; only NCM's vendor-return response confirms
that request, and returned units still require a distributor receipt/inspection.
The NCM freight quote and later carrier charge remain platform/admin settlement
data, not manufacturer or distributor payables.

## 6. Third-Party Integrations

Storefront checkout defaults to COD. Admin may record a separately received,
full-amount bank transfer or QR payment against an eligible storefront order
before carrier/driver handoff; this is a manually verified customer advance,
not an integrated payment-provider flow. Payment recording does not mark the
order delivered. No card-payment provider is integrated; unused Stripe/Razorpay
dependencies and configuration placeholders, and the legacy storefront
verification route, have been removed.

| Integration | Current usage |
| --- | --- |
| Cloudinary | Product media, contract uploads, partner media, uploaded assets |
| Nepal Can Move (NCM) | Customer delivery creation, webhook status updates, bulk stock-transfer booking/tracking/returns, and handoff reconciliation |
| RabbitMQ | Notification worker pipeline and durable queue setup |
| SMTP / Sparrow SMS | Notification worker configuration for email and SMS delivery |
| MySQL | Primary transactional database |

## 7. Operational Notes

- The backend runs on port `4000` by default; the four independent Vite apps use local ports `5173`, `5174`, `5175`, and `5176` (Marketing). Distributor operations share the manufacturer app; no separate delivery portal exists.
- `server.js` does not seed accounting reference data during startup. Run the guarded `npm run db:seed` command to idempotently initialize the standard chart, mappings, and version-1 accounting close checklist template; the seed does not create a demo Marketing Partner account.
- Delivered NCM and distributor self-delivery transitions enqueue a versioned, hashed `AccountingEvent` snapshot in the same transaction as the delivery update. The scheduled delivery-accounting worker claims due events with conditional updates, retries transient failures, and posts through the central journal engine; journal creation and event completion share a transaction. Accounting APIs expose unresolved event status; the Financial Statements endpoint additionally scans for eligible historical NCM deliveries with no event, sale journal, or COD accounting document. Recovery uses the existing maker-checker approval workflow and revalidates the delivery and absence of accounting evidence before enqueueing the idempotent sale event; it does not record cash. The statement UI also displays the AD date boundaries behind a BS range. The checked-in `0_init` baseline includes the event retry and claim fields. The historical ID `20261017000000_delivery_accounting_outbox_schedule` is absent from the repository; verify the target database independently rather than treating older “unapplied” notes as current migration status.
- The Admin finance dashboard exposes a `postedAccounting` summary calculated from posted `JournalLine` rows, while operational cost detail remains a separate analytical view. Use posted journal totals for financial statements; display unresolved delivery-accounting outbox events as exclusions rather than treating them as posted.
- General Ledger, Trial Balance, and posted Financial Statements responses include additive `reportBasis` metadata listing their posted/reversed journal statuses and stating that source completeness and subledger reconciliation are not established. The General Ledger supports optional `page`/`limit` detail pagination (maximum 50); full-period metrics remain complete, opening balances are aggregated in the database, and running balances continue across pages. Requests without pagination parameters preserve the complete legacy detail response. Each request is repeatable-read, but separate pages do not share a snapshot. The UI presents these limitations; the metadata is not evidence of persisted reconciliation.
- The legacy AR/AP-to-control comparisons use posted/reversed journal-derived balances for accounts 1130 and 2110 rather than the stored account balance snapshot. They remain `LEGACY_PARTIAL`: open legacy receivables/payables do not cover every operational source, do not all map to those two controls, and cannot establish complete subledger reconciliation.
- Posted customer returns and exchange downgrades debit Sales Returns (4500), which is subtracted from gross product, shipping, and collaboration revenue to calculate net revenue. Exchange upgrades credit product revenue (4100) only for the recognized price difference; equal-value exchanges do not change revenue. VAT adjustments remain on 2120, refund/collection settlement clears the relevant liability or receivable, and returned/replacement inventory cost is handled separately through COGS and inventory. The P&L is date-scoped to posted/reversed journals, so a return or exchange not posted to 4500 within the selected period will not reduce that period's revenue.
- The posted Balance Sheet presents debit balances in liability controls as review assets and credit balances in mapped asset controls as review liabilities, rather than displaying negative control balances as ordinary balances. This is a presentation-only reclassification; it does not post a GL journal or prove that the party-level balance is recoverable/payable.
- Admins configure Bikram Sambat years at `/nepali-calendar` by entering Baisakh 1's Gregorian date and the 12 month lengths. Current/future definitions can be edited by a finance-configure admin, but only future fiscal-year mappings can be deleted; the current and past fiscal-year mappings are protected from deletion. Saves and deletes run transactionally with audit events, and save validation enforces adjacent-year continuity and serializable writes. To correct a year blocked by a conflicting future mapping, delete the future mapping, correct the year, then re-add the adjacent year with a continuous start date. The backend derives dates and weekdays from configured anchors and retains the established converter for unconfigured years. Apply `20261107090000_nepali_calendar_years` and regenerate Prisma Client before deployment.
- Distributor COD/refund workflows depend on schema and migration state. Older notes cite `20261027100000_distributor_cod_and_return_cash` and `20261027130000_distributor_refund_receivable_netting`, which are absent from the checked-in migration history. Verify the actual target schema and `_prisma_migrations` records on an isolated copy; do not execute or mark either absent ID as applied.
- `npm test` in `backend/` runs unit/regression test files under `backend/tests/` sequentially; test files are isolated in individual Node test-runner processes and failures do not prevent later files from running. Tests that access the real Prisma database are opt-in with `RUN_DATABASE_INTEGRATION_TESTS=1` and must be run against an isolated, migrated/seeded test database because they create and mutate records.
- `operationalFlawsResolution.test.js` is database-backed and is gated by the sequential runner and a database-name check for an isolated test database. It intentionally does not delete prior test journals or fiscal years: deleting journal rows without reversing their stored account-balance effects corrupted balances in the local database.
- Startup now validates JWT configuration, awaits the database connection, Cloudinary setup, and standard chart initialization before opening the HTTP listener. Critical initialization failures are logged and cause a non-zero process exit instead of serving a partially initialized API.
- `sanitizeMiddleware` is called before route handling to reduce injection risk.
- API logs are produced in a structured way via `logger.request`; writes use an asynchronous bounded stream, and recent-log reads are bounded asynchronous tail reads. Sensitive metadata fields are redacted before file/console output.
- Requests receive a validated or generated `X-Correlation-ID`, which is available to audit events and returned to clients.

## 10. System audit history and performance

Business mutations enqueue a redacted `SystemAuditOutbox` record in the same Prisma transaction as the change. The background worker writes each event to `SystemAuditLog` and marks its outbox entry processed in one transaction; failed delivery is retried with bounded exponential backoff. This keeps audit processing off the HTTP response path while preserving transactional enqueueing. The worker is started only after critical startup initialization.

`recordSystemAudit` centralizes actor/request context, changed-field diffs, and sensitive-key redaction. Capture points include access-management changes, order fulfillment status transitions, product and manufacturer inventory adjustments, customer-return decisions/inspection/refund transitions, privileged authentication/MFA events, unsuccessful authentication, admin password changes, rate-limit denials, refresh-token reuse, and authenticated RBAC denials. Authentication, rate-limit, and RBAC signals that do not share a business transaction are enqueued asynchronously to avoid delaying their primary response; these signals are best-effort if the process stops before enqueue completion. Existing domain event/movement logs and legacy access-management audit records remain in place.

The protected endpoint `GET /api/admin/access/audit-logs` requires `access:audit_read`; CSV export at `GET /api/admin/access/audit-logs/export` separately requires `access:audit_export`. The list API supports bounded pagination and filters for date range, actor, entity, action, result status, and search; export is capped at 1,000 rows and CSV cells are protected against spreadsheet formula injection. `SecurityEvent` records are review signals, not confirmed breach determinations. Read-only page views and full request bodies are deliberately excluded.

RBAC permission resolution uses a per-process cache capped at 1,000 entries with a 2-second TTL. Access-management changes invalidate the relevant account or whole cache. The short expiry bounds stale permissions across multiple API instances; session validation is not cached. Admin audit-history query results are cached in the browser for 15 seconds, with a 20-query memory bound and an explicit refresh action.

General Prisma list/count/aggregate reads are cached only for the non-identity catalog models `Product`, `Category`, `SubCategory`, `Color`, and `ComboBundle`, using a separate process-local cache (5-second TTL, maximum 2,000 entries). Transactions and all other models bypass it. Prisma writes and successful HTTP mutation responses invalidate that cache.

Production authentication rate limits require `REDIS_URL` and use shared atomic counters for login, registration, and password-reset endpoints; the backend fails startup without Redis and returns an explicit 503 rather than silently falling back if the shared store fails. Marketing-card link, scan, and redemption rate limits also use the shared store in production and return 503 rather than falling back if Redis fails. Development may use bounded process-local rate limits. The optional shared Redis caches also use `REDIS_URL` and cover public product list/detail, category navigation/lookups, colors, subcategories, published collections, storefront content, platform feature flags, shipping configuration, canonical Nepal location lookups, NCM branch lookups, logged-in customer carts, customer marketing-card/reward and loyalty status, and portal notification pages/counts. Platform feature flags are loaded by all four portals; location/NCM lookups serve Admin, Manufacturer, and Distributor forms; shipping configuration serves the storefront and Admin order/shipping settings. Redis runtime tuning is controlled by `REDIS_CACHE_*`, `REDIS_CUSTOMER_CART_CACHE_*`, and `REDIS_PORTAL_NOTIFICATIONS_CACHE_*` variables documented in `backend/.env.example`: category enable flags, key prefix, per-namespace TTLs, entry/value byte limits, LRU bounds, command/connect timeouts, reconnect interval, and log interval. No Redis TTL, size bound, or timeout is substituted in code when an enabled cache lacks a valid setting; invalid configuration logs an error and disables Redis caching. The values in `.env.example` are examples to copy or override in the deployment environment. The separate process-local/browser caches described above are not Redis caches and retain their own implementation settings.

Redis response entries use hashed request keys and compressed JSON. Successful product, catalog, pricing, review, order, inventory, fulfillment, collection, feature-setting, and shipping-setting mutations advance a shared generation before the JSON response is sent; startup and startup stock reconciliation also invalidate it. Customer product/catalog reads bypass the storefront's separate 10-second browser response cache, so the next API request observes the current Redis generation. MySQL `User.cartData` remains authoritative; successful cart writes and checkout invalidate that user's cached version after persistence, product mutations invalidate all cached cart projections, and Redis expiry/eviction/outage falls back to MySQL without deleting the cart. Successful marketing-card, loyalty, order, return, distributor/manufacturer direct-order, delivery, and webhook writes invalidate customer-status cache generations; internal checkout and reward-eligibility calculations remain uncached and database-authoritative. Notification writes and read-state changes invalidate notification cache generations. Cache misses reload these projections from MySQL, and Redis outages fall back to MySQL. Prices, stock, authorization, and checkout decisions are never taken from these caches. Admin product projections, order-creation price resolution, personalized review responses, partner/admin card and campaign views, manufacturer/distributor inventory and fulfillment, and mutable order/financial data are not shared-cached because they are sensitive or change frequently. Order creation recalculates prices against the database regardless of any cached display quote. Redis is an optimization only: never use it for authorization decisions or sensitive session state. Invalidation refreshes the next API response; it does not push changes into an already-open page's React state.

Customer checkout bypasses the process-local Prisma query cache for product reads and location-price resolution. The `/api/product/resolve-prices` endpoint is not Redis-cached and returns `Cache-Control: no-store`; the order price snapshot is independently calculated from fresh database product and location-discount records.

Bulk list endpoints use `page` and `limit` query parameters. The shared backend defaults to page 1 and 12 records, caps requests at 50, and returns records once under the endpoint-specific response key plus `pagination: { page, limit, total, totalPages, hasNextPage, hasPreviousPage }`; avoid duplicating the list in a generic `data` field. The public storefront product list/detail responses use an explicit customer-facing projection and exclude internal product fields such as cost price and low-stock thresholds. Orders and transfers sort most recently updated first with their creation/request timestamp as a tie-breaker. The admin Orders, Delivery Monitor, manufacturer directory, Stock Transfers, manufacturer Factory Transfers, distributor inbound-transfer, and marketing-partner campaign screens send page parameters and render controls. Manufacturer and partner campaign search is applied before pagination; manufacturer details use an exact ID filter instead of assuming the requested item is on page 1.

Operational follow-up: the checked-in `0_init` baseline contains `SystemAuditOutbox`; older notes that instruct applying `20261005000000_add_system_audit_outbox` refer to an absent migration. Verify target schema and migration history before deploying audit endpoints or workers. Run the RBAC seed as appropriate for the target, monitor outbox entries in `PENDING`/`FAILED`, and establish retention, archival, and alerting policies before production audit volume grows. See [Security, Data Flow, and UI Audit](SECURITY_DATA_FLOW_AND_UI_AUDIT.md) for the static flow map, security observations, limits, and deployment checks. Client-bundled AES settings and browser local-storage access tokens remain security follow-ups; they are not a substitute for TLS or XSS controls.

The checked-in `0_init` baseline includes `Order.updatedAt`. Older notes citing `20261011203000_add_order_updated_at` refer to an absent migration; confirm that the target database has the column and the required order-list indexes before deploying queries that sort by it.

## 8. Business domain map

The backend is not just a CRUD API. It contains domain logic for:

- product catalog and stock
- customer cart and checkout
- order assignment and manufacturer acceptance
- NCM delivery creation and recovery
- customer returns and exchanges
- marketing card generation and redemption
- accounting journals, liabilities, and tax records
- notifications and multi-portal access control

This makes the backend the actual business service layer for the project rather than a thin wrapper around a database.

## 9. Customer return and exchange lifecycle

- Customer and admin requests are validated against a delivered order and purchased quantities. The backend records the cause and an idempotency key; customer input never calls NCM directly.
- Customer-created return/exchange requests require 1–5 JPG/JPEG/PNG images, each at most 8 MB. Uploads require a matching filename extension and MIME type, valid decoded image content, and private authenticated Cloudinary storage. The request event history appends evidence rather than replacing it. Admin can request more proof while a request is pending; customers may append images only in `AWAITING_CUSTOMER_EVIDENCE`, which returns the case to Admin review. Rejected requests release their item claim and can be resubmitted as new cases. Customer/Admin list APIs return short-lived signed links; private asset IDs and content hashes are not returned.
- Each product has an Admin-configured 0–365 whole-day customer return/exchange window (default 7; 0 disables customer requests). Order-item snapshots preserve the policy at purchase; for legacy items without a snapshot, customer order history uses the current product setting. The eligibility deadline starts at confirmed delivery. The backend enforces the deadline for both customer return and exchange APIs; Admin-created cases record the override and bypass both product and hub-sale return-window checks. Product edits do not rewrite existing order snapshots.
- Return and exchange creation lock the same order row before reading claims, so concurrent cross-type requests cannot claim the same purchased units. Active requests and completed exchanges/refunds reduce each variant's remaining quantity; rejected or cancelled requests release it. Admin eligibility and the storefront form use the same per-item availability, while the transaction remains authoritative.
- Admin return creation accepts either the internal order ID or public `orderReference`. `GET /api/returns/customer/admin/order/:orderIdentifier` requires `returns:admin_create`, verifies delivery and return routing, and returns purchased variants with quantities still eligible for return; the admin create handler must not scope the order lookup to the administrator's user ID.
- A return request suspends the marketing reward linked to its order immediately. The request event snapshots card/reward status and whether a partner or Own Store benefit was already provided/applied. Admin rejection restores the prior reward state; suspended benefits cannot be claimed at Own Store checkout, reserved/delivered as a card gift, or redeemed by the partner. Historical redeemed totals retain partner benefits already provided before suspension.
- Exchange requests snapshot the same card/reward status for Admin review but keep the original card and reward with the exchange. A scanned/redeemed card does not block the exchange, the return pickup does not cancel the card, and no new card is required for the replacement. The exchange lock is released on rejection or completion.
- The original completed delivery channel determines the handler: NCM-delivered orders route both returns and exchanges through NCM; `SELF_DELIVERY` orders route to the distributor on the original `OrderAssignment`. Admin approval is the dispatch gate, and the admin panels display this handler before approval.
- NCM return approval requires the original delivery's customer address and assigned distributor. It creates a separate return shipment using `/api/v1/shipping-rate` and `/api/v1/order/create`: the customer's NCM branch is the origin, the distributor's configured NCM branch and receiving address are the destination, and Admin chooses customer doorstep pickup (`Door2Door`) or customer branch drop-off (`Branch2Door`). The customer pickup contact/address is included in the documented instruction field, limited to NCM's 100-character maximum; `vref_id` uses a compact reference. Pickup and drop-off waybill IDs are stored separately from `originalNcmOrderId` and reconciled as distinct legs. NCM 4xx/rejection outcomes are retryable; timeouts or an accepted response without a usable ID require Admin to investigate NCM and record the confirmed waybill ID before the linked stock transfer is created. Pickup/delivery milestones move return inventory into transit/receipt; inspection posts good, damaged, or missing quantities through the return-linked `StockTransfer` receipt and ledger. Refund payer is selected per return: the company-funded path creates a customer payable; the NCM-funded path requires successful pickup status and creates a return credit against the next NCM remittance. NCM return freight is separately payable only after exact order-detail charges are verified; unresolved fees stay visible without accruing an estimate. A later return does not reopen or reverse the original delivered order's COD/remittance.
- If NCM has returned a valid waybill ID but local stock-transfer linking fails, the attempt preserves that ID and stays unresolved; Admin must resolve it as an existing NCM booking and link that waybill rather than retrying order creation.
- NCM exchange approval records only the decision. The assigned distributor submits two standard `/api/v1/order/create` bookings with replacement package weight, description, and delivery instructions. The return is zero-COD to the original distributor and the replacement is addressed to the customer with Admin-approved COD capped at the positive net settlement. Standard create payloads use compact NCM-safe vendor references and instructions no longer than 100 characters. Both labels are verified before tracking. The return ID is persisted immediately, so confirmed rejection of the second order retries only that missing leg; ambiguous outcomes require NCM reconciliation before retry. Downgrade exchanges still wait for exact distributor refund evidence. Admin reconciliation replays both legs' full timestamped histories oldest-first without a fixed history cap. Invalid entries are reported as skipped, with a warning in Admin. On the return leg, `Sent to Vendor`/`Returned to Vendor` or generic `Delivered` after a pickup milestone enables warehouse inspection; generic delivery before pickup does not. Confirm provider status semantics with NCM before relying on them operationally.
- Approved distributor returns are assigned to the original distributor for receipt, QA, inventory adjustment, and return accounting. Admin selects and locks the refund payer during approval; Hub Visit returns are always distributor-funded. A partial return does not change the original order or assignment to `Returned`; that state is set only when the current and previously completed returns cover every purchased variant quantity. Approved distributor exchanges reserve replacement stock from that distributor's ledger; the distributor receives and inspects the returned units, dispatches the reserved replacement, then requests and verifies a customer-bound OTP during handoff before marking it delivered. Neither distributor route calls NCM.
- `ReturnExchangeNcmAttempt` stores each carrier request, response, HTTP result, error detail, and timestamps. Available NCM charges and the selected payer are stored on the case.
- NCM read-only HTTP 5xx requests retry up to three times by default; return-waybill creation and legacy vendor-return writes are sent once to avoid duplicate side effects. Every attempt is included in the case audit. Timeouts and other ambiguous write outcomes are not blindly retried and require Admin reconciliation.
- For unchanged full-order exchanges, because `exchange-create` accepts only `pk`, the backend attaches the recorded return cause and replacement plan to the new `ven_order` using NCM's order-comment endpoint; changed/partial exchanges instead create two standard orders with approved item summaries.
- Return webhook milestones include Pickup Complete, Sent for Delivery, Dispatched, Arrived, and Delivered; updates are applied monotonically. Customer-return statuses are matched against their pickup/drop-off waybill IDs. A recognized return status advances the request to distributor receipt; the assigned distributor records item quantities through the linked stock-transfer receipt and is notified of booking/arrival. Only exact NCM order-detail charges create a merchant payable. Missing exact charges are explicitly unresolved, quotes are not booked, and Admin reconciliation can retry exact-charge lookup after the workflow completes.
- NCM rejection is failed/retryable, not success. Ambiguous outcomes must be reconciled before retrying.
- Return webhooks use a separate state machine and match the new return-waybill ID after NCM booking is confirmed. Once NCM confirms the distributor receipt milestone, the assigned distributor records good/damaged quantities through the linked `StockTransfer` receipt; ledger movements and discrepancies are recorded atomically. Admin subsequently finalizes return accounting/refund without a duplicate stock receipt. Admin-funded returns create the customer payable at approval, with the matching sales/VAT journal posted at inspection or final accounting; distributor-funded self-delivery returns do not create that payable. An explicit NCM-to-Admin takeover may stage the unpaid customer payable after distributor receipt only when both current NCM labels report zero COD and no inspection, accounting, or payment has started. A return closes only after settlement.
- Admin exception resolution automatically retries eligible NCM exchanges only after an explicit NCM rejection or a recorded waybill-normalization failure; unknown creation outcomes must be reconciled first to prevent duplicate NCM orders. A return can be closed only before pickup/transit/receipt evidence; an exchange can be closed only before physical handoff, replacement dispatch, or delivery, and NCM closure requires both carrier legs to be explicitly stopped. New NCM and distributor exchanges reserve replacement units from the distributor ledger and consume them at carrier/distributor dispatch. Received originals and physically recovered replacements move through a non-sellable `RETURN_HOLD`; Admin recovery records exact SKU quantities, inspection condition, and evidence, then moves good units to distributor stock and damaged units to the damaged location with an open discrepancy. Admin can dispatch a held original item to the customer with shipment tracking and must confirm delivery with evidence. That confirmation reverses any verified, unposted exchange collection/refund through a balanced customer/distributor journal and corresponding receivable/payable documents. An inspected exchange with no delivered or unrecovered replacement can instead be converted to the ordinary return/refund workflow; held originals are disposed to sellable/damaged inventory in the same transaction as return accounting. Legacy NCM exchanges without the distributor-ledger source marker retain their manufacturer-inventory path and must be explicitly reconciled rather than silently migrated.
- Admins configure separate NCM/distributor return and exchange logistics settlement rates in Shipping Rate Settings. The selected rate is snapshotted at approval, is not charged to the customer, and becomes an accounts payable to NCM or the original distributor only when the logistics workflow completes. The NCM-reported carrier charge remains a separate actual-charge record. The NCM COD settlement list shows open delivered NCM return/exchange logistics payables as non-selectable references for the Accounts Payable workflow; they are not included in COD remittance totals. For ordinary delivery COD rows, the recorded NCM delivery charge supplies the carrier fee when the financial-settlement row has no actual fee.
- For distributor self-delivery returns, Admin selects the immutable refund payer at approval; Hub Visit returns are forced to the selling distributor. Admin-funded approvals create the customer `CUSTOMER_REFUND` payable, and inspection posts its matching sales/VAT journal; Admin settles that customer payable before completing the return. Distributor-funded approvals create no customer refund payable. An unpaid legacy Admin payable is conditionally cancelled when the distributor is selected, while any paid or applied amount blocks the transition for reconciliation. The approved amount is shown to the distributor; any proposed amount change is held for explicit Admin approval before payment, and payment evidence must match the final approved amount exactly. Admin verification then posts the sales/VAT reversal against distributor control 2190 and creates an accounting-party payable document; later distributor settlement clears that payable rather than paying the customer again. Backend guards prevent either payer's accounting path from running on the other payer's return. Inspection separately posts the returned-item cost adjustment in the current period: restockable goods debit inventory and credit COGS; defective goods debit account 5500 (damaged/scrap loss) and credit COGS. The inspection journal has its own idempotency key and `CustomerReturn.inventoryAccountingJournalEntryId`; refund journals are recorded separately, preventing duplicate cost reversals. Distributor inspection is rejected if the original unit cost is missing or invalid. Returned-item cost uses the original order cost snapshot; replacement COGS uses the cost captured when the exchange is requested. Return credit-note references remain linked to the refund journal.
- Self-delivery return receipt uses the scanned serialized unit IDs and moves all units first into a non-sellable distributor `RETURN_HOLD`; inspected-good units then move to distributor stock and inspected-damaged units move to `DAMAGED` with an open discrepancy. Both legs use stable return-specific ledger idempotency keys, and the storefront stock projection is synchronized inside the same transaction. This preserves the original QR unit identity for resale and prevents damaged units from being sold.
- Manufacturer damage claims are an optional downstream recovery path for open damaged discrepancies from a customer return or exchange. Claim submission snapshots manufacturer cost and moves the discrepancy to `UNDER_REVIEW` without moving stock; manufacturer evidence and Admin review are stored separately. Only an Admin-approved credit can create the manufacturer payable reduction and supplier-credit journal/document. A physical-return shipment is consolidated per claim, remains `PREPARING` until dispatch is explicitly recorded, and uses the canonical `STOCK_TRANSFER` ledger reference and line counters. Manufacturer receipt records per-SKU counts: received items move into the manufacturer's `DAMAGED` location, while short counts create an open discrepancy at the transit location, set the transfer to `DISCREPANCY`, and keep the claim in `RECEIPT_EXCEPTION`. Unreceived units are not written off automatically. Admin can record evidence-backed investigation notes at `POST /api/returns/damage-claims/admin/:id/receipt-discrepancies/:discrepancyId/reviews`; this marks the discrepancy `UNDER_REVIEW` but does not close it or move stock. Once every shortfall has an investigation note, `POST /api/returns/damage-claims/admin/:id/receipt-exception/approve-writeoff` explicitly moves the shortage from transit to the manufacturer's `LOST` location and closes the claim. It posts no additional COGS journal because damaged-return cost was already recognized during customer-return/exchange inspection. Full receipts resolve the source discrepancy and close the claim. An approved replacement is created by Admin as a separate `MANUFACTURER_REPLACEMENT` stock transfer; preparation hard-blocks insufficient good factory stock, and manufacturer dispatch plus distributor receipt remain the only execution path. Distributor discrepancies during replacement receipt do not close the claim; full distributor receipt closes it. Repair remains separate and does not move or replace inventory automatically. This claim process does not replace the distributor's original QA/restock workflow.
- Accounting Health source-matches platform-funded customer return refund payables (`CUSTOMER_REFUND` / `SALES_RETURN`) and exchange downgrade refund payables (`CUSTOMER_EXCHANGE_REFUND` / `ORDER_EXCHANGE`) against their 2110 journal credits. This original-obligation check does not reconcile AP payments or the full AP control.
- Admin approves a customer exchange charge per request (zero is valid). The product price difference compares saved original and replacement item unit prices, not return-refund discount allocations. The signed customer settlement is this difference plus the VAT-inclusive charge: a positive net amount is collected, a negative net amount is refunded, and zero requires no collection/refund. The charge is posted separately to delivery revenue with output VAT; the signed net amount drives the collection/refund control account and distributor subledger.
- For self-delivery exchanges, the distributor records exact-amount evidence for the net customer collection/refund in `DistributorCashEvent`, and Admin verifies it before delivery/completion. The distributor must also request a short-lived OTP sent to the exchange customer's phone and submit that code in the same transaction that completes delivery; the challenge is bound to the exchange, order, and distributor, has bounded attempts/expiry, and is consumed atomically. Secure SMS or `OTP_SERVER_SECRET` misconfiguration blocks issuance and delivery. For an NCM exchange with a positive net amount, Admin enters replacement-waybill COD up to that net amount; any uncollected remainder is waived. The waiver allocation applies to both positive and negative item-price differences, so COD/revenue recognition matches the approved amount when exchange charges offset a downgrade. A zero-COD replacement is marked `NOT_REQUIRED` and does not require carrier payment confirmation. The vendor-return leg remains at zero, and Admin verifies the replacement label before the system reports successful NCM submission. At replacement delivery, only the entered COD amount becomes an NCM receivable and is credited to NCM Exchange COD Clearing 2186 until exchange accounting completes; waived value is excluded from the recognized exchange price/charge and VAT. Delivered exchange COD is a first-class NCM settlement-batch candidate and can be reconciled in a mixed batch with ordinary NCM deliveries; batch correction reopens the receivable by reversing its allocation. Exchange COD requires an actual bank receipt and cannot use the ordinary transfer-request flow. A negative net amount still requires the original distributor's exact refund evidence and creates a distributor payable. Admin settles that exchange-sourced payable through the distributor Finance payout/allocation path; the dedicated refund-payout event links to the exchange request, while a unified settlement event links to its settlement batch and allocates the payable document. The NCM exchange-create call accepts only the original order ID (`pk`); the replacement COD is applied and verified on the generated waybill using the documented redirect API.
- Before exchange delivery or settlement, Admin can adjust a customer return's approved refund or an exchange's signed self-delivery settlement with a required reason. Return refund changes recalculate the VAT refund snapshot and are blocked once return accounting or payment starts; they never change NCM return-waybill COD, which remains zero. NCM exchange COD changes are capped at the approved net collection, blocked after dispatch/delivery or settlement, applied through the NCM redirect API, and verified against the replacement label before saving. An ambiguous carrier update is retained in `ReturnExchangeNcmAttempt` and holds replacement delivery until reconciliation; self-delivery settlement overrides are included in exact payment-evidence checks and exchange accounting.
- New NCM and self-delivery exchange replacements use the original distributor's ledger reservation and are consumed when carrier/distributor custody begins; only legacy NCM rows without `replacementInventorySource = DISTRIBUTOR_LEDGER` retain the manufacturer-inventory path. The distributor must receive and inspect original items before dispatch on self-delivery. Inspection accounting preserves per-unit Good/Damaged splits even when the same variant has mixed conditions. Across both routes, physical originals first enter transit and non-sellable `RETURN_HOLD`; after completion/conversion, good units move to distributor stock and damaged units move to `DAMAGED` with an open discrepancy.
- Complete unchanged NCM exchanges use `exchange-create`; partial returns, different products, and changed variants use two standard NCM orders with approved item summaries, a zero-COD customer-to-original-distributor return, and a distributor-to-customer replacement. Both strategies reserve the approved replacement SKU internally and verify waybill recipient/COD before tracking. The NCM exchange accounting described above applies to either booking strategy; carrier freight remains a separate merchant cost.
- Existing processed return rows are preserved as `LEGACY_PROCESSED`; new requests use the reviewed lifecycle rather than the old immediate refund/restock route.
- Admin supplier-return debit notes use a stable request key and commit the return, stock deduction and `StockLog`, AP credit note or supplier cash receipt, balanced source journal, and audit outbox in one serializable transaction. Credit-note settlement reduces supplier AP (2110); cash-refund settlement requires an active NPR Treasury account mapped to an active GL account. Input VAT reversal is explicit and requires an original supplier-invoice reference; the system does not assume a rate. Supplier identity uses a stable entered reference when available, otherwise a normalized supplier-name key until a canonical supplier profile exists. Vendor credit-note allocation against future bills is not yet implemented.
- Supplier returns for products with positive inventory-ledger balances require the exact active SKU and an active platform-owned `ADMIN_HUB` or `ADMIN_HUB_PENDING_VAT` source location. The return removes only unreserved stock through an idempotent `SUPPLIER_RETURN` ledger movement in the same serializable transaction as the legacy `Product.stockQuantity` projection, `StockLog`, and accounting journal. Products without positive ledger balances retain the aggregate legacy stock path; a product with ledger stock but no eligible Admin Hub balance is blocked rather than allocated to an unrelated location.
