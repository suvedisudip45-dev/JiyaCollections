# Security, Data Flow, and UI Audit

**Review basis:** static repository review updated on 2026-12-09. No production deployment, live database, payment-provider account, messaging provider, or customer records were accessed. This is an engineering review, not a forensic conclusion that a security breach has or has not occurred.

## 1. High-level data flows

### PII encryption rollout status

Implementation status updated on 2026-12-30.

The backend now has an AES-256-GCM Prisma path for mapped identity/contact
fields, customer and portal profiles, OTP and notification destinations,
authentication identifiers, return/exchange/accounting snapshots, delivery
recipients, portal pickup/address instructions, distributor street/landmark
details, driver license/vehicle identifiers, and selected PII-bearing JSON
snapshots. Exact matching uses separate keyed HMAC blind indexes. Prisma
results are decrypted before business logic uses them; raw SQL bypasses this
middleware and needs explicit handling. The SMS/email provider receives the
decrypted destination to perform delivery.

Production startup now fails closed unless encryption is enabled and all keys
are valid. This code change is not proof of a completed deployment: apply the
identity-field migration first, run and verify the guarded backfill on an
isolated staging database if it contains data, and exercise login, messaging,
search, and recovery flows before production rollout. No database migration or
backfill was run for this change. Application encryption does not replace
database, storage, or backup encryption.

### Portal API configuration and authentication

Portals use the public build-time `VITE_BACKEND_URL`; backend CORS permits only exact origins configured through `CORS_ALLOWED_ORIGINS` or configured portal URL fallbacks. No browser-shared request-signing secret is used. Protected APIs rely on session-aware JWT authentication, authenticated workspace context, and backend RBAC; CORS is not an authorization control. Vite variables are public and must never contain credentials or private keys. Portal login passwords use a purpose-bound envelope encrypted to the backend's public RSA key; the corresponding private key is backend-only. HTTPS remains mandatory outside local development.

### Admin and privileged-portal sign-in

1. Admin, manufacturer, distributor, and marketing-partner portals fetch the backend's public RSA key over HTTPS, then submit the identifier and a purpose-bound envelope. A fresh AES-256 key encrypts each password with AES-GCM; RSA-OAEP-256 wraps that AES key. The backend keeps the corresponding RSA private key in `PASSWORD_ENCRYPTION_PRIVATE_KEY`, never in the browser bundle. The same envelope is used for portal password changes and the supported password setup/reset submissions.
2. The backend resolves the credential, finds the account in MySQL through Prisma, and checks the stored password hash, portal role, and account status. Privileged roles require a bounded MFA challenge when backend `MFA_ENABLED=true` (the default). If MFA is enabled but `NOTIFICATIONS_ENABLED` or every eligible delivery method is disabled, privileged login cannot complete; production must configure and verify the notification worker and a delivery channel.
3. The user selects an email or SMS delivery method. The code is queued through the notification subsystem; the challenge stores a keyed hash, expiry, attempt count, and delivery metadata rather than the plaintext code.
4. Successful verification consumes the challenge once and creates access/refresh sessions. The refresh token is issued as an HttpOnly cookie; portal code stores the access token in browser local storage.
5. Authentication history is written to `AuthAuditLog`. Privileged authentication and unsuccessful authentication events are also enqueued for `SystemAuditLog`, with request correlation IDs when available.

### SMS password recovery

