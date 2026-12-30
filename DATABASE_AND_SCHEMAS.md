# Database and Schemas

## Security and infrastructure notes

Portal API access uses session-aware JWT authentication, workspace context, and backend RBAC; there is no shared-secret browser request-signature layer. Browser `VITE_` variables are public build-time configuration and must never contain credentials or private keys. Password envelopes use a backend public key and keep the corresponding private key server-side.

Portal API origins are supplied through `VITE_BACKEND_URL`; Vite rejects URLs containing credentials, a path, query, or fragment, and production requires HTTPS. `CORS_ALLOWED_ORIGINS` is backend environment configuration. `Admin.phone` has no hardcoded default in the current schema or seed; the baseline migration remains unchanged for checksum compatibility, and the follow-up migration drops its prior database default.

### Application-level PII encryption rollout status

The backend uses versioned AES-256-GCM through Prisma middleware for mapped
identity/contact fields, customer and portal profiles, OTP and notification
destinations, authentication identifiers, return/exchange/accounting snapshots,
delivery recipients, and selected PII-bearing JSON snapshots. Portal pickup
addresses and instructions, distributor street/landmark details, and driver
license/vehicle identifiers are included; province, district, and other
query-critical routing fields remain available to the backend. Prisma writes
encrypt mapped values and Prisma reads decrypt them. Exact-match fields use
separate keyed HMAC blind indexes; their values are not searchable by partial
text in MySQL. Raw SQL bypasses Prisma middleware and requires explicit
handling. Notification providers necessarily receive the decrypted destination
to deliver a message.

Production startup requires `PII_ENCRYPTION_ENABLED=true` and a valid key
configuration. The schema migration must be applied before enabling the runtime.
For an existing database, use the guarded staging-only backfill and verify every
mapped scalar and JSON field before deployment; never run it against production
as part of this task. The backfill requires an explicit maintenance-database
authorization, an independently verified staging database profile including
MySQL server UUID, a confirmation token, a maintenance window with customer
writes paused, and matching `DATABASE_URL`. Use
`node scripts/backfillPiiJson.js --verify` with
`PII_JSON_BACKFILL_CONFIRM=VERIFY_STAGING_PII_JSON` for read-only verification;
write mode requires `PII_JSON_BACKFILL_CONFIRM=ENCRYPT_STAGING_PII_JSON` and
`PII_JSON_BACKFILL_MAINTENANCE_WINDOW=1`.

Encryption keys are backend-only secrets: `PII_ENCRYPTION_KEYS` is a JSON
key-ID-to-32-byte-key ring, `PII_ENCRYPTION_ACTIVE_KEY_ID` selects a key in that
ring, and `PII_BLIND_INDEX_KEY` is a separate 32-byte key. Put actual key
material in a secret manager or ignored local `.env`, never in source control,
portal builds, or `.env.example`. `ADMIN_EMAIL`, `ADMIN_SEED_PHONE`, and name
seed inputs remain plaintext environment inputs; Prisma encrypts the database
values. Keep prior encryption keys available to decrypt existing records.
Application encryption does not replace MySQL, storage, or backup encryption.
This implementation has not been validated against staging or production.

## 1. Database Engine and ORM

The project uses:

- MySQL as the primary transactional database
- Prisma ORM as the schema, migration, and query layer
- `@prisma/client` for typed database access from the backend

The primary schema definition is in:

- `backend/prisma/schema.prisma`

The schema currently contains a large multi-domain model set, including auth, product catalogs, finance, delivery, returns, marketing cards, manufacturer inventory, and access management.

### Migration provenance and deployment checks

The checked-in migration history starts with `0_init` and then applies the
forward migrations in `backend/prisma/migrations/`. The initial baseline already
contains several structures that older rollout notes attribute to migration IDs
that are no longer present, including password-reset quota fields,
`SystemAuditOutbox`, and the scheduled `AccountingEvent` fields. Those historical
IDs are not executable migrations in this repository. Their presence in the
baseline also does not prove that any deployed database has those structures.

Before deploying, inspect the target database's `_prisma_migrations` history
and compare its schema with the checked-in Prisma schema and migrations using an
approved isolated copy. If history or schema differs, stop and prepare a reviewed
forward migration and recovery plan; do not mark a migration applied based only
on its name, edit an already-deployed migration, or use `db push`, `db:sync`, or
`db:reset` to reconcile production.

Storefront merchandising collections use the additive
`20261206091500_storefront_merchandising_collections` migration. Apply it and
regenerate Prisma Client before deploying the collection API or portal changes.

## 2. Core Model Families

| Domain | Representative models | Purpose |
| --- | --- | --- |
| Authentication | `AuthAccount`, `AuthSession`, `Role`, `Permission`, `OtpChallenge`, `AdminTwoFactorChallenge`, `AuthAuditLog` | identity, sessions, RBAC, MFA, audit |
| Users & profiles | `User`, `Admin`, `Manufacturer`, `Distributor`, `DeliveryDriver`, `MarketingPartner` | customer and portal profiles; `DeliveryDriver.accountId` is the optional unique link for restricted driver authentication; `User.isDisabled` and its audit metadata retain an administratively disabled customer identity |
| Catalog | `Product`, `Category`, `SubCategory`, `Color`, `StorefrontCollection`, `StorefrontCollectionProduct`, `ComboBundle`, `Review`, `SpecialOffer` | products, variants, merchandising collections, bundles, reviews |
| Orders | `Order`, `OrderAssignment`, `DeliveryOrder`, `DeliveryEvent`, `DeliveryComment` | ordering, fulfillment, shipping lifecycle |
| Returns & exchanges | `CheckoutReturnExchangeRequest`, `CustomerReturn`, `CustomerReturnEvent`, `OrderExchangeRequest`, `OrderExchangeEvent`, `ReturnExchangeNcmAttempt`, `DeliveryReturn` | a multi-hub customer submission links independently processed child returns/exchanges; each child retains its own route, inspection, carrier, settlement, and accounting history |
| Inventory | `InventorySku`, `InventoryLocation`, `InventoryBalance`, `InventoryLedgerEntry`, `InventoryUnit`, `InventoryUnitMovement`, `InventoryUnitSale`, `InventoryDiscrepancy`, `InventoryDiscrepancyReview`, `DistributorDamageLossClaim`, `AdminGoodsPurchase`, `AdminGoodsPurchaseLine`, `DistributorStockReturn`, `DistributorStockReturnLine`, `DistributorStockReturnCollection`, `DistributorStockReturnCollectionLine`, `DistributorStockReturnInspection`, `DistributorStockReturnInspectionLine`, `DistributorStockReturnEvent`, `ManufacturerInventory`, `DistributorGiftInventory`, `ManufacturerGiftInventory`, `GiftMovementLog`, `DistributorGiftMovementLog`, `StockLog`, `InboundShipment` | distributor hub product stock uses the ledger; newly received production and supplier units are serialized through receipts, transfers, fulfillment, and returns; legacy stock remains SKU-level; Admin Hub goods purchases and transfers use platform-owned ledger locations; dead-stock retrieval custody and inspection are separate from customer returns and replenishment transfers; legacy manufacturer product/gift records remain distinct |
| Marketing | `MarketingCampaign`, `MarketingCampaignProductRule`, `MarketingCardBatch`, `MarketingCard`, `MarketingCardCustomer`, `MarketingBenefit`, `MarketingBenefitRedemption` | campaigns, editable product preferences, serially issued cards, benefits |
| Legacy collaboration history | `CollaborationProduct`, `CollaborationTermsVersion`, `CollaborationSale`, `CollaborationFeeInvoice`, `CollaborationFeeInvoiceLine`, `CollaborationFeeCreditApplication` | retained collaboration agreements, sales, invoices, and accounting history; new collaboration activity is disabled; verified partner credits can be offset against later invoices |
| Finance & accounting | `FinancialAccount`, `TreasuryReconciliation`, `TreasuryReconciliationLine`, `Account`, `AccountingAccountMapping`, `AccountingPeriodCloseChecklistTemplate`, `AccountingPeriodCloseEvent`, `JournalEntry`, `JournalLine`, `AccountingDocument`, `AccountingAllocation`, `AccountingDocumentAdjustment`, `FixedAsset`, `FixedAssetDepreciationRun`, `FixedAssetDepreciationEntry`, `AccountPayable`, `AccountReceivable`, `AccountingActionApproval`, `AccountingActionApprovalEvent`, `TaxConfiguration`, `VatRateVersion`, `CorporateTaxPolicyVersion`, `TaxFilingRecord`, `NepaliCalendarYear` | double-entry accounting, source-linked party subledgers and allocations, audited maker-checker corrections to supported open obligations, persisted standard account mappings, versioned close-checklist templates and event snapshots, external bank/cash evidence snapshots, operational finance, separate fixed-asset financial/tax books, and sequenced maker-checker approval records; admin-defined BS year mappings link month lengths to a Gregorian Baisakh 1 date |
| Delivery / NCM | `NcmRequestAttempt`, `NcmWebhookEvent`, `NcmSupportTicket`, `NcmSettlementBatch`, `NcmSettlementBatchItem`, `NcmSettlementVarianceResolution`, `DeliveryOrder`, `DeliveryFinancialSettlement` | carrier submission, reconciliation, locally indexed NCM support tickets, carrier-fee settlement, bulk COD remittances, required bank references/evidence URLs, and evidenced variance resolution |
| Access & notifications | `Notification`, `PortalNotification`, `StorefrontAnnouncement`, `StorefrontAnnouncementRead`, `NotificationAttempt`, `NotificationEvent`, `NotificationOutbox`, `AccessManagementAuditLog`, `SystemAuditLog`, `SystemAuditOutbox` | outbound messaging, role-scoped portal inbox, shared storefront announcements, access governance, and cross-domain audit events |
| Platform configuration | `PlatformFeatureConfig`, `StorefrontContentConfig`, `CustomerTermsAcceptance` | singleton admin-managed company/store identity and customer-facing content; `irdBillingEnabled` is the master IRD online-billing switch and `irdHubBillingEnabled` controls billing for all distributor hubs (both default off; hub billing also requires the master); the switches gate operation queue/retry but do not configure IRD connectivity; `storeName` and optional HTTPS `logoImage`, `logoImageLight`, and `logoImageDark` values are shared across storefront, Admin, Manufacturer/Distributor, and Marketing portal branding; the customer storefront uses the matching light/dark logo and retains the legacy `logoImage` as a fallback; uncapped ordered `announcements` JSON drives the scrolling storefront announcement bar; `heroCarousel` stores four fixed portal slides and up to four optional Explore Shop slides; contact phone/email are optional and blank by default; `termsAndConditions` and `privacyPolicy` JSON supply public legal pages; customer Terms & Conditions acceptance remains versioned and auditable |

## 3. Major Schemas

### 3.1 Authentication and RBAC

The auth layer is built around `AuthAccount` and related session tables.

Product sales analytics are guarded by the seeded `product:sales_analytics_read` (admin) and `distributor:product_sales_read` (distributor) permissions. The latter is granted only to the distributor role and exposes quantity/location aggregates without revenue.

Customer disable state is stored on `User`, not by deleting or replacing the identity. The profile's `isDisabled` state prevents CUSTOMER workspace authentication, already-issued requests, and refresh-token rotation; disable also revokes active `AuthSession` rows for the linked account. Email and phone identity records remain retained so registration and social-profile activation cannot reuse a disabled identity.

| Model | Core fields | Notes |
| --- | --- | --- |
| `AuthAccount` | `id`, `email`, `phone`, `passwordHash`, `role`, `status`, `profileImageUrl`, `profileImagePublicId`, `failedLoginAttempts`, password-reset quota fields, `lastLoginAt`, etc. | Base identity and shared Admin/Manufacturer/Distributor profile image |
| `DeliveryDriver` | `distributorId`, optional unique `accountId`, name, phone, status, vehicle details | Existing profile optionally links to a dedicated DRIVER account; authentication derives ownership from this profile and assigned manifests. No model or migration was added for the driver workspace. |
| `AuthSession` | `accountId`, `tokenFamilyId`, `jti`, `tokenType`, `expiresAt`, `revokedAt` | Tracks login sessions and JWT lifecycle |
| `AdminTwoFactorChallenge` | `accountId`, `targetPortal`, `purpose`, `method`, `otpHash`, `status`, `attemptCount`, `expiresAt`, `consumedAt` | Also stores the SMS password-reset OTP and its one-use TFA-token lifecycle |
| `Role` | `code`, `name`, `portalScope`, `permissions` | Portal-specific role definitions |
| `Permission` | `code`, `description`, `isActive` | Fine-grained permission values |
| `AuthAuditLog` | `identifier`, `action`, `status`, `metadata` | Security/audit trail |

`PortalNotification` is separate from the outbound SMS/email `Notification`
pipeline. Each row is scoped to an `AuthAccount` and the workspace role that
received it; the unique `(recipientAccountId, recipientRole, dedupeKey)` key
prevents duplicate delivery of the same event to that inbox. Product
announcements are stored once in `StorefrontAnnouncement` and merged into
customer feed pages; `StorefrontAnnouncementRead` stores a customer-specific
receipt only after that customer reads an announcement. List and unread
queries scope personal notifications to the account/role pair, and the additive
`20261128202041_add_portal_notifications` and
`20261204150000_shared_storefront_announcements` migrations must be applied
before deploying code that writes or reads the portal inbox. Personal inbox
notifications store a short display message and an internal application path,
not an external notification payload. Single and bulk read operations are
scoped to the authenticated account and workspace role; customer bulk-read also
creates per-customer receipts for all unread shared announcements.
`AuthAccount.profileImageUrl` and
`profileImagePublicId` store one shared account avatar for Admin, Manufacturer,
and Distributor workspaces; apply the additive
`20261128211000_add_account_profile_images` migration before deploying the
profile-image endpoint.

The password reset timestamp enforces a rolling seven-day interval, while the monthly quota key uses the UTC calendar month. Recovery requires matching account email and phone plus the active primary role/profile for the selected portal; role mappings for other workspaces do not grant cross-portal recovery. Ineligible accounts return a portal-specific not-found response, intentionally disclosing portal eligibility. Before creating a challenge or SMS, the flow enforces one OTP request per rolling seven days and at most three per month; quota violations return HTTP 429. These quota fields are in the checked-in `0_init` baseline; older notes that refer to `20261016000000_add_password_reset_limits` refer to a migration absent from this repository and must not be used as a deployment command.

### 3.2 Customer and profile models