1. Customer, manufacturer, distributor, and driver portals submit the login email, phone number, and portal to the public recovery endpoint. `PASSWORD_RESET_ENABLED` defaults to `true`; when set to `false`, the backend rejects requests, resends, OTP verification, and password completion, including already-issued challenges. Both identifiers must match the same active account, and its primary role and active profile must match the selected portal; driver recovery additionally requires an active linked driver and active distributor. Alternate workspace roles cannot be used for cross-portal recovery. Eligible and ineligible requests return the same generic response shape and message; no account-eligibility details are returned.
2. Allowed requests create a bounded `PASSWORD_RESET` challenge and queue an encrypted SMS payload. OTPs are eight digits generated with `crypto.randomInt`; only an HMAC-SHA256 hash bound to the challenge ID and password-reset purpose is persisted. Account quotas (one request per rolling seven days and three per UTC month) suppress challenge creation while retaining the generic response. IP limits return HTTP 429. No email recovery is provided.
3. OTP challenges expire and allow a configured number of attempts (`PASSWORD_RESET_MAX_ATTEMPTS`, default 5). Resends use the same challenge, invalidate the prior code, and are limited by a cooldown and bounded resend count (`PASSWORD_RESET_RESEND_COOLDOWN_SECONDS`, default 60; `PASSWORD_RESET_MAX_RESENDS`, default 3). Conditional transactional updates enforce single-use verification and attempt limits. Successful verification returns a random 32-byte TFA token whose lifetime is controlled by `PASSWORD_RESET_TFA_TOKEN_LIFETIME_MINUTES` (default 5); the backend persists only its keyed hash.
4. Password completion requires the TFA token, matching confirmation, and a single-use conditional state transition. It updates the bcrypt password hash and revokes all current sessions atomically, then the user returns to ordinary login.
5. OTP verification, TFA token, and password values are not written to audit metadata. Password-reset challenges use a distinct purpose and HMAC domain from portal MFA; neither flow accepts the other flow's code. Recovery is available in development/test for supported portals. Driver production recovery remains off by default and requires an explicit feature flag plus complete configuration; admin driver provisioning remains blocked pending verified production SMS delivery, shared rate limiting, and an operational recovery procedure.

### Privileged-portal password changes

The Admin, Manufacturer/Distributor, and Marketing Partner password-change forms encrypt the current and new password in separate, purpose-bound AES-GCM envelopes. The backend decrypts only matching envelope purposes, verifies the current bcrypt hash, rejects reusing the current password, enforces at least eight characters with uppercase, lowercase, a number, and a special character, and updates the authoritative `AuthAccount` hash and any corresponding legacy profile hash in one transaction. Password changes require the backend RSA private key and HTTPS outside local development. Payload encryption does not replace TLS or protect a compromised browser/runtime; do not treat the public HMAC compatibility signature as a secret.

### Customer checkout and fulfillment

1. The storefront requests product, cart, and quote data from the API.
2. Backend services validate current products, prices, location pricing, discounts, card/loyalty eligibility, and inventory; the client is not authoritative for final price or eligibility. Own Store cards require an explicit public, partner, or organization assignment, or the existing delivered-order distributor assignment, before customer verification, scanning, reveal, activation, or claiming. Unassigned generated cards cannot create customer links or reward claims, and card assignment is revalidated when a claimed reward is listed, applied at checkout, reserved for gift fulfillment, or handed to a customer. Scanned and claimed Own Store percentage discounts and fixed-value vouchers are revalidated at checkout; vouchers reduce product subtotal only and are capped at that subtotal.
3. Order placement writes the order and applicable reservations/financial state through backend services and Prisma transactions.
4. Online customer fulfillment is assigned to an active, area-matched distributor and updates distributor-ledger inventory. Manufacturer production and replenishment remain separate workflows. Distributor hub actions (direct orders, hub inventory, gift stock, and physical marketing-card stock) require distributor permissions and authenticated distributor context; direct-order stock deductions and gift/card ownership checks are backend-enforced. Gift assignment is limited to accepted, acknowledged stock belonging to distributors already assigned to the checkout; one gift can be attached per checkout group.
5. Delivery booking and state reconciliation flow through the delivery service and NCM integration/webhooks. Returns and exchanges use approval, inspection, refund/replacement, and carrier workflows; relevant decisions and state changes are audited.
6. Admin NCM tools call the server-side client only after delivery permissions are checked. Mutating operations enqueue redacted audit metadata; customer/contact and bank payloads are not logged. The client retries read-only GET requests on bounded 5xx responses, but does not automatically retry POST operations because their carrier outcome can be ambiguous. Ticket summaries and latest activity are persisted in `NcmSupportTicket` after successful create/detail/reply/close operations; the permission-protected active/closed list reads only this table and does not call NCM.