| Model | Core fields | Notes |
| --- | --- | --- |
| `User` | `name`, `email`, `phone`, `addresses`, `cartData`, `loyaltyTier` | Customer profile and shopping state |
| `Admin` | `accountId`, `name`, `email`, `phone`, `role` | Admin account profile |
| `Manufacturer` | `name`, `city`, `qualityRating`, `pickupBranch`, `contractStatus` | manufacturing network partner |
| `Distributor` | `name`, linked account email/phone, `province`, `district`, NCM branch/covered-area and pickup details, contract dates, `status`, `qualityRating`, `ratingCount`, `hubSaleReturnWindowDays` | distributor application and operational hub profile with customer-review aggregate; Admin controls the 0–365-day hub-sale return window (default 7; zero disables returns) |
| `MarketingPartner` | `code`, `name`, `status`, `email`, `passwordHash` | partner for marketing card campaigns |

The current schema no longer defines manufacturer commission proposal or
agreement fields. Older notes refer to
`20261028064000_remove_manufacturer_commission`, which is absent from the
checked-in migration history. Confirm the target database's actual schema and
migration state before deploying; retain previously posted accounting journals
for audit history.

### 3.3 Catalog and merchandising

| Model | Core fields | Notes |
| --- | --- | --- |
| `Product` | `name`, `description`, `price`, `category`, `subCategory`, `tier`, `pros`, `cons`, `returnExchangeWindowDays`, `sizes`, `colors`, `variants`, `stockQuantity`, `lowStockAlert`, `published` | `tier` is nullable for existing catalog entries and accepts S/A/B when assigned; `pros` and `cons` are JSON string arrays. These are descriptive comparison attributes and do not change product quality, pricing, or stock. `returnExchangeWindowDays` is an Admin-configured whole number from 0 to 365 (default 7); 0 disables customer return/exchange requests. New order items snapshot the configured period so later catalog edits do not change eligibility for those purchases. `lowStockAlert` is an Admin-controlled storefront display flag only; it does not change stock or inventory thresholds, and out-of-stock status takes precedence. `description` stores About and Fabric & Care as legacy plain text or structured paragraph/list/table blocks, plus an optional product-specific `sizeChart` (title, subtitle/unit, editable measurement headers/rows, and fit tip). Existing `sizeFit` descriptions are read as legacy size charts; whitespace and line breaks are preserved. Catalog stock is projected from unreserved stock held at active distributor hubs; factory and in-transit stock are excluded |
| `StorefrontCollection` | `name`, `slug`, `type`, public copy/images, publish/sort/schedule fields, internal rights record | Independent storefront merchandising layer for CURATED, COLLABORATION, and HANDMADE edits. A published collaboration requires recorded rights holder, reference, approval date, and an unexpired validity date; those rights fields are admin-only and never included in public collection/product responses |
| `StorefrontCollectionProduct` | `collectionId`, `productId`, `sortOrder` | Many-to-many product assignment; it does not duplicate or alter product variants, stock balances, or inventory-ledger movements |
| `Category` | `name` | root category |
| `SubCategory` | `name`, `categoryId` | nested category structure |
| `Color` | `name`, `nepaliName` | color catalog |
| `ComboBundle` | `name`, `slug`, `sellingPrice`, `discountPercentage`, `status` | curated product bundles |
| `Review` | `productId`, `userId`, `rating`, `comment`, `verified` | product reviews |
| `DistributorReview` | `orderId`, `userId`, `distributorId`, `rating`, `comment` | one verified hub review per delivered customer order; updates the distributor's aggregate rating |
| `SpecialOffer` | `title`, `startDate`, `endDate`, `discount`, `productIds`, `themeColor`, `themeColorSecondary` | time-bound offers; admin-selected six-digit hex start/end colors theme the storefront offer banner gradient |

Legacy MarketingPartner commercial-collaboration activity remains disabled.
Storefront apparel collections use the separate `StorefrontCollection` models;
they do not create partner sales, fees, or accounting entries. Older notes
refer to `20261028094400_disable_marketing_collaborations`, which is absent
from the checked-in migration history. Legacy collaboration rows and posted
accounting history must be preserved; confirm the target database state before
deployment.

### 3.4 Orders, fulfillment, and delivery

| Model | Core fields | Notes |
| --- | --- | --- |
| `Order` | `id` (internal UUID), unique `orderReference` (15-character uppercase customer/NCM reference), `userId`, `items`, `amount`, `address`, `status`, `date` (`BigInt`), `updatedAt`, `paymentMethod`, `fulfillmentStatus`, `checkoutGroupId`, `manufacturerId`, `distributorId`, `hubSaleReturnWindowDaysSnapshot`, `deliveryJobId`, gift inventory references, `giftStatus`, `specialOrder*` | primary order transaction; checkout defaults to COD; each new item snapshots its product's `returnExchangeWindowDays`; customer eligibility starts from confirmed delivery and uses the item's recorded deadline, while order history projects the current product setting for legacy items without a snapshot; Admin-created return/exchange requests record their window override in the request item snapshot; multiple Admin-verified bank/QR receipts can partially settle an online-store order, and COD remains the outstanding balance until all payments are recorded; a multi-hub checkout creates one order per hub and shares `checkoutGroupId` across the independently delivered orders; `HUB_VISIT` sales snapshot the distributor return window and book receivable against the distributor, not the customer; `orderReference` is persisted, unique, and used as NCM's vendor reference; `updatedAt` is maintained by Prisma and indexed for recently-updated-first lists; admin exchange-list API returns `date` as a decimal string for JSON safety |
| `OrderPriceAdjustment` | order, unique idempotency key, fixed NPR `kind` (`DISCOUNT`/`INCREASE`), amount, reason, previous/adjusted totals, Admin actor and timestamp | audited Admin adjustment to the final payable including delivery; allowed only before payment and carrier/driver handoff; original accepted line prices remain unchanged |
| `OrderAdminPaymentReceipt` | order, unique idempotency key, amount, `receiptType`, `CASH`/`BANK_TRANSFER`/`QR_PAYMENT`, receipt reference, Treasury account, cash/journal links, received-by actor, optional invoice/application links and timestamps | one verified receipt per idempotency key; multiple receipts per order are allowed and capped at the outstanding balance; receipt, Treasury, and customer-advance journal are atomic; `payment` becomes true only when full payable is covered; local/NCM COD is reduced by the receipt, with NCM update/verification before out-for-delivery |
| `OrderAdminPaymentApplication` | order, receipt, unique idempotency key, applied amount, sale journal and optional receivable document, return reversal journal/return references | source-links installments applied against COD sales, including separate self-delivery attempts; prevents one receipt from being applied more than its received amount; a confirmed full delivery return restores applied amounts to customer advances and reverses the application once per return |
| `OrderAssignment` | `orderId`, nullable `manufacturerId`/`distributorId`, `status`, `acceptedAt`, `readyAt`, `pickedUpAt` | customer-order fulfillment assignment; each order in a multi-hub checkout has its own assignment and only the hub's allocated items; admin self-delivery monitoring explicitly filters `deliveryType=SELF_DELIVERY` and excludes orders with a `DeliveryOrder` |
| `ShippingConfig` | `sameDistrictFee`, same/different-province door-to-door and door-to-hub fees, `routeOverrides`, separate door-to-door and door-to-hub split-shipment fees, `freeShippingMin`, NCM/distributor return and exchange settlement rates | shared customer delivery tariffs plus optional route exceptions and return/exchange logistics rates; same-zone deliveries use door-to-door only, while route and split-shipment choices use their configured tariff; completed distributor logistics create distributor accounting bills, while NCM charges use Accounts Payable and prefer reported carrier charges over configured estimates |
| `DeliveryOrder` | `orderId`, optional `manufacturerId`/`distributorId`, `state`, `deliveryType`, `ncmOrderId`, `ncmStatus`, `ncmPaymentStatus`, `ncmPaymentStatusSyncedAt`, `ncmReconciliationRequired`, `ncmReconciliationReason`, `vendorReference`, `codAmount` | customer-order carrier package record owned by the assigned fulfillment hub; payment-status freshness is tracked separately from delivery-status sync; split checkout children have separately tracked delivery records; indexes support the NCM admin monitor and pending reconciliation queue |
| `DeliveryEvent` | `deliveryOrderId`, `eventType`, `fromState`, `toState`, `payloadJson` | state transition tracking |
| `DeliveryComment` | `ncmOrderId`, `comments`, `payloadJson`, `eventKey` | NCM delivery comments |
| `NcmRequestAttempt` | `deliveryOrderId`, `operation`, `requestUrl`, `result`, `httpStatus` | idempotent request tracking |
| `NcmWebhookEvent` | `eventKey`, `event`, `orderId`, `status`, `payloadJson` | webhook ingestion |
| `NcmSupportTicket` | `ncmTicketId`, `ticketType`, `message`, `status`, `addedOn`, `closedOn`, `lastActivityAt` | compact local ticket index; create/detail/reply/close operations update it, so active/closed lists are served from MySQL without a carrier call; latest comment/reply summaries are retained for activity tracking |

For distributor-assigned customer orders, admins can enter package details and
request NCM booking from Order Assignments. The persisted `Order.orderReference`
is displayed to customers and sent to NCM as `vref_id`; it is capped at 15
uppercase alphanumeric characters to fit the carrier reference field. Confirmed booking data and webhook
status changes are persisted on the delivery and related order records.
Customer-order status reads use this database state rather than polling NCM's
status/detail APIs. The webhook is acknowledged after event and status
persistence. `DeliveryOrder.customerDeliveryCharge` remains the customer-facing
checkout charge; `ncmDeliveryChargeBeforeDiscount`, `ncmDeliveryDiscount`, and
`ncmDeliveryCharge` separately snapshot the NCM gross fee, discount, and net
carrier fee. `DeliveryFinancialSettlement.deliveryFeeActual` stores the net
carrier fee used for remittance accounting, while `deliveryFeeDiscount` retains
the discount as an auditable amount. Admin can record or correct this pricing
from NCM order details before remittance is settled. The carrier discount does
not rewrite customer COD or checkout pricing.
The additive migration `20261030170000_ncm_delivery_discounts` must be applied
and Prisma Client regenerated before deploying the discount fields or Admin
pricing action.

NCM customer-collection evidence and merchant remittance evidence are separate:
delivery status alone does not record `codCollected` or mark COD paid; ordinary
delivery remittance requires positive collected COD and a fresh
`COMPLETED` payment status. `ncmPaymentStatusSyncedAt` records when that
carrier payment status was last synchronized and is added by the pending
`20261229211000_ncm_cod_payment_evidence` migration. Admin bulk remittances
store a Kathmandu-local date period, gross COD, exact carrier fees, NCM-paid return-refund offsets, expected and actual net deposit,
signed variance and explanation, selected delivery/exchange/refund-credit
links, and journal/cash references in `NcmSettlementBatch`. Each
`NcmSettlementBatchItem` retains its delivery/exchange or return-refund
accounting document and prior delivery state; return credits are allocated
against the selected COD invoices and credit notes in the same journal-backed
batch. Unused return credits remain open for a later remittance, and correcting
a batch reverses its allocations so the credit can be used again. Apply
`20261107100000_ncm_bulk_settlement_batches` and
`20261221100000_ncm_return_refund_settlement_offsets` and regenerate Prisma
Client before using the offset fields.

The original signed batch variance remains unchanged. Append-only
`NcmSettlementVarianceResolution` rows record each partial/full shortfall
collection or overpayment refund/application, including amount, action,
reference, notes, journal, optional cash movement, and associated documents.
Corrections add reversal metadata without deleting the original resolution.
The batch's active resolved and remaining amounts are derived from non-reversed
rows, not stored as replaceable snapshots. Apply
`20261107170000_ncm_variance_resolutions` and regenerate Prisma Client before
using variance resolution. The batch-history API returns the latest 20
resolution details per batch while deriving totals from all resolution rows.
`20261109170000_settlement_correction_evidence` adds evidence and reversal
metadata for financial corrections, records each NCM item's prior delivery
state, and permits corrected deliveries to retain history across later batches.
Historical batch items without a recorded prior state fail closed and require
manual reconciliation. Apply this migration and regenerate Prisma Client before
using settlement corrections.

The evidence-required NCM correction workflow reverses a batch's posted
remittance, carrier-fee, and variance-resolution journals and treasury cash
movements; it reverses source allocation amounts, cancels the batch's fee and
overpayment-suspense documents, and restores each delivery's captured prior
settlement state. The additive correction migration also allows a delivery to
participate in later batches while retaining corrected batch history. Historical
batch items without a recorded prior settlement state are deliberately rejected
for automatic correction and require manual reconciliation rather than an
inferred state.

Admin monitoring lists are paginated and return compact row fields; detail
routes load bounded event, return, exchange, rating, and settlement sections
only after a record is opened. NCM date filters use `DeliveryOrder.createdAt`;
the pending NCM reconciliation filter is not date-limited, so unresolved records
remain visible regardless of age. Unknown or conflicting carrier updates retain
the last trusted `state` and store the reason and Admin decision history on the
delivery record and its `DeliveryEvent` timeline.
self-delivery date filters use the customer order's epoch-millisecond `Order.date`.
Both interpret today/week/month/year/custom boundaries in `Asia/Kathmandu`.
The `OrderAssignment(deliveryType, distributorId, status, assignedAt)` index
supports the explicit self-delivery filter. NCM has no documented full order
listing or separate payable/receivable ledger endpoint, so reconciliation is
limited to known local NCM order IDs.

### 3.5 Returns and exchange management