When `SELF_DELIVERY_OTP_ENABLED` (default `true`), notifications, and SMS are enabled, distributor self-delivery COD is gated by a hashed, expiring, order/distributor/amount-bound OTP before delivery and sale-accounting enqueue. If the feature flag or either notification setting is disabled, COD delivery requires explicit distributor confirmation of collection and records the collection event as pending verification, not OTP-verified. Self-delivery exchange completion is stricter: the distributor must request a short-lived OTP sent to the customer's phone and submit it with delivery confirmation; the exchange/order/distributor-bound challenge is consumed atomically with completion, and unavailable secure SMS or `OTP_SERVER_SECRET` fails closed. The sale posts to distributor receivable (1190), not company cash. A distributor remittance remains pending until Admin review; verification atomically rechecks available receivable, records treasury inflow, creates the journal/cash transaction, and allocates the subledger document. Admin locks the refund payer at self-delivery return approval (Hub Visit returns are distributor-funded); distributors cannot switch payer during inspection. Distributor-paid refunds use the inverse control: exact Admin-approved amount, distributor evidence submission, explicit Admin verification, and a distinct distributor payable (2190). Rejected evidence cannot post accounting; Admin payout is separately authorized, idempotent, balance-checked, and allocated to that payable. Gross AR/AP are only offset after explicit Admin approval; the amount is capped by open verified balances less pending remittance reservations and posts a balanced journal with allocations to both subledgers and a transactional audit record. The distributor profile is taken from authenticated workspace context for distributor actions.

Driver access uses an isolated `DRIVER` portal scope with only
`driver:delivery_read` and `driver:delivery_complete`. An active linked driver
cannot switch into manufacturer or distributor workspaces. `/api/driver`
manifest reads filter by the authenticated driver and distributor; stop actions
also verify the manifest assignment and self-delivery assignment server-side.
The driver OTP endpoint is stop-scoped, and private evidence is retrieved only
through the authenticated evidence route. COD, inventory, and accounting remain
inside their existing canonical backend workflows. Admin account provisioning
requires `access:driver_users_manage`, links only an existing active unlinked
driver, creates no reusable/shared password, and is audited without logging
credentials. Driver accounts require MFA like other privileged workspaces.

### Driver offline delivery data

The driver portal keeps a minimal assigned-manifest snapshot and unsent POD
drafts in browser IndexedDB, partitioned by account, driver, and distributor.
Address/contact fields needed for delivery and photo/signature evidence are
stored locally; the browser database is not application-encrypted, so device
access controls remain part of the privacy boundary. Access tokens, OTP values,
COD amounts, and private evidence URLs are not stored there. The offline cache
is presentation/draft data only: it never authorizes an API request, confirms a
payment, or changes server state. On reconnect, the dedicated driver endpoint
revalidates current assignment and reuses the canonical completion service.
COD delivery completion stays online-only. The service worker caches the
application shell/static assets and excludes API responses. Confirmed local
copies expire after 30 days; queued/conflicted drafts remain until explicitly
cleared. Drivers on shared devices should clear local data after reconciliation.

### Marketing partner reporting

Partner analytics use a dedicated admin permission and partner-scoped parameterized aggregate queries. Customer scan geography is copied at scan time as province and district from the first saved address; street-level address values and customer identity are excluded from analytics responses. Existing scans without a location snapshot are grouped as unknown rather than backfilled from a later, mutable customer address.

### Product sales analytics

Admin product reports require the ADMIN role and `product:sales_analytics_read`. Admin-only comparison charts return bounded product, location, and distributor aggregates, including item revenue and estimated gross product profit. Profit is item revenue minus recorded item COGS and completed refunds; it excludes delivery and general operating expenses. Historical production allocations and accepted item COGS snapshots are preferred, with existing item/product cost fallbacks; the API reports uncosted quantities so estimates with incomplete cost coverage are not presented as fully costed. Distributor reports require `distributor:product_sales_read`; the server derives the distributor ID from authenticated workspace context and the shared aggregate service omits revenue fields (including rejecting revenue sorting). Date ranges, product IDs, sort keys, and pagination are validated on the server. The API returns bounded aggregates only, not raw orders or customer identities; location grouping exposes only province and district. Sales use order-item price/quantity snapshots and order date, while return activity uses completed refund item snapshots and refund completion date.

### Admin changes and audit review

1. The admin UI calls protected `/api/admin/...` routes with the access token.
2. `authenticate` validates the session and portal identity; `authorize` resolves the required server-side permission before the controller/service performs the operation.
3. Business mutations that support transactional auditing enqueue `SystemAuditOutbox` rows with the business write. The background worker persists them idempotently in `SystemAuditLog`.
4. Authorized administrators use `/api/admin/access/audit-logs` and its export endpoint. The UI supports pagination, filters, event details, and CSV export.
5. RBAC seeding requires `ADMIN_EMAIL` to identify the designated owner account: only that active Admin receives the built-in broad `ADMIN` role. Other Admin accounts retain custom Admin role mappings, while any mapping to the built-in full role is deactivated and audited. Review role assignments and back up existing data before running the updated seed in a deployed environment.
6. Admin account creation, profile updates, role assignment, and activation/deactivation are restricted by the access-management service to the account matching `ADMIN_EMAIL`. The Admin UI hides these controls for other Admins; server-side checks remain authoritative.

Distributor replenishment source access is an explicit allowlist. Admin changes
through `/api/admin/distributors/:id/stock-source-access` require the Admin role
and `transfer:admin_review`, and are written with a `SystemAuditOutbox` event.
Manufacturer grants are stored per distributor; Admin Hub access defaults to
false. The distributor catalog filters unauthorized sources, while request
creation and editing independently recheck the grant on the server. Hiding a
source in the portal is not the security boundary.

### Portal notification inbox

The separate `/api/portal-notifications` API authenticates every request and
requires an active `ADMIN`, `CUSTOMER`, `MANUFACTURER`, `DISTRIBUTOR`, `DRIVER`,
or `MARKETING_PARTNER` workspace role plus its seeded notification permission.
List, unread-count, and mark-read queries bind both recipient account ID and
active role from `req.auth`; a notification cannot be read or changed by another
account or by switching to another workspace on a dual-role account. Admin
fan-out resolves active Admin role mappings server-side. Order notifications
are routed to relevant customer and fulfillment participants. Product
announcements are stored once and exposed in the customer workspace; read
receipts are scoped to the authenticated customer account. This in-app inbox is
separate from outbound SMS/email payloads and worker delivery.

Multipart uploads are restricted by endpoint: product, profile, storefront,
category, bundle, customer-letter, and delivery/payment-evidence fields accept
JPEG, PNG, or WebP images; manufacturer contract fields accept PDF only; and
campaign media accepts those images plus MP4/WebM. The backend requires a
single matching filename extension and MIME type, rejects double extensions,
then decodes images with `sharp`, parses PDFs with `pdf-lib`, and checks video
container structure before passing files to controllers or Cloudinary. Image
and PDF uploads are capped at 10 MB, delivery/payment evidence at 8 MB, and
campaign media at 50 MB. The profile-image endpoint still authenticates first,
allows only active Admin, Manufacturer, or Distributor workspaces, and always
updates the account in `req.auth`; clients cannot select another account.
Customer return/exchange product evidence is stricter: only JPG/JPEG/PNG
extensions with matching MIME types and decoded image content are accepted,
up to five files at 8 MB each. Assets use authenticated Cloudinary storage;
only owner-scoped customer reads and permission-protected Admin reads receive
five-minute signed image URLs. Evidence is append-only in request events, and
the API never accepts a client-provided evidence URL. Text reasons/notes are
length-bounded and reject control characters; Prisma parameterizes database
values and React renders them as text rather than HTML.

The `all:function` permission is a server-side authorization bypass and must remain excluded from ordinary Admin roles. Generic journal reversal is limited to reasoned, authenticated reversals of `MANUAL_JOURNAL` entries, with the reversal posting, original status update, and audit-outbox event in one transaction. Source-backed payment/accounting journals must be corrected by their originating business workflow so operational cash, Treasury, settlement, and subledger records are not left out of sync.

Payable/receivable corrections and NCM remittance-batch corrections are source-aware workflows, not generic journal edits. They require an authenticated Admin, a correction mode, a reason, and an external evidence reference; their source balances, treasury movements, journals, linked accounting-document allocations, and audit records are updated atomically. Marketing CPA payout correction is restricted to the selected settled payout with verified returned-funds evidence; it restores the bill and Treasury, records a reversal allocation, reverses the payout journal, and marks the payout reversed. It cannot void a confirmed transfer or proceed while another CPA payout is initiated. NCM corrections also restore captured delivery settlement states, cancel the batch-only fee/suspense documents, retain reversed resolution history, and allow a corrected delivery to be settled again. Historical NCM batches without a captured prior delivery state fail closed for manual reconciliation.

Open manufacturer/distributor document amount changes are Admin-only and
maker-checker protected. The request records a signed delta, expected balance
values, reason/evidence, and offset-account split; the split must equal the
absolute delta. Approval revalidates the open document, preserves its
allocations, posts the corresponding mapped control-account journal and
line-level offsets, and stores the before/after adjustment record atomically.
It does not move cash or directly alter settled/legacy obligations.