| Model | Core fields | Notes |
| --- | --- | --- |
| `CheckoutReturnExchangeRequest` | `checkoutGroupId`, optional `userId`, unique `requestKey`, canonical `requestHash`, `requestType` | parent submission for a customer's or Admin's multi-hub return or exchange; `userId` may be null for an Admin-created guest checkout; created atomically with one linked child case per selected order, so retries cannot partially duplicate the group request |
| `CustomerReturn` | `orderId`, optional `checkoutRequestId`, `requestKey`, `requestHash`, optional unique `sourceExchangeRequestId`, `items`, `reason`, `lifecycleStatus`, `deliveryRoute`, admin/NCM fields including `originalNcmOrderId`, `ncmReturnOrderId`, `ncmReturnPickupOrderId`, `ncmReturnDropoffOrderId`, `ncmReturnPickupCodCharge`, `ncmReturnDropoffCodCharge`, `distributorId`, `distributorReceivedAt`, `ncmDeliveryCharge`, `ncmChargeSource`, `logisticsSettlementAmount`, refund payer/status/method, inspection fields, `refundPolicySnapshot`, `approvedRefundAmount`, journal references, optional one-to-one `StockTransfer` | approved RMA lifecycle; optional `checkoutRequestId` links this order-scoped case to a combined multi-hub submission; snapshots the original delivery distributor and return-charge policy/exact refund at approval; Admin may adjust an approved refund before inspection accounting or payment, recalculating the VAT/policy snapshot and writing a return event plus system audit; Admin-funded NCM returns require zero COD on both portal-created waybills and settle through the customer payable; NCM-funded returns retain each waybill COD separately from the actual customer refund, post pickup-COD variance to NCM COD Receivable (1170) for shortfalls or NCM Remittance Variance Suspense (2185) for overpayments, and require a successful pickup status for completion; amount adjustments lock after that successful pickup status; `ncmReturnOrderId` remains the drop-off compatibility ID; Admin locks self-delivery `refundPayer` at approval (`ADMIN` or `DISTRIBUTOR`), with Hub Visit returns forced to `DISTRIBUTOR`; an unpaid legacy Admin refund payable is conditionally cancelled for distributor-funded returns and settled/applied payables block that payer transition; any distributor refund adjustment is Admin-reviewed before payment; carrier receipt and distributor inspection remain separate; legacy rows default to `LEGACY_PROCESSED`; exchange conversions link one return to its source exchange |
| `SupplierReturn` | `requestKey`, `requestHash`, optional `shipmentBatchId`, stable `supplierReference`, `supplierInvoiceNumber`, item and VAT snapshots, settlement type, and journal/document/cash transaction references | Admin supplier return is idempotent and commits stock, audit log, source journal, and either a supplier AP credit note or mapped Treasury cash receipt atomically; VAT reversal is explicit and tied to the original invoice reference, not a hardcoded rate |
| `SupplierReturnCreditApplication` | Supplier return, credit-note/bill documents, existing return journal, amount, idempotency key, actor and notes | audited, serializable offset of a generic VENDOR credit note against a later-issued open bill for the same party/currency; creates paired allocations but no new journal |
| `CustomerReturnEvent` | `customerReturnId`, event/status transition, actor, reason, metadata, idempotency key | return audit trail |
| `DeliveryOtpChallenge` | required order/distributor binding, optional exchange-request binding, hashed OTP, amount, attempt/expiry/status fields, unique active-order or active-exchange key, and notification key | limits repeated delivery attempts and prevents unpaid COD handoff or distributor exchange completion until the customer OTP is verified |
| `DistributorRemittanceBatch` | distributor, amount, evidence/reference, status, idempotency key, optional company treasury account and review data | distributor-submitted remittances against verified COD collections or open hub-sale receivables remain pending until Admin verifies and posts them |
| `DistributorCashEvent` | distributor, optional order/return/exchange/remittance/accounting document, delivery stop/driver, amount and expected amount, event/status, payment evidence, journal/cash references, idempotency key | immutable-style operational cash trail for COD collection, company remittance, distributor-funded customer refunds and any company reimbursement; `HUB_SALE_CUSTOMER_TENDER` records full walk-in tender held by the shop as `PENDING_VERIFICATION` and is separate from company remittance; hub-sale customer refunds are paid by the distributor and reduce the distributor receivable without a company reimbursement; NCM exchange price-difference proof is linked to its exchange and reviewed by Admin |
| `DistributorDamageLossClaim` | distributor, unique inventory discrepancy, idempotency key/hash, Admin decision/status, amount, evidence, reviewer, journal and accounting-document references | case-by-case adjudication; compensation creates a payable, liability creates a receivable; control accounts 2190 and 1195 are reconciled against the combined/source-scoped distributor documents; no automatic earning/deposit offsets |
| `DistributorSettlementOffset` | distributor, amount, journal entry, unique idempotency key, Admin approver/time, notes | records explicit Admin-approved offsets between open distributor receivables and verified distributor refund payables |
| `OrderExchangeRequest` | `orderId`, optional `checkoutRequestId`, optional `customerId`, `manufacturerId`, `settlementDistributorId`, returned `items`, `replacementItems`, `exchangeType`, warranty fields, original/replacement value and cost snapshots, `priceDifference`, `customerSettlementAmountOverride`, settlement/COD fields, `exchangeJournalEntryId`, `scrapJournalEntryId`, NCM leg IDs/charges and `ncmPaymentStatusSyncedAt`, `logisticsSettlementAmount`, reservation/consumption/recovery timestamps, `replacementInventorySource`, and `returnItemHoldAt` | exchange lifecycle and replacement-stock control; optional `checkoutRequestId` links this order-scoped case to a combined multi-hub submission; `customerId` may be null for Admin-created guest walk-in exchanges, with customer contact snapshots retained on the request; `customerSettlementAmountOverride` stores a reason-audited Admin adjustment for distributor self-delivery and is used by evidence checks and accounting; NCM COD remains a separate replacement-waybill amount; exchange COD settlement requires a completed NCM payment status synced within 24 hours; new NCM and distributor-led exchanges use distributor-ledger reservations, while legacy NCM rows without the source marker retain their manufacturer-inventory path; received/recovered goods are tracked in non-sellable `RETURN_HOLD`; Admin exception and custody evidence/reasons are recorded in `OrderExchangeEvent`; legacy paper-bill and credit-note columns remain unused for new exchanges |
| `OrderExchangeEvent` | `exchangeRequestId`, `eventType`, `fromStatus`, `toStatus`, `metadata` | audit trail for exchange state transitions |
| `ReturnExchangeNcmAttempt` | optional return/exchange ID, operation, request/response JSON, HTTP status, result, error, idempotency key | durable NCM request history |
| `DeliveryReturn` | `deliveryOrderId`, `orderId`, optional `manufacturerId`/`distributorId`, `state`, `returnReason`, `inspectionResult` | return-inspection record owned by the assigned fulfillment hub |

Apply `20261201170000_add_cash_event_delivery_links` before deploying code that
reads or writes cash-event delivery-stop or driver associations.
Apply `20261201173000_add_distributor_cash_event_expected_amount` before
deploying code that records expected cash-event amounts.

### 3.6.1 System audit and transactional outbox

| Model | Core fields | Notes |
| --- | --- | --- |
| `SystemAuditLog` | actor/role, action, entity type/ID, JSON before/after diff, portal/IP/user-agent, status, failure reason, correlation ID, timestamp | Admin-facing cross-domain audit history; indexed by entity, actor, creation time, and correlation ID. Sensitive fields in state diffs are redacted before storage. Includes selected authentication/MFA, rate-limit, refresh-reuse, and RBAC-denial security signals; these are not confirmed breach records. |
| `SystemAuditOutbox` | JSON event, status, attempts, availability/claim/process timestamps, last error | Durable enqueue record created in the same transaction as a business mutation. A retrying worker writes the log row and marks the outbox row processed atomically; `SystemAuditLog.outboxId` is unique for idempotency. |

`DistributorReconciliationFinding` stores stable, distributor-scoped finding
occurrences and lifecycle metadata; it is not a source of truth for inventory,
delivery, or accounting. Its unique key is
`(distributorId, findingKey, occurrence)`; the required distributor FK uses
`RESTRICT` on delete and update so removal or key changes cannot silently
cascade away finding history. Source record references remain safe identifiers
in JSON and are validated by tenant-scoped service queries rather than
polymorphic SQL foreign keys. The additive
`20261127184000_distributor_reconciliation_findings` migration must be applied
before deploying the updated dashboard. Run summaries and acknowledgements
continue through the existing audit outbox and materialize in
`SystemAuditLog`; acknowledgement event IDs are deterministic per
distributor/finding. A successful complete run marks an absent active finding
`NO_LONGER_PRESENT`; source records explicitly marked `RESOLVED` or `REJECTED`
are represented as `RESOLVED`. Failed/partial runs do not close absent
findings, and a later reappearance starts a new occurrence. Runs use a
distributor-row lock and Serializable transaction isolation; concurrent source
changes must serialize with the run or abort it rather than allow a stale
absence to close a finding.

Supported sources are `StockTransfer`/shipment/receipt/ledger/balance snapshots
via the existing reconciliation loader, `InventoryDiscrepancy` rows, delivered
`DeliveryManifestStop` records missing `DeliveryProofOfDelivery`, and
`OfflineDeliverySyncDraft` records in conflict or pending for at least 24
hours. No `payloadSnapshot`, evidence URL, signature, OTP, customer contact, or
COD data is selected. This is not a reconciliation of all inventory, COD, or
accounting subledgers.

The migration creates one new table with no existing-table alterations,
backfill, or data rewrite. Apply it only after the parent `Distributor` table
exists and after taking a verified, recoverable backup. It should be a short
DDL operation because it creates an empty table and its indexes, but MySQL may
wait for metadata locks and the duration has not been measured on the target
engine/data volume. Test the exact migration chain in a disposable database
first. The old application can run before or after this additive table exists;
the new reconciliation service requires the table, so deploy the migration
before enabling the new application code.

There is no automatic down migration. Dropping this table after findings have
been written irreversibly loses finding occurrences and their lifecycle
metadata; audit-outbox entries are not a full replacement for that state.
Prefer a forward corrective migration or restore from the verified backup
under the recovery plan. After migration, verify `SHOW CREATE TABLE`,
the required indexes and FK in `information_schema`, zero orphaned distributor
IDs, and uniqueness of `(distributorId, findingKey, occurrence)`. Then confirm
the authorized distributor dashboard loads and a controlled isolated test run
persists/reloads an occurrence and acknowledgement.

The timestamp columns are `DATETIME(3)`, matching Prisma MySQL `DateTime`
precision. MySQL `DATETIME` has no timezone metadata; application timestamps
are treated as UTC. Verify the target server/session timezone is UTC so the
`CURRENT_TIMESTAMP(3)` defaults for record creation are consistent with
application-supplied UTC `Date` values.

Dealer accounts and B2B wholesale were retired by
`20261129070000_remove_b2b_wholesale`. Applying it deletes the feature-owned
dealer, quotation, tier, invoice, payment, and wholesale-order tables and their
records, and removes their distributor permissions. It deliberately preserves
shared `Order` and accounting history. Back up the database before applying;
the dropped feature records cannot be recovered without restoring that backup.

### 3.6 Inventory and manufacturer operations

| Model | Core fields | Notes |
| --- | --- | --- |
| `ManufacturerInventory` | `manufacturerId`, `productId`, `quantity`, `reservedQty`, `variantsStock`, `agreedCostPrice` | warehouse stock by manufacturer |
| `Manufacturer` | business profile and `taxIdType` (`PAN` or `VAT`), unique 9-digit `taxIdNumber` | New manufacturer registrations require a declared PAN/VAT type and 9-digit number; this is format validation, not live verification against IRD records. Legacy profiles may remain empty until updated. |
| `ManufacturerProductionRequest` | Admin-assigned manufacturer, product/SKU quantities, fabric/GSM, target date and batch plan; manufacturer proposed/approved unit COGS and batch other cost, VAT treatment/rate and invoice verification; approved supplier tax-ID snapshot; pre/post-production QA | VAT may be quoted only by a manufacturer with a valid VAT identity. Input VAT recovery additionally requires a verified, dated supplier VAT invoice and the buyer's effective VAT registration on that date. Approved supplier identity is snapshotted for the payable bill; otherwise VAT is included in inventory cost. |
| `AccountingDocument` | AR/AP source, party and amount; optional `partyTaxIdType` and `partyTaxIdNumber` snapshot | The accepted manufacturer production bill records the supplier PAN/VAT identity alongside gross payable. The journal separately debits input VAT receivable (1150) when eligible and credits manufacturer payable (2160) for the gross supplier amount. Marketing CPA accruals create source-linked partner bills; their evidence-backed cash payouts allocate against the bill and debit control 2170. Supported open manufacturer/distributor documents may have their amount corrected only through independent Admin approval and a matching GL journal. |
| `AccountingDocumentAdjustment` | approval, document, journal, amount/remaining before and after, reason, evidence reference, maker/checker, timestamp | Append-only header for an approved signed open-obligation adjustment. It does not alter paid allocations or settled cash history; each balancing offset is persisted in `AccountingDocumentAdjustmentLine`. |
| `AccountingDocumentAdjustmentLine` | adjustment, GL account, debit and credit | Stores each offset-account amount in the balanced adjustment journal; the total offsets must equal the absolute signed adjustment. |
| `ManufacturerInventoryCostLayer` | produced/available/reserved/consumed quantities, capitalized unit COGS, unit VAT, VAT treatment/rate, invoice-verification state, optional unique Admin Goods purchase line | Production and Admin Goods purchase lines both create traceable cost layers; Admin purchase lines have no manufacturer or production-request owner. Verified input VAT is posted only after purchase-invoice review; pending or rejected VAT remains in capitalized inventory cost |
| `ManufacturerInventoryMovement` | `manufacturerId`, `productId`, `variantLabel`, `previousQty`, `newQty`, signed `changeQty`, `movementType`, `reason`, `note`, `actorId`, `createdAt` | immutable, per-variant manufacturer stock adjustment history |
| `DistributorStockReturn` | distributor, status, reason, idempotency key and request hash, hold location, request/review actor and timestamps | admin request and authorization for distributor-held platform stock; no accounting journal is posted at this stage |
| `DistributorStockReturnLine` | SKU and product/variant snapshots, requested/approved/held quantities, costed/uncosted units, traced layer COGS snapshot | preserves unit-level operational counts and existing cost-layer provenance; the snapshot is non-posting and not an accountant-approved valuation |
| `DistributorStockReturnEvent` | return ID, action/status transition, actor, notes, metadata and timestamp | append-only request/review timeline |
| `StockLog` | `productId`, `quantityChange`, `reason`, `createdAt` | stock movement audit |
| `InboundShipment` | `manufacturerId`, `shipmentNumber`, `quantity`, `notes` | inbound logistics model |
| `InventoryUnit` | unique `unitCode`, `inventorySkuId`, current location, origin ledger movement, optional cost layer, lifecycle status | one row per newly produced or purchased physical item; new QR payloads use an eight-character unique unit code that can be entered manually and contains no customer data |
| `InventoryUnitMovement` | unit, ledger entry, source/destination locations, resulting status | auditable per-unit trail associated with the stock ledger |
| `InventoryUnitSale` | unit, order, optional exchange request/distributor, sale time | links an exact physical unit to the order that sold or issued it; return scans use this relation to verify order ownership and return purchaser details |
| `InventoryLedgerEntry.serializedUnitIds` | JSON array of unit IDs | captures exact selected units for serialized movement portions; old SKU-level stock remains represented by an empty array |

Manufacturer production VAT, production quotes, supplier tax identity, and
freight settlement are represented by the current Prisma schema and the
checked-in migration history. Older rollout notes cite
`20261017120000_manufacturer_production_vat`,
`20261028092400_admin_manufacturer_production_quotes`, and
`20261017130000_reconcile_manufacturer_freight_settlements`; these migration
directories are absent. Do not use those paths as deployment instructions.
Validate the target schema and migration history against the current checked-in
baseline and migrations, preserving historical records and never inferring
missing PAN/VAT details or recoverable VAT.