Collaboration-fee credit application is a finance-permission-protected receivable offset, guarded by `finance:receivable_collect`. The backend verifies the credit note and target invoice against the same marketing-partner identity, currency, dates, source invoice records, and posted 1130 journals. It atomically updates both open document balances, records paired allocations against the existing credit journal, and writes a system-audit record; it does not issue a cash refund or a second journal. A separate mapped-Treasury payout workflow is required before any partner credit can be refunded.

Monthly period close uses distinct `accounting:period_close_submit` and
`accounting:period_close_review` permissions; reopen request and review also
have separate permissions. The backend rejects self-review, requires a reason
for rejected/reopen actions, and commits the period status change, sequenced
close-event snapshot, and system-audit outbox row atomically. Direct legacy
period toggles are rejected, and fiscal-year close/reopen require the monthly
approval trail. Checklist evidence references are user-entered identifiers,
not independently validated source documents.

The separate accounting action queue records normalized payloads/hashes,
maker/checker identities, sequenced decisions, and transactional audit-outbox
events. Current code gates manual journals, opening balances, reversals, COA
and Treasury setup, VAT actions, fixed-asset write-offs, distributor refund
payouts/netting, settlement corrections, NCM remittance/variance actions,
supplier-return postings, manufacturer and collaboration credit applications,
loan repayments, and share buybacks. Rejected or pending requests do not execute
the underlying mutation; supplier-return inventory and accounting effects are
also deferred until independent approval. This is an internal control only; it
is not statutory or CA approval. The user reports migrations through Phase 6
applied to a local/shared development database; this has not been independently
verified and does not establish isolated-database UAT/recovery evidence.
Route-by-route bypass verification, a reproducible signed close pack, and
Finance/management review remain outstanding. Review the actual deployed role
mappings, MFA/admin access, export restrictions, and audit retention before
relying on the controls.

## 2. Event records and interpretation

The audit history now includes:

- Business changes already covered by the system audit outbox: access/role management, product and inventory changes, order assignment/fulfillment, and return/refund decisions.
- Admin-selected distributor assignment for failed online orders is permission-protected (`order:control`), reason-required, and audited transactionally with the stock reservation. The endpoint rejects already assigned or advanced orders and never uses an unverified delivery-state override.
- The `order:control` detail endpoint exposes only bounded operational histories: up to 30 delivery events, 10 carrier attempt summaries (excluding request/response payloads), 20 cash-event summaries, and 50 order audit entries. It does not cache mutable order or carrier state.
- Admin cancellation requires an audit reason and reuses the established cancellation transaction to release stock, gifts, card reservations, assignment state, and product availability. It is pre-carrier-handoff only; ambiguous NCM submissions block it, and paid orders are redirected to the refund workflow instead of being marked cancelled without accounting.
- Authentication failures, account lock/block events, privileged-portal sign-in/MFA milestones, and refresh-token reuse detections.
- Admin password-change success and incorrect-current-password events, without storing password values or hashes.
- Authentication rate-limit denials, deduplicated per identifier/IP/portal/code during the limiter window.
- Authenticated RBAC permission denials, including the requested permission codes, method, path without query parameters, actor, and correlation ID.

Events with entity type `SecurityEvent` are **signals for review**, not proof of account compromise or a confirmed breach. A failed login or denied permission can be legitimate user error. The current system does not provide automated incident classification, alert delivery, or forensic attribution.

Hub inventory and promotions are distributor-owned. Distributor routes must derive the acting profile from authenticated workspace context rather than accepting a client-supplied distributor ID. Direct hub-order deductions must remain within the distributor's ledger-backed stock; gift receipt counts and order reservation are scoped to that distributor; marketing-card assignment, receipt, and attachment are distributor-scoped. Admin gift replacement must maintain exact reward value and same-distributor ownership and is blocked once packing starts. Legacy manufacturer-owned stock records are historical and are not valid fallbacks for distributor inventory.

Admin gift purchase, VAT review, Treasury payment, and inventory write-off routes require the Admin role plus their respective Finance permissions. Supplier invoice evidence and identity are validated server-side; pending VAT lots cannot be transferred. Distributor receipt counts are scoped to the authenticated distributor profile, while transfer source quantities and cost lots are owned by Admin. Customer handoff and returns are processed through the delivery/return transaction, with idempotent COGS journals; damage, missing, expiry, and loss adjustments require evidence and an audit record. Never accept a client-supplied unit cost, accounting account, or distributor identity for these operations.

Payment evidence URLs are HTTPS-only and are displayed to Admin reviewers, but the platform has no direct bank/wallet reconciliation integration for these transfers. An uploaded receipt or distributor-entered cash-refund record is not independent proof of settlement. For physical cash refunds and bank remittances, production operations must reconcile the submitted proof against bank/cash records and, when needed, independently confirm the customer received the refund before Admin verification. This human verification remains a residual fraud control, not an automated guarantee.

The Admin Audit History screen supports filtering by result (`SUCCESS`, `FAILED`, `BLOCKED`), actor, entity, action, date, and text search. Red/amber/green result styling distinguishes blocked/failed/success events. The UI explicitly warns that failed or blocked events alone do not establish a breach.

### Deliberate limits

- Routine read-only page views and every API request are not copied into the audit log. Capturing all reads would create high volume and could expose sensitive usage patterns; use structured request logs and targeted access telemetry for that purpose.
- JSON request bodies are capped at 1 MiB without retaining a duplicate raw-body buffer; multipart uploads use separate endpoint-specific limits.
- Credentials, OTP values, tokens, and full request bodies are not audit event fields. Existing authentication storage may retain an identifier in its separate `AuthAuditLog`; avoid exporting that table broadly.
- Privileged-portal MFA uses the fixed code `111111` in development, including Marketing Partner. `ADMIN_2FA_DEVELOPMENT_OTP` optionally overrides that development code and is rejected unless `NODE_ENV=development`; all privileged portals use random codes outside development.
- Driver production recovery is default-off. Even with the opt-in flag and required environment settings, production readiness is not established: provider delivery has not been verified and no complete recovery operations procedure has been exercised. Keep driver provisioning blocked until these prerequisites are closed.
- IP and user-agent context can be personal data. Define access controls and a retention schedule before enabling production collection at scale.
- Audit rows are append-only by application convention, not cryptographically immutable against a database administrator. Production-grade tamper evidence requires separate restricted storage or an independently controlled archive.
- Production authentication and marketing-card link/scan/redeem rate limits use Redis shared counters and fail closed if Redis becomes unavailable. Development may use process-local counters; durable denial events improve observability but are not a substitute for shared production enforcement.

## 3. Security findings and recommended work

| Priority | Finding | Recommendation |
| --- | --- | --- |
| High | Driver recovery has a random, challenge-bound OTP implementation, but production delivery and distributed abuse controls are not verified; driver recovery is default-off and admin provisioning remains blocked. | Keep the opt-in disabled until HTTPS SMS delivery, shared/gateway rate limiting, staging end-to-end checks, and an operational recovery procedure are verified. |
| High | Privileged MFA enforcement is controlled by backend `MFA_ENABLED` and defaults to enabled. Setting it to `false` intentionally permits password-only sign-in for privileged portals; notification settings do not implicitly bypass MFA. | Keep MFA enabled in production unless password-only privileged access is an explicitly accepted policy; configure and verify the notification worker and delivery channels. |
| Addressed | The former browser-shared HMAC signing secret and storefront `VITE_AES_KEY`/`VITE_AES_IV` settings have been removed. All `VITE_` variables remain public build-time configuration; the backend URL is not a credential. | Keep credentials and private keys in backend-only secret storage, enforce HTTPS, and continue CSP/XSS hardening. Password envelopes do not protect against compromised portal JavaScript or replace TLS. |
| Addressed | Access JWTs were persisted in portal local storage, exposing them to persistent browser-script theft after XSS. | Access JWTs are now held in page memory and restored only via the HttpOnly refresh cookie. Continue restrictive CSP and dependency hardening because same-origin XSS can still act as the current user while the page is open. |
| Addressed | The cookie-backed refresh endpoint did not independently require an approved browser origin. | Refresh now requires a non-empty Origin from the exact configured CORS allowlist; verify deployed portal origins are configured exactly. |
| High if misconfigured | A fixed OTP for privileged-portal MFA is available only in development; `ADMIN_2FA_DEVELOPMENT_OTP` overrides `111111` and is rejected outside `NODE_ENV=development`. | Use random codes outside development. Keep any override only in an untracked local development environment and verify the variable is absent from staging/production secrets. |
| Addressed in production | Authentication and marketing-card operation rate limits previously used per-process maps, so replicas did not share counters. | Production startup now requires `REDIS_URL`; login, registration, password-reset, and marketing-card link/scan/redeem limits use shared atomic Redis counters and return 503 rather than silently falling back if Redis fails. Development retains process-local limits. |
| Medium | Driver offline snapshots include delivery contact/address details and POD evidence in browser IndexedDB, which is not encrypted by the application and may remain on a shared device until cleared. | Use protected device/browser profiles, clear local driver data after reconciliation, and avoid using shared or unmanaged devices for offline delivery work. |
| Medium | Authentication, RBAC-denial, and rate-limit events that occur outside a business transaction are queued asynchronously to preserve response latency. A process failure before the enqueue completes can lose an event. | Monitor queue/worker health, retain host logs, and decide whether high-severity events need a durable synchronous path or external security event sink. |
| Medium | The audit outbox retries failures, but production alerting, retention, and archival are not configured by this code change. | Alert on sustained `PENDING`/`FAILED` rows and worker inactivity; define retention, archival, and restricted audit-reader roles. |
| Follow-up | UI filters expose technical entity/action values and do not yet provide a dedicated incident queue or aggregate trends. | Add an incident-focused view only after event taxonomy, triage ownership, thresholds, and alert expectations are agreed. Keep the existing audit table as the source of individual event detail. |