Factory receipts from production remain in manufacturer-owned factory locations and are not available to customer checkout. Stock becomes storefront-eligible only when a distributor confirms receipt into an active distributor location. Product-level and variant-level stock fields mirror the sum of unreserved active distributor ledger balances; `InventoryBalance` and its ledger entries remain authoritative for supported ledger flows. Admin's page-scoped product projection reconciliation compares these read projections with active distributor availability without writing either source. A separate read-only report compares paged `ManufacturerInventory` rows with matching factory ledger on-hand quantities; it does not treat reserved counters as equivalent, discover ledger-only rows, prove physical stock or ownership, or perform repairs.

Production and Admin Goods purchase receipts create one `InventoryUnit` per
accepted/purchased unit. Their labels encode the product ID and unique unit ID.
Unit records follow ledger transfers and fulfillment; direct and replacement
sales link the unit to its order, while authorized return/exchange scans verify
the original order and expose purchaser contact only in that scoped scan flow.
Existing inventory is not backfilled and continues to use SKU-level identifiers
until it is received through a serialized receipt workflow.

Admin stock return authorization, collection, and warehouse receipt are a
separate workflow from customer returns and distributor replenishment:

All inventory in this flow is platform/admin-owned. Distributor and return
locations identify custody, not legal title; approval, handover, and warehouse
receipt are custody movements and must not create another inventory acquisition
or ownership-transfer journal. Existing production cost layers remain the
carrying-cost source when present. A later cash payment that settles the
manufacturer payable is not a second inventory-cost recognition. Generic
Treasury outflows post to expense/drawings and do not create or update inventory
cost layers. Missing cost evidence must remain explicit until a source-backed
inventory valuation adjustment is implemented.
Non-tax direct operating expenses may optionally store the stock-return ID in
`CashTransaction.referenceId`; the return API surfaces only linked
`OUTFLOW`/`EXPENSE` transactions. This is a validated traceability reference,
not an inventory valuation or a GL capitalization.
The Admin audit-report endpoint fetches the complete event history (not only
the recent-event preview used in the paginated list), collection/receipt/
inspection records, evidence references, cost trace summaries, and linked
expenses for export.

| Model | Core fields | Notes |
| --- | --- | --- |
| `DistributorStockReturn` | distributor, status, reason, idempotency hash, hold location, request/review actors and timestamps | Approved unreserved platform-owned units move to a non-sellable, distributor-custodied `RETURN_HOLD` location. |
| `DistributorStockReturnLine` | SKU/product snapshots, requested/approved/held quantities, costed/uncosted units, traced layer COGS | Cost snapshots are for traceability only; uncosted quantities are not assigned invented values. |
| `DistributorStockReturnCollection` / `DistributorStockReturnCollectionLine` | idempotent collection batch, carrier/reference, collection/receipt actors and timestamps, collected and received-good/damaged/missing counts, evidence | Partial collections are supported. Each batch has a unique `IN_TRANSIT` location; physically received units enter a return-specific `RETURN_RECEIPT` quarantine location. |
| `DistributorStockReturnInspection` / `DistributorStockReturnInspectionLine` | one idempotent inspection per received collection, inspector/time, count by proposed review route, condition notes, evidence, final disposition and application timestamp | Every physically received unit must be accounted for. Inspection recommendations do not move stock; Admin can separately release only explicitly restock-reviewed good units from return quarantine to the Admin Hub. Other dispositions remain quarantined. |
| `DistributorStockReturnEvent` | action, from/to status, actor, notes, metadata | Append-only workflow history for request, review, collection, and receipt. |
| `InventoryDiscrepancy` | optional stock-return collection-line reference, SKU, type, custody stage, quantity, evidence, status | Damaged/missing receipt quantities open discrepancies. Missing units remain in transit pending investigation; no loss posting is made here. Platform ownership does not by itself establish who is financially responsible for a discrepancy; return discrepancies use `UNDETERMINED` until reviewed. |
| `InventoryDiscrepancyReview` | discrepancy, idempotency key/hash, reviewer, notes, evidence, timestamp | Append-only investigation notes; an open return discrepancy may move to `UNDER_REVIEW`. No responsibility assignment, closure, inventory adjustment, or journal is allowed in this stage. |
| `WarehouseCycleCount` / `WarehouseCycleCountLine` | distributor, count code/status/actor/time, Admin review decision/reason/evidence/idempotency; SKU, on-hand snapshot, counted quantity, variance, note | Submission is a snapshot only. Admin approval rechecks the on-hand snapshot and posts ledger `ADJUSTMENT` movements; stale counts are rejected. Rejections do not change stock. No liability or journal is inferred. |
| `DistributorDamagedGoodsCollection` / `DistributorDamagedGoodsCollectionLine` | distributor, scheduled date, scheduled and collected SKU quantities, status, idempotency, Admin actors, handover evidence, receipt location | Scheduled quantities reserve damaged-location stock against other scheduled pickups. Admin confirms actual handover; partial pickup records only collected units and leaves the rest available for rescheduling. Collected goods move to a pickup-specific return-quarantine location. |

Collection and receipt movements retain production cost-layer references where
traceable. Good and damaged received units stay quarantined through inspection;
inspection records condition and proposed route but does not execute it. Admin
may separately release only `RESTOCK_REVIEW` quantities to sellable Admin Hub
inventory; damaged and other dispositions remain quarantined. Scheduled damaged
goods pickups record physical handover into a return-specific quarantine
location. These workflows do not post GL entries, impairment, donation,
disposal, or sale accounting.
Discrepancy investigation reviews preserve each finding/evidence entry
separately and record an append-only event; the underlying missing/damaged
quantity and financial responsibility remain unchanged.

Distributor stock-source authorization is explicit and deny-by-default.
`DistributorManufacturerStockAccess` stores each distributor/manufacturer
grant, and `Distributor.allowAdminHubStockRequests` controls access to the
separate Admin Hub source. New and existing distributors cannot request from a
manufacturer or Admin Hub until Admin grants that source; peer-distributor
transfers are a separate workflow.

Bulk distributor replenishment uses a separate `StockTransfer` lifecycle:

| Model | Core fields | Notes |
| --- | --- | --- |
| `DistributorManufacturerStockAccess` | distributor ID, manufacturer ID, grant timestamp and granting Admin account ID | Composite key prevents duplicate grants; deleting either related profile removes the grant. |
| `StockTransfer` | optional customer-return or exchange request ID, `transferKind`, optional manufacturer/distributor profile IDs, source/destination locations, status, request/review actor and timestamps, five manufacturer preparation-check booleans, preparation actor/time | `ADMIN_TO_DISTRIBUTOR` requests use Admin Hub stock and skip manufacturer preparation; dispatch changes custody without recognizing wholesale revenue or distributor receivable. Manufacturer transfers and exchange custody workflows remain separate. |
| `StockTransferLine` | transfer/SKU IDs, requested/approved/dispatched/reserved quantities | Admin approval is bounded by the request and current available source balance. |
| `StockTransferShipment` | booking mode, optional `originBranch`, carrier/contact phone/tracking, dedicated `ncmOrderId`, NCM package type/product/weight/dimensions/instructions/fragility/packaging notes, freight charge/paid amount/settlement status, NCM status/history/payment/sync/event and return-request fields, status/timestamps | Supports NCM, local freight, and direct `SELF_STORE` delivery. Admin Hub NCM transfers choose an active origin branch per shipment and use the shared NCM order-creation function. Local Admin Hub freight posts delivery expense and carrier payable at dispatch; actual NCM Admin Hub freight is expensed and accrued as a payable only after confirmed delivery, and later charge changes require reconciliation. Payable settlements update the shipment's paid amount/status. Local manufacturer freight remains a manufacturer payable. NCM package details are persisted for the audit trail; type and dimensions are serialized into NCM's documented `package` string rather than sent as unsupported request fields. Own-store shipments carry zero freight and are immediately received into the distributor ledger location. NCM booking reserves stock until pickup/custody is confirmed; carrier delivery remains separate from receipt/inventory state. |
| `StockTransferShipmentEvent` | shipment ID, unique provider-event key, source, event type/status, sanitized payload, provider occurrence and receive timestamps | Durable, idempotent NCM booking/status timeline; event insertion and first custody inventory movement commit in the same transaction. |
| `StockTransferReceipt` / `StockTransferReceiptLine` | shipment, receiver/time, good/damaged/missing quantities, put-away quantity and confirmation time, optional correction link/reason/evidence/actor/time | Each receipt disposition is mapped sequentially to dispatched cost layers. Put-away is a bounded operational confirmation: it cannot exceed accepted good units and defaults to all good units when omitted. It does not create a second stock increase. Corrections preserve the original receipt, mark it `CORRECTED`, and create a separate linked correction receipt with deterministic reversal/re-post movements. Admin Hub missing-loss journals are source-reversed and corrected missing losses are reposted in the same transaction. Original discrepancies are moved to under-review as superseded evidence; corrected damage/missing rows are created separately and no responsibility decision is inferred. Damaged units remain costed in quarantine until separately inspected/resolved. Self-store delivery records an idempotent all-good receipt in the same transaction as its ledger movements. |
| `ManufacturerDamageClaim` / `ManufacturerDamageClaimLine` | request key/hash, distributor/manufacturer, source return or exchange, separate distributor/manufacturer evidence, manufacturer proposal, Admin decision, unit-cost snapshot, source discrepancy, accounting references, optional physical-return and replacement transfers, receipt idempotency/evidence/per-SKU counts, receipt reconciliation decision/evidence | Claims can only include open damaged discrepancies in the distributor's active `DAMAGED` location and linked customer-return/exchange custody. Manufacturer response and Admin review evidence/timestamps remain separate. Admin-approved credits post a source-linked supplier credit once; physical return preparation is not a carrier booking, dispatch uses canonical stock-transfer ledger references, and manufacturer receipt records per-SKU counts. Approved replacements create a separate `MANUFACTURER_REPLACEMENT` stock transfer, require sufficient available factory stock, and close only after distributor receipt is complete. |

Admin goods purchasing records supplier, invoice, product/SKU quantities, gross
cost, landed cost, optional VAT evidence, upfront Treasury payment, and remaining
supplier payable in `AdminGoodsPurchase` and `AdminGoodsPurchaseLine`. The
purchase header records `invoiceType` (`VAT`, `PAN`, or `NO_TAX_BILL`) and the
matching supplier VAT or PAN number. PAN bills do not create recoverable input
VAT; no-tax-bill purchases retain the legacy non-VAT behavior. Header
and line `landedCostAmount` values record non-VAT inbound freight/customs
included on the same supplier bill; line allocations are proportional to net
goods cost and included in the unit inventory cost. Separately billed freight
and a separate recoverable freight-VAT claim are not represented by this field.
Purchase receipt, cash outflow, journal, accounting document, and payable are posted atomically.
Purchases with VAT bills enter `ADMIN_HUB_PENDING_VAT`; input VAT is not
recognized and the stock is not requestable until an Admin review approves or
rejects the evidence. Approval reclassifies inventory cost to recoverable input
VAT only when the supplier and buyer VAT checks pass; rejection leaves gross
cost capitalized. Both decisions release goods into the normal `ADMIN_HUB`.
`idempotencyRequestHash` binds a retry key to the normalized purchase details.
Admin-to-distributor movements are consignment/custody transfers: dispatch
creates no wholesale revenue or distributor receivable, and later distributor
sales use the existing sales/COGS accounting path. Local Admin Hub freight is
posted as delivery expense and carrier payable at dispatch; actual NCM freight
is posted as delivery expense and carrier payable only after confirmed delivery,
using the shared NCM booking flow.

Every shipment requires saved passing manufacturer checks for product availability,
quality, requested color, requested size, and packaging. Self-store eligibility
requires the manufacturer and distributor profiles to share the same account.
These manufacturer preparation checks do not apply to Admin Hub shipments.
NCM shipment returns record the manufacturer's request state/reason and carrier
status; a return request does not itself receive, inspect, or restock goods.
Manufacturer damage claims are separate from customer refunds and NCM settlement:
damaged stock remains quarantined, claims snapshot manufacturer cost, and Admin
approval is required before credit posting or a consolidated physical return is
dispatched. Physical return is represented as a `MANUFACTURER_DAMAGE_RETURN`;
approved replacement is represented by a separate `MANUFACTURER_REPLACEMENT`
stock transfer. Replacement preparation blocks on insufficient factory stock,
uses the normal manufacturer dispatch and distributor receipt path, and closes
the claim only after all good units are received.
transfer and is not labeled carrier-booked before an external booking exists.
Manufacturer receipt must account for every dispatched SKU quantity and is
idempotent. Physically received goods move into the manufacturer's damaged
location. A short count creates an open in-transit discrepancy, leaves the claim
in `RECEIPT_EXCEPTION`, and does not post an automatic write-off; full receipt
closes the claim. After an Admin investigation note exists for every shortage,
Admin may approve a final write-off, which moves the missing quantity from
transit to the manufacturer's `LOST` location and closes the claim. No second
COGS expense is posted because damaged-return cost was already recognized
during customer-return/exchange inspection. Received goods remain quarantined
until a separately recorded disposition.

### 3.7 Location-aware pricing and local manufacturer assignment

The schema includes explicit coverage and pricing metadata for Nepal-specific local ordering rules:

| Model | Core fields | Notes |
| --- | --- | --- |
| `LocationMapping` | `code`, `name`, `type`, `province` | canonical Nepal province/district code map used for normalization and matching |
| `NcmBranch` | `name`, `provinceName`, `districtName`, `coveredAreas`, `isActive` | active branch and covered-area choices exposed by the shared location lookup API |
| `ManufacturerLocation` | `manufacturerId`, `province`, `district`, `isActive` | local dispatch coverage by manufacturer, keyed to deliverable province/district pairs |
| `LocationProductDiscount` | `productId`, `distributorId`, `province`, `district`, `discountPercentage`, `isActive` | per-product discount rule keyed to the customer district and expected fulfilling distributor; `distributorId` may be null for legacy all-distributor rules |

The `Order` row also captures the resolved local-pricing decision in:

- `locationDiscountDistributorId`
- `locationDiscountProvince`
- `locationDiscountDistrict`
- `locationPricingSnapshot`

These fields lock each order shipment to the backend-resolved local discount and distributor. Pricing uses the distributor selected by checkout from active distributor-ledger stock; it does not depend on `ManufacturerLocation` or `ManufacturerInventory`. The legacy `locationDiscountManufacturerId` field remains for historical records only.

Checkout and direct-order creation also store an additive `pricingSnapshot` object inside the existing `locationPricingSnapshot` JSON column. Version 3 records accepted NPR Decimal values as strings, including line unit prices, quantities, product discounts, order-level discount allocations by line, each line's returnable net merchandise value, its commercial-rounding allocation, shipping/adjustments, final payable, calculation time, and pricing-rule version. Order-level discounts remain separate from product discounts in the totals and are allocated only to eligible reward-tier lines; the line allocations reconcile to the order discount components and final commercial rounding. `Order.items` also retains additive line-allocation fields for operational consumers. Return/exchange valuation uses these accepted allocations and deterministically divides line cents among units across multiple partial claims. Historical snapshots are read through a compatibility path and are not rewritten; available saved reward and pricing data is used to derive their line allocations. `Product.price`, `Product.costPrice`, `Order.amount`, `Order.deliveryFee`, and `Order.loyaltyDiscount` remain Float-backed; current Float writes are compatibility mirrors, not exact Decimal persistence. No schema migration was added for this snapshot increment. A future Float-to-Decimal migration requires explicit API/portal reader compatibility, historical conversion comparison, and verified isolated-database validation before deployment.

Admin fixed-amount adjustments are stored as immutable `OrderPriceAdjustment`
rows and mirrored as metadata in `locationPricingSnapshot`; the original
accepted pricing snapshot is retained and overlaid for order totals, COD
calculation, and delivered-sale accounting. Apply
`20261203100000_admin_order_payment_adjustments` and regenerate Prisma Client
before deploying these models and Admin order controls.

For current checkout orders, the accepted `pricingSnapshot.totals.finalPayableTotal`
is the COD amount and already includes the delivery fee. Distributor delivery
OTP reads that snapshot as the collection authority; only legacy orders without
a valid snapshot use `Order.amount + Order.deliveryFee`. Do not add the
delivery-fee mirror to a snapshot final total.

### 3.8 Marketing cards and campaigns

| Model | Core fields | Notes |
| --- | --- | --- |
| `MarketingCampaign` | `marketingPartnerId`, `isOwnStore`, `maxScansPerCustomer`, `targetScopeType`, `benefitConfig`, `requestedQuantity`, `status` | partner or in-house campaign definition; non-distributor Own Store per-customer scan cap defaults to one |
| `MarketingCampaignProductRule` | `productId`, `campaignId` | one editable preferred campaign per product; Admin-managed and applied when attaching or refreshing order cards |
| `MarketingCardBatch` | `campaignId`, `batchCode`, `quantity`, `status` | card batch control |
| `MarketingCard` | `cardCode`, `serialNumber`, `qrTokenHash`, `partnerId`, `assignedPartnerId`, `assignedOrganization`, `isPublic`, `campaignId`, `batchId`, `exchangeLockRequestId`, `physicalStatus` | individual card instance; `qrTokenHash` stores only the hash of an HMAC-derived stable QR token; the next available serial is chosen within a campaign |
| `MarketingCardOrder` | `cardId`, `orderId`, nullable `manufacturerId`, nullable `distributorId` | card-to-order association |
| `MarketingCardAssignment` | `cardId`, nullable `manufacturerId`, nullable `distributorId`, status/receipt fields | stock assignment to a hub; new assignments target distributors |
| `MarketingCardCustomer` | `cardId`, `customerId`, `status`, `scannedAt`, `scannedProvince`, `scannedDistrict`, `assignedOrganization`, `scanWeekIndex`, `activatedAt`, `otpExpiresAt` | customer card ownership, indexed scan-limit data, and non-street-level province/district snapshot for aggregate scan reports |
| `MarketingBenefit` | `campaignId`, `benefitType`, `value`, `maxDiscountAmount`, `percentage`, `quantity`, `productTier`, `rewardValidityDays` | campaign benefit definitions; Own Store rewards target ALL/S/A/B product tiers, percentage discounts may set an optional maximum rupee discount, and optional reward validity is configured in days from claim |
| `MarketingBenefitRedemption` | `cardId`, `benefitId`, `customerId`, `status`, `claimedAt`, `rewardExpiresAt`, `redeemedAt`, `suspendedFromStatus`, `suspendedAt`, `suspensionReason`, `suspendedForReturnId` | claim/redemption lifecycle; each claim snapshots its own expiry timestamp from `claimedAt` and the benefit's configured validity; campaign end/card expiry do not shorten an existing claim. Return suspension preserves that timestamp |

`MarketingBenefit.expiresAt` is retained in the database as `legacyExpiresAt`. It remains a deadline for making a new claim, but does not replace the per-claim expiry. A blank `rewardValidityDays` produces a new claim with no expiry. The compatibility migration backfills existing claimed or return-suspended rewards from the legacy absolute expiry when present; otherwise, when validity days are configured, it calculates expiry from the historical `claimedAt`. Claims with neither value remain non-expiring.

Marketing-card QR tokens are deterministically derived from the card ID using `JWT_REFRESH_SECRET`; only their SHA-256 hashes are stored. The Admin print endpoint recomputes and returns the same token without changing the card hash. Tokens from cards created before this change cannot be recovered from their one-way hashes: Admin is prompted before replacing those legacy tokens, and only unused, unattached cards can be replaced. The replacement is audited, invalidates the old legacy print once, and remains stable on later prints. Keep `JWT_REFRESH_SECRET` stable while these cards need to be reprinted.

Campaign benefit allocation is validated by the backend: percentages are whole numbers from 0 to 100, fixed quantities are non-negative whole numbers, each benefit uses only one allocation mode, and combined percentage shares cannot exceed 100%. Percentage allocations use the campaign's cumulative generated-card count, avoiding a fresh rounding calculation for every batch.

Partner card rejection is recorded as a card-scoped `CARD_REJECTED_BY_PARTNER` event and is idempotent; it does not create or alter a customer redemption, so an unlinked suspicious card can be flagged without attributing it to the wrong customer. The event blocks later customer verification, activation, reward reveal/claim, and partner redemption, and is surfaced by partner validation. Existing `REJECTED` redemption rows remain recognized for compatibility. An Admin with `marketing_card:admin_manage` can review and clear an active rejection through `POST /api/marketing-cards/admin/cards/:cardId/rejection/resolve`; the required 1–500 character reason is stored in a `CARD_REJECTION_REVERSED` event whose `referenceId` points to the rejection it clears, and any legacy rejected redemption row is removed transactionally. Rejection state follows this explicit event reference rather than timestamp order, so equal-timestamp events and later partner rejections cannot resurrect or hide prior states; the audit history is retained. If a card reward has already been consumed when its original order is returned, the reward remains suspended to prevent reuse, but the already-completed downstream order is not rewritten or financially clawed back.

`MarketingCampaign.cpaRate` is mutable, and `MarketingBenefitRedemption` does not snapshot the rate used when redemption occurs. New partner `BENEFIT_REDEEMED` card events therefore store the CPA-rate snapshot as event metadata and link `referenceId` to the redemption; accounting uses that same captured value. Accounting Health uses these partner events (not customer-claimed checkout rewards) to identify missing new CPA journals or bills. Historical events without the snapshot remain unknown and must not be backfilled from today's campaign rate. This metadata addition uses the existing JSON event field and requires no schema migration.

`20261203194000_marketing_card_return_reward_suspension` adds per-redemption
suspension history. On customer return submission, the linked reward becomes
`SUSPENDED`; a rejected request restores the previous `CLAIMED`/`REDEEMED`
state or deletes a row created only to block use during review. A suspended
partner redemption keeps `redeemedAt` and `suspendedFromStatus`, so historical
partner-provided benefit counts remain stable. Exchange requests do not suspend
or cancel the original card reward; their exchange lock is cleared on rejection
or completion.

Own Store campaigns may have no marketing partner. Their cards can be tracked as public-to-everyone, assigned to an existing partner, or assigned to a custom organization name. Physical campaign card stock is assigned to active distributors and received/attached through distributor-scoped APIs; old manufacturer assignment references remain available for historical records. Public, partner, and custom-organization Own Store cards can be scanned by any logged-in customer without an attached/delivered order; card-code entry and QR scan attempts are recorded in `MarketingCardEvent`. The first successful QR scan consumes each physical card. The campaign's configurable `maxScansPerCustomer` cap (default one per account for the campaign lifetime) applies to these assignment types, in addition to the five-per-campaign weekly cap; organization-assigned cards also retain a two-per-campaign, per-organization lifetime cap. Distributor-assigned Own Store cards are attached to a specific order and can be scanned/claimed only by that delivered order's customer. This order-linked path bypasses all scan caps, allowing distinct distributor cards on multiple delivered orders to each grant a claim, while each physical card remains single-use. Customer scans snapshot the assigned organization and a Nepal-time Monday-based calendar-week index when quotas apply. Claimed Own Store discounts, vouchers, and gifts are stored as `CLAIMED` rewards; checkout atomically redeems selected discount/voucher rewards, while gifts create customer entitlements.

Admins can maintain one preferred campaign per product through the Marketing Cards page. At attachment time, the backend uses active, unexpired preferred campaigns when distributor stock is available; a product preference overrides that campaign's minimum-order and geographic targeting rules. If an order has multiple matched products/campaigns, it chooses randomly among those campaigns. Otherwise it falls back to the existing campaign eligibility and weighted random selection. The card within a selected campaign is the lowest available serial. Distributors can refresh before handoff; the prior valid card returns to stock for other orders, but event history prevents that same order from cycling back to a previously released card. Changes are locked once delivery handoff begins. Apply `20261205230000_marketing_card_product_campaign_rules` to add product rules, persist/backfill card serials, and index refresh history.

Admin partner analytics are scoped to one partner and return campaign card/scan/reward counts, distributor card totals, and separate province/district scan and distributor-assignment aggregates. Scan location fields are copied from the customer's first saved address when the scan is recorded; historical scans without snapshots are reported as `Unknown`. The report does not expose customer identities or street-level addresses.

### 3.8 Finance, accounting, and tax

The schema includes a full accounting engine with:

- `Account`
- `FinancialAccount`
- `TreasuryReconciliation` and `TreasuryReconciliationLine`
- `AccountPayable`
- `ManufacturerSettlementRequest`
- `DistributorSettlementRequest`
- `AccountReceivable`
- `JournalEntry`
- `JournalLine`
- `AccountingParty`
- `AccountingDocument`
- `AccountingAllocation`
- `AccountingPeriodCloseChecklistTemplate`
- `AccountingPeriodCloseEvent`
- `CollaborationFeeCreditApplication`
- `DistributorServiceEarning`
- `AccountingPeriod`
- `FiscalYear`
- `TaxConfiguration`
- `VatRateVersion`
- `CorporateTaxPolicyVersion`
- `TaxFilingRecord`
- `TaxFilingPayment`
- `TaxFilingAmendment`
- `NepaliCalendarYear`

- `SellerTaxProfile`
- `TaxRegistrationVersion`
- `SalesInvoice`
- `TaxDocumentOperation`
- `TaxDocumentOperationAttempt`
- `PaperBillBook`
- `PaperBillBookAllocation`
- `SalesInvoiceAdjustment`
- `OperatingExpense`
- `DirectIncome`
- `FinancialCategory`
- `SettlementReversion`

The standard chart of accounts and accounting mappings are idempotently seeded
into `Account` and `AccountingAccountMapping`; database rows are used at
runtime, and existing account balances and configured mapping choices are
preserved. The seed includes distributor hub counter-sale expense account 6450,
commission expense account 6460, and their mappings. The
`20261216140000_distributor_hub_compensation_account_mappings` migration only
added mappings when those account rows already existed, so it could do nothing
on an unseeded database. The follow-up
`20261216170000_distributor_hub_compensation_accounts_and_mappings` migration
creates the required parent/expense/liability account rows and the
`DISTRIBUTOR_COUNTER_SALE_EXPENSE`, `DISTRIBUTOR_COMMISSION_EXPENSE`, and
`DISTRIBUTOR_PAYABLE` mappings without replacing existing accounts or
administrator-configured mappings; it does not replace the full chart-of-
accounts seed.
The `20261221140000_distributor_hub_sale_receivable_mapping` migration adds the
`DISTRIBUTOR_HUB_SALE_RECEIVABLE` mapping to account 1190 when it is missing,
so direct hub-sale accounting does not depend on rerunning the seed.
Monthly close checklist definitions are stored as versioned
`AccountingPeriodCloseChecklistTemplate` rows. Each close submission snapshots
its template version and completed items into `AccountingPeriodCloseEvent`, so
later checklist versions do not rewrite historical close evidence. Apply
`20261203173000_accounting_close_checklist_templates` and run the approved seed
procedure before enabling the versioned checklist API.

`TreasuryReconciliation` stores a mapped bank/wallet CSV statement run or dated physical cash count, including its source filename/hash, account, period, creator, status, and immutable summary snapshot. Statement lines retain only mapped date, amount, description, reference, optional running balance, and exact auto-match links to `CashTransaction`. The API matches only unique same-day, same-signed-amount book transactions and, when supplied, an exact reference; ambiguous or unmatched rows remain exceptions. These records are evidence workpapers: they do not post journals, change `FinancialAccount.currentBalance`, or require independent review. The `20261130100000_treasury_reconciliations` migration must be applied and Prisma Client regenerated before deployment; creating the schema migration is not evidence that it has been applied.

`DirectIncome` stores Other Income amounts as `Decimal(20,2)`. Its nullable `idempotencyKey` and `requestPayloadHash` fields protect retries and changed-payload key reuse; the direct-income migration also creates the linked `CashTransaction` with its own idempotency key and posts the GL journal atomically. Because the migration converts the legacy Float amount to cents, reconcile existing direct-income amounts against their cash transactions and journals before production deployment. Apply `20261207100000_direct_income_idempotency` and regenerate Prisma Client before deploying this change.

This layer indicates the platform is designed beyond simple ecommerce transactions and includes operational finance, AP/AR, and reporting.

Fixed assets retain a financial book (`currentBookValue`, `accumulatedDepreciation`, method, residual value, and useful life) separately from a provisional per-asset tax estimate (`taxWrittenDownValue`, `taxAccumulatedDepreciation`, tax method and rate). `availableForUseDate` anchors the depreciation life; `depreciationOpeningDate` prevents migrated opening balances from being recalculated as historical depreciation. A BS-period `FixedAssetDepreciationRun` stores the fresh-preview hash, totals, actor and linked financial journal. Per-book `FixedAssetDepreciationEntry` rows retain opening/closing balances, method snapshots, eligible days, and opening-balance history. The `20261130230000_fixed_asset_depreciation_books` migration preserves existing book balances as opening balances and seeds the separate tax estimate from those balances; this migration is additive and must be applied, then Prisma Client regenerated, before deploying the updated endpoints. The tax book is not a Nepal IRD block-pooling implementation or tax filing calculation.