These observations are based on source code, not a penetration test or production configuration review. In particular, this review does not establish whether any real account, payment, or customer data was accessed improperly.

## 4. Deployment and operational checklist

- Customer disable is enforced through the retained `User.isDisabled` flag, CUSTOMER workspace validation on login/access/refresh, revoked sessions, and registration/profile-activation checks. The action is gated by `customer:account_manage` and recorded through the system-audit outbox.
- The admin customer search requires an explicit query; customer records are not loaded into the page before search. Customer notification history is matched to stored contact addresses, excludes authentication/verification messages, and returns only selected message text rather than raw payloads.
- Apply the audit/outbox Prisma migration and regenerate Prisma Client.
- Run the RBAC seed so `access:audit_read` and `access:audit_export` are assigned as intended; verify the actual production role mappings rather than assuming seed state.
- Apply the product sales analytics migration before deployment and run the RBAC seed to grant `product:sales_analytics_read` to Admins and `distributor:product_sales_read` to distributors; verify no distributor permission grants revenue access.
- Configure and test `OTP_SERVER_SECRET`, outbound notification credentials, HTTPS, trusted proxy behavior, and allowed frontend origins outside source control.
- Generate a 3072-bit-or-stronger RSA private key for `PASSWORD_ENCRYPTION_PRIVATE_KEY` (for example, `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out password-encryption-private.pem`); store it only in the backend secret manager or in a protected file outside the public web root configured through `PASSWORD_ENCRYPTION_PRIVATE_KEY_FILE`. Verify the public-key endpoint returns a no-store response, and confirm the key is absent from every portal build. Do not copy private key material into `.env.example`.
- The Netlify and Vercel portal configurations set HSTS, `nosniff`, frame denial, and a strict referrer policy. Verify these headers on the deployed host; CSP remains a separate report-only-first follow-up because portal integrations and asset origins must be inventoried before enforcement.
- Verify the outbox worker starts, completes a test event, retries a forced transient error, and exposes pending/failed counts to monitoring.
- Check production schema compatibility and take a backup before migration. Use an isolated staging database first.
- Run a controlled MFA, rate-limit, RBAC-denial, admin-change, and export test in staging. Confirm no OTP, password, token, or full payload appears in logs or exports.
- Agree on who reviews security signals, escalation thresholds, audit data retention, and incident-response steps. Do not label a signal a breach without investigation.

## 5. User-interface update requirements

### Delivered

- Audit History includes result filtering, outcome styling, security-signal context, and an explicit non-breach disclaimer.
- Individual records expose actor/system identity, portal source, IP/user-agent, correlation ID, failure reason, and before/after state, subject to audit permissions.

### Recommended next

1. Make event names and entity types human-readable while retaining the raw action for support/export.
2. Add preset filters for security signals, privileged sign-ins, and business changes.
3. Add an incident-review workflow (owner, disposition, notes, resolution timestamp) only with a defined permission and retention model.
4. Provide a clear empty/error state and operational link for audit worker health; do not imply that an empty list proves there were no security incidents.
5. Validate responsive/table accessibility, date/time-zone display, and export safeguards in each supported admin browser.