The P4.2 expense/payable pilot adds fixed-precision NPR Decimal fields for `OperatingExpense.amount`, `vatAmount`, `paidAmount`, and `payableAmount`; `AccountPayable.creditAppliedAmount`; supplier-return debit/VAT amounts; and selected settlement-reversion snapshots. `OperatingExpense` is the authoritative source for expenses recorded through `POST /api/finance/record-operating-expense`; its transaction links the source to the upfront payment, payable remainder, supplier BILL/allocation when a registered supplier is selected, and balanced journal. The staged `20261115120000_expense_payable_decimal_pilot` migration was applied only to isolated `clothing_test`; it does not establish deployment status or real historical expense/return conversion. Refer to the accounting precision policy for synthetic drift and the remaining acceptance gates.

Manufacturer settlement request creation uses the existing `ManufacturerSettlementRequest` Decimal amount/paid fields and nullable unique idempotency key; this increment adds no schema migration. The controller checks available payable in a Serializable transaction, creates the request and audit event together, and requires callers to supply the stable key. The key is compared against manufacturer, request type, normalized amount and notes on replay.

`CollaborationFeeCreditApplication` records a source-verified partner credit offset against a later same-partner invoice. It links the original credit-note journal, stores the idempotency key and Admin actor/notes, and is committed with paired `OFFSET` allocations and both document balance updates. It does not create a second journal or represent a cash refund.

`AccountingPeriodCloseEvent` stores append-only close submissions, reviewer decisions, reopen requests/decisions, the cycle sequence, and the submitted checklist snapshot. Close-state changes and `SystemAuditOutbox` entries commit in the same serializable transaction. The close-pack endpoint derives a content-hashed internal JSON snapshot from these events and records each export hash through the audit outbox; it does not fetch or validate the referenced evidence. The additive `20261114184000_accounting_period_close_approvals` migration must be applied and verified in an isolated database before deploying this workflow; existing closed periods without approval events are not automatically treated as approved or reopenable.

`AccountingActionApproval` stores the normalized action payload and hash, maker/reviewer account IDs, status, idempotency key, decision reason, and execution result; `AccountingActionApprovalEvent` stores the sequenced request/review history. Approval execution and its audit-outbox event share a transaction, and the reviewer must be a different active Admin from the maker. Covered code paths include journals/opening balances/reversals, COA and Treasury setup, VAT actions, fixed-asset write-offs, distributor refund payouts/netting, settlement corrections, NCM remittance/variance actions, paid operating expenses, manual Other Income receipts, and supported open manufacturer/distributor obligation adjustments. Apply and verify `20261218140000_party_obligation_adjustments` on an isolated database before using the adjustment flow; this migration is not evidence of deployment.

P4.2-R19 adds `AccountingAllocation.reversesAllocationId`, a nullable unique self-reference identifying the original CASH allocation for each receipt reversal. Full customer-receipt correction preserves the original receipt and allocations, links REVERSAL allocations to them, and records the separate cash/settlement amounts and approval audit in `SettlementReversion`. The additive `20261116171600_customer_receipt_reversal` migration is unapplied; validate and rehearse it against an independently verified isolated database before deployment. Mocked service tests do not establish persisted transaction or rollback correctness.

`NepaliCalendarYear` stores one BS year, the Gregorian date corresponding to Baisakh 1, and 12 month lengths in Baisakh-to-Chaitra order. The calendar service derives every later AD date (and weekday) from these values. Configure consecutive years with continuous, non-overlapping AD dates. Creation and updates are serializable and audited, and identical retries are idempotent. Updates or additions are restricted to BS years overlapping the current fiscal year or later; past-only fiscal years remain locked. Updates must preserve continuity with configured neighboring years so prior reports are not silently relabeled. Apply `20261107090000_nepali_calendar_years` and regenerate Prisma Client before using the Admin Nepali Calendar or configured BS finance date ranges. Financial and tax APIs accept date-only BS values with `calendar: "BS"` and convert them to Gregorian `DateTime` instants at Asia/Kathmandu day boundaries; persisted transaction dates remain Gregorian instants rather than BS strings.

`ManufacturerProductionRequest.approvedUnitCogs` is the approved base unit COGS. New requests use `costTermsVersion = 2`: `approvedDeliveryCost` stores batch-total production other cost, allocated over actual good units and included in `ManufacturerInventoryCostLayer.unitCogs` (14 decimal places so the batch total is not prematurely rounded); new layers have zero separate delivery overhead. Existing version-1 requests keep their legacy per-unit `approvedDeliveryCost` interpretation, stored as `unitDeliveryCost`. New manufacturer registration requires a 9-digit PAN or VAT number; the production request snapshots this supplier identity at approval so later profile edits do not rewrite the payable bill's tax identity.

For posted accounting, accepted production layers are traced to distributor stock through `StockTransferShipmentLineCostLayer` and good-receipt `InventoryLedgerEntry.productionCostLayerId` values. Admin acceptance of production posts accepted good-unit value to inventory (1140), input VAT to receivable (1150) only when the supplier has a valid VAT identity, the supplier invoice is verified and dated, and the buyer was VAT-registered at that date, and the corresponding gross manufacturer payable (2160) in the same transaction. An idempotent payable bill keyed to the production request snapshots the supplier's PAN/VAT identity. Otherwise VAT is included in capitalized cost and no input VAT receivable is posted. `ManufacturerInventoryCostLayer.inputVatRecoverable` records the acquisition-time treatment; subsequent VAT registration cannot retroactively create an input credit. The cost layer also records its payable-recognition point; downstream delivery records COGS (5100) and inventory relief (1140) without accruing the manufacturer payable again. Distributor order fulfillment records the consumed layer ID on its `FULFILLMENT` ledger movement and persists its accepted cost allocation in `Order.items`. Existing received stock without ledger layer provenance is not assigned a guessed layer cost, and its historical payable recognition is not inferred. Manufacturer-paid local transfer freight is recognized as delivery expense (6430) and manufacturer payable (2160) on dispatch, when the carrier service is performed; the same transaction creates an idempotent `MANUFACTURER_LOGISTICS` payable bill keyed to the shipment. Manufacturer logistics payouts allocate against those bills and retain the existing shipment-level paid/outstanding status. Accounting Health separately compares posted 2160 `MANUFACTURER_PRODUCTION` journals to request-linked production bills and `MANUFACTURER_LOGISTICS` journals to shipment-linked freight bills. These checks are source-scoped; legacy delivery-accrued costs, other manufacturer payable sources, and historical balances remain unresolved.

`AccountingEvent` also serves as the durable delivered-sale outbox for NCM and distributor self-delivery. The delivery transaction stores a versioned source snapshot and payload hash; `nextAttemptAt` and `claimedAt` support scheduled retries and stale-claim recovery. The worker links the journal to the source event and commits journal creation plus the `POSTED` event state atomically. These fields are present in the checked-in `0_init` baseline. Older notes that call `20261017000000_delivery_accounting_outbox_schedule` an unapplied migration refer to a directory absent from this repository; confirm the target database independently before deployment.

Completed self-delivery and phone orders create immutable `DistributorServiceEarning` rows with delivery charge, zero new per-delivery incentive, commission/tax snapshots, and linked journal/payable `AccountingDocument` references. A separate `STOCK_TRANSFER` earning pays the configured rate for each product unit successfully delivered by NCM, self-delivery, phone order, or hub walk-in sale; it is additive to channel-specific delivery/counter-sale compensation and snapshots the per-unit rate and order quantity. Historical NCM-only `NCM_TRANSFER` earnings remain included in the unified stock-transfer statement category. Both use expense account 6440; later merchandise returns do not reverse delivered-unit compensation. Completed hub walk-in sales also use a separate `COUNTER_SALE` earning, approved `counterSaleCharge` rate, and expense account 6450. Historical incentive values in old earning snapshots are preserved. At physical acceptance of an eligible hub-sale return, compensation reversals are idempotent and limited to the returned share: `COUNTER_SALE` is prorated by returned merchandise value and `STOCK_TRANSFER` by returned unit count, with each capped at original payable less prior reversals. Matching payable credit notes and expense reversals use the same amounts. These reversal credit notes offset open service-earning documents; unapplied credits remain in the payable subledger and are applied to later service-earning bills. `appliedReversalAmount` records how much has been applied. Payable subledger balances treat open credit notes as reductions. Admin-configured `DistributorBonusPlan` records define additive monthly completed-self-delivery tiers; eligible closed periods create idempotent `DistributorBonusEarning` records with delivery-count/tier snapshots and linked journal/payable documents. Distributor settlement requests snapshot gross earnings, legacy incentives, target bonuses, deductions, VAT, and itemized service lines; their `bonuses` column keeps the target-bonus total separate. Admin payouts allocate against earning documents and clear control 2190. Old `DistributorSettlementRequest` and `AccountPayable` data remain a legacy reconciliation path; do not generate duplicate expense accruals for deliveries already represented by an earning snapshot.
Commission basis is `NET_SALES` or `GROSS_PROFIT`; gross profit is net product sales less delivered-unit COGS (including supported nonrecoverable VAT, excluding operating overhead) and is floored at zero for commission. Active legacy rate cards marked `NET_PROFIT` migrate to `GROSS_PROFIT`; historical `DistributorServiceEarning` basis and snapshots remain unchanged. The additive `20261214160000_migrate_net_profit_commission_basis_to_gross_profit` migration updates only pending/current/future rate-card terms.

Admin-issued distributor settlement requests persist an `allocationPlan` JSON
snapshot on `DistributorSettlementRequestToken`. Each row identifies the
receivable/payable document, source type/ID, document number, side, cash-or-offset
allocation, and amount. Settlement posting targets those documents rather than
re-running FIFO across sources; the snapshot remains useful for historical
reconciliation after the documents close. The additive
`20261214150000_distributor_stock_reconciliation` migration also adds cycle-count
review/idempotency fields, final stock-return disposition fields, and scheduled
damaged-goods pickup records. Verify and apply it only through the reviewed
database migration process.

`DistributorDeliveryFulfillmentAttempt` records each partial or complete distributor self-delivery, with accepted SKU quantities, immutable consumed-cost snapshots, allocated merchandise/freight/COD amounts, actor, request hash, and idempotency key. A remaining quantity can be delivered only in a later attempt. Each successful attempt consumes only its own reserved inventory, creates its own delivered-sale outbox event and attempt-linked invoice, and accrues commission on that attempt's canonical sales/COGS. The fixed delivery charge is recognized once; the delivery fee is allocated across attempts with the final attempt taking any rounding residual. COD cash events link to the attempt and `Order.payment` is set only when verified collections cover the full expected amount. A COD `DeliveryOtpChallenge` binds to the canonical attempt item/amount hash so changing the selection invalidates the challenge. `SalesInvoice.orderId` is no longer unique: legacy order-level invoices remain supported and new partial-delivery invoices are uniquely linked by `fulfillmentAttemptId`. The read-only Admin earning reconciliation report checks immutable snapshots and component arithmetic, payable/journal source and amount integrity, journal status/balance, missing earnings on completed self-delivery assignments, and missing per-attempt earnings or partial-delivery attempt history. It does not rewrite posted records or infer historical rates/COGS. `20261214130000_distributor_delivery_attempts` is additive; verify the migration state on the authorized database and reconcile legacy records separately.

`20261223120000_exchange_delivery_otp` adds optional exchange-request and active-exchange bindings to `DeliveryOtpChallenge`, preserving the existing order-delivery OTP key and hash behavior. Apply it through the reviewed migration process and regenerate Prisma Client before enabling distributor exchange handoff verification.

NCM-delivered COD records receivable `AccountingDocument` rows by source order against control 1170 only after NCM order-detail reconciliation confirms `payment_status: Completed`. A confirmed NCM batch requires a bank reference, accrues the carrier fee to 6430/2180, creates its payable document, then allocates gross COD and fee payable against the remittance journal in one transaction. Accounting Health checks the fee chain across the posted `NCM_CARRIER_FEE_ACCRUAL` 2180 credit, the matching `NCM_CARRIER_FEE` bill, its `AccountingAllocation` amount/journal link, and the linked `PAYMENT` journal's 2180 debit. Distributor-collected COD uses party documents against 1190; distributor-paid refunds and delivery compensation use payable documents against 2190. `AccountingHealth` compares these source-specific open balances to their respective GL controls and checks every stored `Account.currentBalance` against the debit/credit totals of posted and reversed `JournalLine` records. Reversed original journals remain included because their separately posted reversal entry offsets them. An opening balance without a journal is surfaced as a variance; the check does not imply operational subledger coverage. Its control-coverage registry enumerates the 23 configured balance-sheet control accounts and labels each as source-scoped, legacy-partial, treasury-register-only, unreconciled, or missing; source-scoped is not equivalent to fully reconciled. By policy, legacy/opening balances remain flagged and are not automatically converted until Finance reviews and approves a documented cutover. The endpoint intentionally reports partial coverage while historical and other-party documents remain unreconciled.
The endpoint also returns `accountingDocumentIntegrityReconciliation`, a read-only arithmetic and reference-integrity check across `AccountingDocument` and `AccountingAllocation`: original/allocated/remaining balances, status consistency, effective allocation totals, reversal links, and journal-entry existence. Results are grouped by side/source type, with credit notes reducing net outstanding balances and a bounded exception sample. This adds no schema change and does not establish source-event completeness or a complete document-to-control mapping; legacy `AccountPayable`/`AccountReceivable` comparisons remain separate and partial.

Marketing CPA payouts use the existing `FinancialPayout` lifecycle with target
`MARKETING_CPA_PAYABLE`; no new database column or migration is required. The
confirmation transaction creates the 2170 debit / mapped Treasury credit
journal, an `OUTFLOW` cash transaction, a `CASH` `AccountingAllocation`, and
the updated bill balance. Returned-funds corrections preserve the original
allocation, add a linked `REVERSAL` allocation, restore the bill and Treasury,
reverse the source journal, and mark the payout `REVERSED`. These records
represent cash only: the flow does not classify or post withholding tax, and a
net payment leaves the unpaid portion of the bill open. The legacy
`MarketingPartnerSettlement` table is not migrated or inferred into this path;
historical settlement reconciliation and full account 2170 reconciliation
remain open.

Generic `ACCOUNT_PAYABLE` and `MANUFACTURER_PAYABLE` payouts reuse the existing
`FinancialPayout.amount`, `settlementAmount`, `adjustmentType`, and
`adjustmentAmount` columns. An independent confirmation checker may update
those fields to the evidenced cash amount and approved fine/discount before
the payout is finalized; the same transaction reconciles the reservation,
payable history/balance, cash movement, and journal. No schema migration is
required. CPA and distributor settlement targets retain their dedicated
adjustment restrictions.

`SellerTaxProfile` stores the seller's legal identity and PAN. `TaxRegistrationVersion.taxStatus` stores `UNREGISTERED`, `PAN_ONLY`, or `VAT_REGISTERED`; no effective status record resolves to `UNREGISTERED`. `VatRateVersion` separately stores append-only VAT rates and UTC effective intervals. Output VAT calculation requires both an effective VAT-registration status and an explicit rate for the source transaction tax point; missing rates do not fall back to `TaxConfiguration`. Delivered sales and returns resolve registration/rate from the transaction tax point. Unregistered sales use internal-only records, and statutory paper-bill recording is rejected.

The VAT defaults on tax configuration, manufacturer-production cost records, and new distributor service-fee rate cards are zero, not assumed rates. The migration `20261115060000_remove_unapproved_vat_defaults` changes column defaults only; it does not rewrite existing rows or attest to their validity. Manufacturer quotes applying VAT must provide an explicit positive rate and invoice reference. Distributor rate-card values do not verify invoice evidence or approve input VAT. Apply and validate this migration only against an isolated database before any production rollout.

`CorporateTaxPolicyVersion` stores effective-dated base rates, optional progressive brackets, and JSON context rules for rate overrides, discounts, and penalties. Only future versions can be cancelled; applied policy history is retained. The finance tax projection and financial statement share one calculator and show no tax estimate when no applicable policy exists.

`SalesInvoice` stores an immutable seller/buyer/line/tax snapshot for an order and may be linked to one `DistributorDeliveryFulfillmentAttempt`; its `orderId` is non-unique to support separate invoices for partial deliveries, while its required idempotency key keeps both order-level legacy invoices and attempt invoices replay-safe. The shared delivered-sale accounting poster handles online and hub sales, resolves effective tax registration/rate from the delivery tax point, extracts output VAT from the accepted VAT-inclusive total, and posts the taxable product/delivery amounts and VAT to the ledger. `billMedium` distinguishes physical, electronic, and no-statutory-bill choices from issuance state. Physical issuance retains its serial, issuer, and timestamp; electronic issuance remains pending until provider confirmation. Legacy “no physical copy” rows are marked `LEGACY_NO_PHYSICAL` where the historical choice cannot be inferred. `PaperBillBook` and `PaperBillBookAllocation` track physical PAN/VAT books and non-reusable distributor serial ranges. New allocations start as `PENDING_ACCEPTANCE`; the distributor confirms physical receipt through its portal, which records `acceptedAt`/`acceptedBy` and activates the range. Bill-number validation and packing accept only active allocations. Existing active rows remain active for backward compatibility. The assigned order captures the customer's bill medium and actual physical bill number during the packing checklist; a direct hub sale captures the choice at sale creation. Delivery is blocked until a distributor records that choice, and a requested number must belong to that distributor's active allocation. Admin can audit per-hub issue records and filter all online/direct orders by placement date; online issue status falls back to the linked invoice when the assignment has no bill choice.

`TaxDocumentOperation` stores an idempotent provider-neutral issue or reversal request linked to a sales invoice and, for reversals, optionally a `SalesInvoiceAdjustment`. `TaxDocumentOperationAttempt` retains attempt number, outcome, request hash, provider reference/document number, response code/message, and timestamps; raw customer/tax request and response payloads are not stored. Operations begin `NOT_CONFIGURED`; this is lifecycle persistence only, not a live IRD integration. Returns append linked `SalesInvoiceAdjustment` records and reversal operations without rewriting the original invoice. Exchanges record an original-invoice reversal and replacement invoice/issue operation for replacement items; related COD, refunds, and GL movements remain separately recorded. These controls do not generate or print statutory documents, validate legal serial formats, or submit to IRD/third-party e-billing.

`OperatingExpense` supplier VAT is separately recorded as pending, verified, or rejected; Finance review requires supplier identity, invoice reference/evidence, a reconciled taxable base/VAT/rate, and buyer VAT registration on the invoice date. Verification posts a linked input-VAT reclassification journal, and verified records are immutable through ordinary expense edits. Manufacturer production input VAT likewise requires retained invoice evidence and registration at acquisition before it is recoverable. `TaxFilingRecord` stores the selected filing cadence, exact assigned period dates, posted-ledger estimate, sales-invoice/adjustment and partial verified-purchase reconciliation, opening/ending VAT input credits, IRD assessment, payment credit applied, and any linked assessment-adjustment journal. Filing settlement and assessment-adjustment journals are excluded from period operating VAT calculations. An assessment variance requires an explanation and active accountant-selected offset account; it posts an idempotent balanced journal in the filing transaction. `TaxFilingPayment` stores actual partial/overpayments with Treasury/journal links; only overpayments require an exception reason, and overpayments post to GL account 1165 for carry-forward/application. `TaxFilingAmendment` preserves each filed-amount revision, IRD reference/date, accountant reason, evidence link, offset account, and linked balanced journal. A paid amendment that creates a VAT credit must post the offset to account 1165. Purchase reconciliation covers only verified operating expenses and evidenced, completed production invoices; other purchases, timing differences, returns, historical opening balances, and any GL variance require accountant reconciliation. VAT filing calculates from posted accounting and reconciles invoices/adjustments without filtering by bill medium or provider issuance status; the workpaper also reports medium, issue-provider, and reversal-provider breakdowns. Pending or failed electronic documents remain visible but are not treated as issued or excluded from taxable sales. These records are workpapers, not IRD submission integration.

Current bill-document behavior distinguishes physical, electronic, and no-statutory-bill choices from whether a document was actually issued. `TaxDocumentOperation` and `TaxDocumentOperationAttempt` retain provider-neutral issue/reversal status, idempotency, attempt outcomes, response metadata, provider references, and request hashes; raw customer/tax payloads are not stored. Exchange accounting records an original-document reversal and replacement invoice/issue operation; returns record linked adjustments and reversal operations. This is persistence and lifecycle support only: no IRD connector is configured, and no external submission is made. VAT filing includes taxable invoices independent of medium and provider outcome and surfaces separate medium/issue/reversal status breakdowns.

The checked-in migrations include the distributor compensation, tax, VAT, supplier identity, and paper-billing changes described here. Some older rollout notes cite migration IDs that are absent from this repository, including `20261027150000_distributor_service_earnings` and `20261027160000_effective_vat_rate_versions`. Treat the checked-in directories as the repository migration source of truth, but do not infer deployment status from them: compare the target's `_prisma_migrations` history and schema, review failed migrations before proceeding, regenerate Prisma Client from the deployed schema, and reconcile legacy financial rows separately.

`20261214120000_distributor_damage_loss_claims` adds the distributor/company
damage-loss adjudication record and its discrepancy, journal, and accounting-
document references. It has no historical backfill. The runtime standard chart
adds control 1195 for these new distributor receivables; distributor payables
remain in control 2190. Validate the full migration chain on an isolated
database before deployment.

### 3.9 Gift promotions and distributor gift stock

| Model | Core fields | Notes |
| --- | --- | --- |
| `CustomerLevel` | `levelNumber`, spend/order thresholds, perk fields, `productTier` | loyalty level rewards; `productTier` defaults to `ALL` and scopes perks to ALL/S/A/B |
| `GiftCatalog` | `name`, `sku`, `priceValue`, `category`, `isActive` | Reusable physical gift assortment; catalog removal is a soft archive |
| `LoyaltyTierConfig` | `tierName`, `triggerType`, `minSpendThreshold`, `giftTargetValue`, `isActive` | Configurable `ORDER_VALUE` trigger and exact gift value; loyalty gifts are configured on `CustomerLevel` |
| `AdminGiftPurchase`, `AdminGiftPurchaseLine` | Supplier/VAT/payment/journal references; gift, received quantity, current Admin quantity, landed cost, acquisition unit cost, optional `expiryDate` | Purchases receipt into Admin Hub stock. Invoice/VAT evidence, payment/payable and GL are atomic; VAT-review lots cannot transfer until reviewed |
| `AdminGiftMovementLog` | `purchaseLineId`, `movementType`, `quantity`, `referenceId`, `actorId` | Purchase receipt, custody transfer/return, expiry, discrepancy, and write-off history by cost lot |
| `DistributorGiftInventory` | `distributorId`, `giftId`, `adminGiftPurchaseLineId`, `quantitySent`, `receivedQuantity`, `quantityAvailable`, `quantityReserved`, `quantityDamaged`, `quantityMissing`, `quantityExpired`, `status` | Each transfer row is tied to its source Admin cost lot; pending dispatch is unavailable until distributor receipt is counted |
| `DistributorGiftMovementLog` | `distributorId`, `giftId`, `orderId`, `movementType`, `quantity` | Audit records for dispatch, receipt, reservation, customer handoff, restock, expiry, discrepancy, and loss |
| `GiftInventoryWriteOff` | Admin/distributor lot, write-off type/quantity, unit cost/amount, evidence, reason, journal | Evidence-backed costed-stock disposition; posts GL loss and inventory reduction |
| `GiftRewardEntitlement` | `customerId`, `sourceType`, unique `sourceKey`, exact `rewardValue`, `productTier`, `status`, checkout/order/gift/inventory references | Carries card, loyalty, or order-value rewards from claim through assignment and fulfillment; tier eligibility is checked against checkout product tiers before reservation |
| `PurchaseRewardCampaign` | Trigger, reward mode/odds, reward description, active window, cap, and reserved-award count | Admin-managed digital-voucher offer; campaign and terms are snapshotted when a customer checkout qualifies |
| `PurchaseRewardVoucher` | Campaign, authenticated-encrypted code payload, keyed fingerprint, status, optional expiry | One-time code inventory; plaintext is never returned to Admin campaign APIs, and a code is reserved atomically for at most one checkout |
| `PurchaseRewardOutcome` | Campaign, customer, order/checkout key, win result, status, qualifying timestamp, immutable snapshot | Idempotent per campaign and checkout; the customer can read a winning code only after all active checkout orders are delivered and paid |
| `ManufacturerGiftInventory`, `GiftMovementLog` | legacy manufacturer-owned gift records | Retained for historical data; not used for new distributor hub activity |

An order stores its gift catalog reference and the exact inventory batch reserved for it, using `assignedDistributorGiftInventoryId` for distributor hub orders while retaining the legacy manufacturer reference for historical orders. Loyalty gift allowances are represented by `CustomerLevel.giftAmount` and `giftDescription`; `CustomerLevel.productTier` scopes every configured loyalty perk to ALL/S/A/B and is snapshotted into `Order.rewardApplied`. Card benefits store the same `productTier` on `MarketingBenefit`; discount/voucher checkout discounts use only matching-tier line subtotals, and claimed card gifts are reserved only when the checkout includes a matching-tier item. Card gifts become pending entitlements when claimed and remain pending if the next checkout does not match their tier. Admin purchases maintain acquisition cost independently of reward value. Supplier invoice goods and landed costs debit GL 1140; cash paid credits the selected Treasury account and the unpaid amount credits AP 2110. VAT-bill stock is held from transfer until review; approval debits input VAT 1150 and removes that amount from lot cost. Transfers are custody-only and reduce Admin lot quantity while creating pending distributor lot rows. The distributor records good, damaged, and missing quantities; only good acknowledged units become available. FEFO selects unexpired lots, while a lot without an expiry date remains eligible. At confirmed customer handoff, purchased gift COGS debits 5100 and credits inventory 1140; an intact non-expired return reverses that entry. An expiry after reservation changes `giftStatus` to `EXPIRED`, moves reserved units to the expired bucket, leaves the main order delivery intact, and flags Admin resolution without COGS. Evidence-backed damage/loss/expiry write-offs debit 5500 and credit inventory 1140.

The current schema and checked-in migration history define the gift entitlement, Admin purchase lots, custody transfers, receipt discrepancies, expiry, and write-off workflow. Migration `20261218120000_reward_product_tier_eligibility` adds reward tier eligibility to loyalty levels, marketing benefits, and gift entitlements with a backward-compatible `ALL` default. Verify migration status and validate the migration chain on an isolated copy with a recoverable backup before deployment.

Scheduled digital reward offers are separate from physical gift inventory. `PurchaseRewardCampaign` supports an order-value, product-purchase, or loyalty-tier trigger; spend and loyalty rewards are guaranteed, while product-purchase rewards may be guaranteed or chance-based; editable terms; start/end dates; and an optional award cap. Offer start is inclusive and end is exclusive, based on the accepted order timestamp. Spend uses accepted merchandise line totals after discounts and excludes delivery. Product chance draws use cryptographic server-side randomness and are performed once per checkout group; an outcome row prevents repeat draws on retries. Storefront and Admin-created linked-customer orders prepare outcomes. Winning codes are reserved at purchase time, but the customer-facing reward is revealed only after every non-cancelled checkout order is delivered and paid. Cancelled/returned orders are excluded when a pending checkout is re-evaluated; already-issued outcomes are locally revoked if the remaining checkout no longer qualifies. Revoked codes are not recycled. Manufacturer-direct orders are excluded because their current payment settlement is not verifiable per order.

`PurchaseRewardVoucher.encryptedCode` uses AES-256-GCM, with a separate HMAC-SHA-256 fingerprint for duplicate detection. Set `PURCHASE_REWARD_VOUCHER_SECRET` to a stable backend-only secret of at least 32 characters before importing codes or revealing rewards. Store it in the deployment secret manager, never in a portal build or `.env.example`; losing or rotating it without re-encrypting stored codes makes those codes unrecoverable. Apply migration `20261223130000_purchase_reward_promotions` and regenerate Prisma Client before deploying the feature. Third-party voucher redemption/revocation remains with the voucher provider; a later order refund revokes the local entitlement but cannot reverse an externally redeemed code without provider support.

Distributor direct hub orders use `Order.orderType = DIRECT_DISTRIBUTOR` and `Order.distributorId`. Their product quantities are deducted transactionally from unreserved distributor stock, with FIFO production cost-layer allocations snapshotted on each order item for COGS, inventory, and VAT accounting. Legacy stock without cost-layer provenance uses the admin-controlled product cost as a COGS fallback against inventory; confirmed returns reverse the same inventory cost and payment account. Legacy version-1 per-unit delivery/other cost is recognized separately as delivery expense and manufacturer payable; version-2 batch other cost is already included in unit COGS. A walk-in `HUB_VISIT` requires full cash, QR, or card tender; QR/card require a reference. Its linked `DistributorCashEvent` records shop-held tender separately from the distributor's still-open company receivable/remittance. The daily tender summary is a shop report, not a company cash receipt. Phone orders retain their existing payment and receivable flow. These orders do not use `ManufacturerInventory` or manufacturer assignment records. Product prices come from the admin-controlled catalog, and manual distributor discounts are rejected; only eligible customer loyalty rewards may apply automatically.

When a scanned direct-sale code identifies an `InventoryUnit`, the exact unit ID is
included in the order line and fulfillment ledger entry. Repeated scans of the
same unit are rejected; decrementing a cart line removes its last scanned unit
ID. SKU-only scans and existing stock retain their prior quantity behavior.

## 4. Data Dictionary: Key Enumerations and Status Values

### Auth / user states

- `AuthAccount.role`: `CUSTOMER`, `ADMIN`, `MANUFACTURER`, `MARKETING_PARTNER`
- `AuthAccount.status`: `ACTIVE`, `PENDING_APPROVAL`, `SUSPENDED`, `REJECTED`, `INACTIVE`
- `AuthSession.tokenType`: `ACCESS`, `REFRESH`

### Product / order fields

- `Product.categoryImages` stores optional Men/Women-specific `cover` and `hover` gallery URLs. Both selections must reference photos in `Product.image`; products without overrides continue using the shared gallery. The storefront uses these overrides on the matching gender-category collection page.
- `Order.status`: order state from the app, e.g. `Order Placed`, with fulfillment tracking in `fulfillmentStatus`
- `Order.fulfillmentStatus`: `PENDING_ASSIGNMENT`, `ASSIGNED`, `ACCEPTED`, `MANUFACTURING`, `QUALITY_CHECK`, `PACKED`, `READY_FOR_PICKUP`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED`
- `Order.orderType`: `ONLINE_STORE`, legacy `DIRECT_MANUFACTURER`, `DIRECT_DISTRIBUTOR`

### Manufacturer / delivery state

- `ManufacturerInventory.priceStatus`: `PENDING`, `APPROVED`, `REJECTED`
- `OrderAssignment.status`: `PENDING_ACCEPTANCE`, `ACCEPTED`, `MANUFACTURING`, `QUALITY_CHECK`, `PACKED`, `READY_FOR_PICKUP`, `PICKED_UP`, `REJECTED`
- `DeliveryOrder.state`: `READY_TO_DELIVER` and related lifecycle states

### Returns / exchange state

- `CustomerReturn.lifecycleStatus`: starts at `PENDING_ADMIN_REVIEW`; refund payer is selected per return. For an NCM route, the pickup and drop-off waybill IDs and COD amounts are recorded separately. Admin-funded refunds create a customer payable; NCM-funded refunds require successful pickup status and create an NCM receivable credit note (`NCM_RETURN_REFUND`) that can be offset against a later COD remittance. The batch stores the offset separately from gross COD and carrier fees and allocates both sides of the credit once. Exact NCM carrier fees are payable only when verified from NCM order details; unavailable fees remain unresolved and no rate estimate is accrued. The original delivery COD/remittance remains on the original sale.
- Distributor self-delivery return inspection posts a one-time inventory/cost adjustment: restockable cost debits 1140 and credits 5100; damaged cost debits 5500 and credits 5100. Missing or invalid original item cost blocks inspection rather than silently accepting uncosted returned inventory. Admin locks `CustomerReturn.refundPayer` (`ADMIN` or `DISTRIBUTOR`) at approval, with Hub Visit returns forced to `DISTRIBUTOR`; inspection does not accept payer overrides. The return's `inventoryAccountingJournalEntryId` records this cost journal independently of `accountingJournalEntryId`, which records the selected refund/sales/VAT accounting.
- Distributor self-delivery COD is a distributor receivable (GL control 1190) until an evidenced remittance is Admin-verified, journaled to company treasury, and allocated to open distributor receivable documents. For a self-delivery return, Admin-funded refunds create a `CUSTOMER_REFUND` payable to the customer and the matching sales/VAT journal; only that payable can be settled to the customer. Distributor-funded refunds create no customer payable. The distributor sees the current approved amount; an amount change must be requested and Admin-approved before the distributor pays. After Admin verifies exact-amount payment evidence, the system posts the sales/VAT reversal against distributor payable control 2190 and creates a distributor-side payable document for later settlement. The two lanes are exclusive and never post both obligations. Gross distributor balances remain intact until an Admin explicitly approves a netting transaction; the balanced journal debits 2190 and credits 1190, with allocations against both open subledgers in one serializable transaction. Pending remittances reserve COD receivables and are excluded from the available offset.
- New manufacturer production payable documents are created at accepted production receipt and payout allocations track production and legacy delivery-recognized bill balances. Legacy delivery-recognized costs continue to create payable documents on delivery. For those legacy paths, a customer-return supplier credit is created only when the corresponding delivery bill exists. Accepted-production payable is not reversed by a customer return; a supplier return/credit is a separate evidence-backed workflow. Historical manufacturer payable journals remain a legacy reconciliation balance. Distributor settlement requests without matched earning documents do not create an AP from the request amount and are marked reconciliation-required. Payout eligibility requires an active NPR Treasury account mapped to the type-specific GL cash/bank/wallet account.
- Admin approval snapshots the configured return charge percentage against returned product value; the original delivery fee is excluded from the refund. Admin chooses and locks the payer for distributor-routed returns at approval; Hub Visit returns are distributor-funded. Admin-funded approval creates the customer refund payable, while distributor-funded approval creates none and cancels only an unpaid legacy Admin payable. Any already-paid/applied legacy payable blocks the transition for reconciliation. Any distributor-requested adjustment is held from payment until Admin review; approval updates the payable refund amount and VAT snapshot, while rejection retains the original approved amount. Distributor payment evidence must match the final approved amount exactly. Verified distributor-funded refunds create a distributor payable and are reimbursed through the distributor settlement/accounting flow.
- Admin's `POST /api/returns/customer/admin/:id/refund-amount` adjustment is limited to the approved gross product value and is available only before inspection accounting or payment. It recalculates `vatRefunded` and the refund-policy snapshot and writes both a `CustomerReturnEvent` and system audit. It does not update NCM waybill COD, alter exchange-converted returns, or modify an already-created payable/journal.
- Accounting Health source-matches the original AP amount for platform-funded customer returns (`AccountPayable.referenceType = CUSTOMER_REFUND`) to the 2110 credit on the matching `SALES_RETURN` journal. Platform-funded exchange downgrade refunds (`CUSTOMER_EXCHANGE_REFUND`) match to the 2110 credit on the `ORDER_EXCHANGE` journal keyed by `EXCHANGE-<requestId>`. Paid/outstanding AP amounts are displayed, but payment clearing, distributor-funded refund payables, and legacy AP remain outside this source-scoped check.
- Collaboration fee invoices are source-checked across `CollaborationFeeInvoice.totalAmount`, the `COLLABORATION_FEE` receivable document, posted 1130 `COLLABORATION_FEE_INVOICE` debits, recorded `AccountingAllocation` rows, and linked posted 1130 journal entries. Verified credit notes can be offset against later same-partner invoices through paired allocations; this does not cover cash refunds, unlinked or legacy collections, historical credit reconciliation, or the full 1130 control.
- Return journals use the current period at inspection or refund completion rather than backdating to the original sale; return cases retain their journal and any applicable credit-note reference. Exchange journals use the current period at replacement completion; tax-document history records the original-invoice reversal and replacement invoice/issue operation. Replacement cost and original return cost are separately snapshotted.
- `OrderExchangeRequest.customerExchangeCharge` stores an Admin-approved, VAT-inclusive customer fee per exchange (default `0.00`, including when the Admin explicitly sets zero). The signed settlement is `priceDifference + customerExchangeCharge`: positive values are collected, negative values refunded, and zero requires no customer settlement. Accounting posts the charge to delivery revenue and output VAT and posts the signed net amount to the applicable collection/refund control account. Self-delivery upgrades use distributor receivables; NCM positive settlements use replacement COD and an NCM receivable. For NCM, only the Admin-entered COD (capped at the approved net amount) is recognized as collected revenue/VAT; any remainder is waived. Net downgrades, including NCM-delivered exchanges, require exact refund evidence from the original distributor and create a distributor-funded payable for later reimbursement. For NCM exchanges, `settlementDistributorId` points to the original assigned distributor. `DistributorCashEvent` records exact-amount evidence for distributor-funded collections/refunds and Admin review status; verification does not itself settle the receivable/payable. Tax-document history links a reversal of the original invoice to a replacement invoice and future issue operation.
- Admin's `POST /api/returns/exchange/admin/:id/settlement-amount` adjusts a distributor self-delivery's signed settlement only within its original approved range and before delivery, payment evidence, or accounting; the override updates settlement classification and accounting allocation. For a booked NCM exchange, the same endpoint adjusts only replacement COD, up to the approved positive settlement. It checks NCM delivery status, redirects and verifies the replacement label, and records the operation in `ReturnExchangeNcmAttempt`; an ambiguous update leaves replacement verification pending and holds delivery until retry/reconciliation.
- `OrderExchangeRequest.status`: begins at `REQUESTED`; NCM attempts and outcomes are separately audited. New NCM and self-delivery exchange replacement stock is reserved from the original distributor ledger at approval and consumed when handed to the carrier/distributor. Self-delivery completion requires a customer OTP bound to the exchange request/order/distributor; `DeliveryOtpChallenge.exchangeRequestId` and `activeExchangeKey` scope that one-time challenge, which is consumed in the same transaction as completion. Inspected old items and physically recovered replacements enter non-sellable `RETURN_HOLD`; good units are moved to distributor stock only after the exchange completes, converts to a return, or Admin inspects a recovered replacement. Damaged units move to the damaged location and open a discrepancy. Legacy NCM rows with no `replacementInventorySource` are not silently reinterpreted.
- Admin can dispatch a held original item back to the customer using a linked `StockTransfer`/shipment, then confirm receipt with evidence. If an exchange cash event was verified but not posted, cancellation reverses it in a balanced journal and creates the corresponding customer/distributor subledger documents in the same transaction. Posted or conflicting cash events require Finance reconciliation.
- NCM HTTP 4xx response bodies are retained in the attempt record; an attempted request must not be treated as a successful booking.
- NCM customer returns keep the original delivery order ID in `CustomerReturn.originalNcmOrderId` and the original delivery distributor ID in `CustomerReturn.distributorId`. Admin selects `refundPayer` as `ADMIN` or `NCM`. Admin-funded returns require zero COD on both manually created waybills and settle through the customer refund payable. NCM-funded returns store `ncmReturnPickupCodCharge` and `ncmReturnDropoffCodCharge` separately from the actual `approvedRefundAmount`; amount adjustments remain available before inspection accounting. At posting, the absolute pickup COD is the expected amount: a shortfall remains against NCM COD Receivable (1170), while an overpayment is credited to NCM Remittance Variance Suspense (2185), with both lines tagged to the NCM accounting party. Drop-off COD does not drive the variance, and no Admin customer payable is created for NCM-funded refunds. Refund completion requires a successful status on the pickup leg. The pickup/drop-off IDs are stored in `ncmReturnPickupOrderId` and `ncmReturnDropoffOrderId`; the drop-off ID is also retained in `ncmReturnOrderId` and on the linked `StockTransferShipment` for compatibility. Webhook/status reconciliation tracks both legs and uses the drop-off leg for distributor receipt. The transfer/receipt records return transit, receipt, and inventory-ledger movements. NCM exchange requests likewise retain the original delivery distributor in `OrderExchangeRequest.distributorId`. Unchanged full-order exchanges use the carrier's `ven_order`/`cust_order` exchange endpoint; partial or changed-item exchanges create separate standard return and replacement orders, saving the return ID before creating the replacement. Both legs are label-verified before status reconciliation, and partial IDs are retained for safe retry. Exchange COD/accounting rules remain distinct from customer returns.
- `MarketingCard.physicalStatus`: `GENERATED`, `ASSIGNED`, `RECEIVED`, `AVAILABLE`, `RESERVED`, `ATTACHED`, `CANCELLED`
- `MarketingCardCustomer.status`: `LINKED`, `ACTIVE`, `CANCELLED`

## 5. Relationship Notes

- `AuthAccount` sits at the top of both access control and portal identity.
- `User` is the customer profile record; `Manufacturer` and `MarketingPartner` are separate business profiles linked to the same auth system.
- An `Order` can be associated with `DeliveryOrder`, `LetterDelivery`, and `MarketingCardOrder` records.
- `ManufacturerInventory` is keyed by `(manufacturerId, productId)` and tracks both physical stock and reserved stock.
- Manufacturer portal stock adjustments write one `ManufacturerInventoryMovement` per changed variant in the same transaction as the inventory update. The movement captures prior/current quantities, signed delta, stock-in/out direction, reason, optional note, and actor; the manufacturer history endpoint is scoped to the authenticated manufacturer.
- `LocationMapping` supplies canonical Nepal geography; `LocationProductDiscount` is scoped to the customer district and expected fulfilling distributor. `ManufacturerLocation` is managed independently and does not determine customer pricing. `DistributorLocation` stores service districts used by prioritized customer-order allocation. `DistributorReview` is linked to one delivered `Order` and contributes to its distributor's `qualityRating` and `ratingCount`.
- `MarketingCampaign` → `MarketingCardBatch` → `MarketingCard` forms the card issuance chain.
- `OrderExchangeRequest` is the main exchange transaction record and is accompanied by an audit event log (`OrderExchangeEvent`).
- System-level audit events complement existing domain ledgers and access-management logs; do not replace those records or write directly to the audit log from business request paths. Use the shared audit service so event enqueueing participates in the business transaction.

## 6. Operational Database Guidance

- The schema is the canonical business model; future AI work should treat it as the source of truth before writing new endpoints or UI logic.
- New features should preserve existing relationships and status semantics rather than inventing alternate tables for domain concepts already covered here.
- Location-aware pricing and assignment rules are enforced server-side using the geography map, covered districts, and per-product discounts; they should not be reimplemented in the frontend as a trust boundary.
- The repo uses a `db push` / `prisma db seed` workflow in local development, but production deployment guidance in the notifications docs warns against using `db push` in production and prefers staged migration review.
Older rollout checklists in this document cited migration IDs that are absent
from the current repository, including IDs for return/exchange, audit outbox,
delivered-sale accounting, evidence images, settlement offsets, and delivery
monitoring indexes. Do not run or mark those historical IDs as applied. The
checked-in `0_init` baseline contains the audit and accounting outbox tables;
other target structures must be verified against the current schema and
available migration directories. Confirm the target database history and schema
on an isolated copy, use only reviewed checked-in migrations or a reviewed
forward correction migration, regenerate Prisma Client, and retain backup and
recovery steps. Independently preserve audit retention, verify permissions,
Cloudinary evidence storage, idempotency, and query-index coverage before
enabling affected workflows.
