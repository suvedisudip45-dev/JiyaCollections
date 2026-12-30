# AI Coding Rules and Project Guardrails

This document captures the constraints that future AI agents must follow when working in this repository. These rules are derived from the actual code and infrastructure currently in the project.

## 1. Documentation Synchronization Rule

All future project changes must be reflected in the documentation set in this repository. The files below are treated as the live project knowledge base and must be kept aligned with code changes as they happen:

- [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md)
- [ARCHITECTURE_AND_BACKEND.md](ARCHITECTURE_AND_BACKEND.md)
- [DATABASE_AND_SCHEMAS.md](DATABASE_AND_SCHEMAS.md)
- [FRONTEND_AND_UI.md](FRONTEND_AND_UI.md)
- [SECURITY_DATA_FLOW_AND_UI_AUDIT.md](SECURITY_DATA_FLOW_AND_UI_AUDIT.md)
- [AI_CODING_RULES.md](AI_CODING_RULES.md)

This is a hard operating rule. Do not merge or continue feature work without updating the relevant documentation sections for any route, model, permission, flow, environment variable, deployment detail, or UI change.

Request-signing compatibility is verified by backend middleware for portal `/api` requests, including authentication routes, and is deliberately excluded from NCM webhook receiver endpoints. `VITE_` variables are public browser configuration, not confidential secrets; never rely on client-side HMAC signing in place of backend authentication or authorization.

### 1.1 Keep backend logic authoritative

The backend is the real source of truth for:

- RBAC and route permission checks
- token validation and auth state
- stock availability and reservation logic
- order assignment, shipping, and handoff logic
- NCM reconciliation and exchange review logic
- accounting postings and ledger integrity
- distributor earning snapshots and party-level AR/AP documents/allocations, including NCM COD and carrier-fee netting
- effective-dated VAT configuration and approved return tax snapshots
- effective-dated corporate income tax policies and their shared estimate calculation service
- location-based discount resolution and distributor hub assignment for checkout
- distributor registration profile data and service-district coverage, including the distinction between hub address and fulfillment coverage
- distributor dead-stock return authorization, custody movements, receipt discrepancies, append-only investigation notes/evidence, condition assessments, and the prohibition on assigning responsibility, resolving discrepancies, releasing stock, or posting impairment/disposal journals before approved policy
- new NCM and self-delivery exchange stock custody must use distributor-ledger reservations and movements; receive originals/recovered replacements into non-sellable `RETURN_HOLD`, preserve legacy NCM rows without a source marker, and reverse verified exchange cash through balanced GL/subledger posting when Admin confirms a cancelled exchange's original item was returned
- distributor allocation requires active distributors with enough distributor-ledger stock and ranks candidates by configured (or default registered) service area, same district, NCM branch, same province, then nationwide; quality rating resolves ties within each tier
- marketing card ownership, Own Store scan quotas, reward claims, and exclusive reward application at checkout; Admin product campaign preferences, random campaign choice among matching in-stock preferences, serial card selection, and pre-handoff refresh history are enforced by the backend
- marketing partner analytics are protected by `marketing_card:analytics_read`; partner IDs and report scope are validated server-side, and customer scan reports use province/district snapshots only (never street-level addresses)
- product sales analytics must use separate bounded aggregate endpoints, derive distributor ownership from authenticated workspace context, and omit revenue fields entirely from distributor responses; validate date ranges, product IDs, pagination, and sort fields in the backend
- delivery drivers use a separate DRIVER workspace; derive driver and distributor scope from the linked active `DeliveryDriver` profile, enforce assigned-manifest/stop ownership on every API action, and preserve the canonical POD/COD service. Never grant drivers distributor administration permissions or expose private evidence URLs.

Do not assume the frontend is trusted to enforce business rules. The code explicitly validates permissions and ownership server-side.

Financial source records and posted journals are append-only evidence. Correct them through audited reversals or adjustments, not edit/delete operations. Allocate receipts and payouts to the source-party documents they settle, and do not claim a party balance is reconciled when only a legacy table or a subset of source types was checked. VAT changes must be future effective-dated versions; a later rate must never rewrite a posted transaction or approved refund snapshot.

Admin amount changes to manufacturer/distributor obligations are limited to
supported open NPR manufacturer/distributor `AccountingDocument` rows. Require
a distinct maker-checker approval, a signed delta, reason/evidence reference,
expected current/allocated/remaining amounts, and one or more source-compatible
offset allocations whose sum equals the absolute delta. Update the subledger,
post a balanced journal to the mapped control account and each offset account,
and persist before/after and line-level history atomically. This is non-cash;
never edit paid allocations or settled cash. Reject stale, inconsistent,
closed-period, unsupported-source, invalid-account, and below-allocated
adjustments. A zeroed unallocated document is `CANCELLED`, not `PAID`. Do not treat legacy
`AccountPayable` balances as reconciled by this workflow.

Manufacturer settlement-request money and eligibility use the shared Decimal helpers. Keep request amounts as decimal strings through validation and serialization, and require a stable client idempotency key for `POST /api/manufacturer/finance/settlement-request`; never generate a fresh server key that makes transport retries create distinct requests. A passing mock test does not establish persisted concurrency or payable-to-journal reconciliation.

Generic payable-payout initiation and receivable collection also require stable caller idempotency keys. Do not silently mint a fresh key for a financial retry. Collection request amounts must remain decimal strings through the Admin caller, validation, calculation, and API serialization; use the shared Decimal helper and preserve HALF_EVEN only at approved posting boundaries. The key must be validated before database reads or side effects; changed-payload reuse must conflict, and confirmation/failure of an existing payout retains its existing payout-ID contract.

Corporate income tax estimates must use the shared effective-dated policy service, not a hard-coded rate. Keep rate brackets, context selectors, discounts, and penalties in validated policy data; do not describe estimates as statutory assessments or silently assume a default when no effective policy exists.

### 1.2 Never infer successful courier creation from optimistic UI state

A backend NCM booking attempt is only successful when the delivery state is explicitly transitioned to a successful carrier-created state. Failed attempts such as `submission_failed`, `failed_to_book_courier`, or `ncm_submission_failed` must remain failed and should never be displayed as "Courier Booked" in any portal. The UI is allowed to reflect the authoritative backend result, not guess it.

### 1.3 Preserve the platform split

This repo is intentionally split into multiple apps:

- `frontend/` for customer storefront
- `admin/` for operations
- `manufacturer/` for factory production and the distributor workspace
- `marketing/` for partner flows
- `backend/` for business logic and data access

Changes should be implemented in the correct runtime boundary. Do not create cross-app logic that bypasses the backend API contract.

### 1.4 Follow the existing route and permission conventions

The codebase consistently uses:

- `authenticate`
- `authorize("permission:code")`
- `setManufacturerContext` or `setMarketingPartnerContext` when necessary
- route-level permission maps in `admin/src/auth/adminRoutePermissions.js`

When adding a protected feature, add the route permission and ensure the backend permission exists before assuming the UI can access it.

Distributor reconciliation must remain read-only against source records. Reuse
the owning domain's authoritative loader/analyzer, scope every query from
authenticated distributor context, cap every collection, and label incomplete
or unavailable sources. Do not infer COD, wholesale, financial, or
inventory-wide reconciliation from UI snapshots or unrelated aggregates.
Acknowledgements may create an idempotent audit event only; they must not
repair or mark source records resolved.

### 1.5 Respect existing domain boundaries

Examples:

- product catalog logic belongs in the product routes/services, not ad hoc frontend logic
- shipping logic belongs in backend shipping config and delivery integration
- card assignment and redemption logic belongs in the marketing-card routes and service layer
- return/exchange reconciliation belongs in the order exchange and delivery domain, not as isolated UI-only logic
- Distributor-collected COD is a distributor receivable until an evidenced remittance is Admin-verified and posted to company treasury. Require the customer OTP before unpaid COD delivery; do not treat distributor cash collection as company cash.
- First-release customer orders use COD only. Do not add bank/debit/credit-card gateways, payment processors, payment tokens, PCI payment processing, or payment-provider webhooks. Marketing cards are promotional instruments, not payment cards. Never infer payment from delivery status or POD; use the canonical COD collection evidence and accounting paths.
- Use a valid order pricing snapshot's `finalPayableTotal` as the COD amount; that total includes delivery fees. Only legacy orders without a valid snapshot use the legacy `amount + deliveryFee` calculation.
- Distributor-paid customer refunds require Admin-approved refund policy, return receipt/inspection, exact approved amount, distributor payment evidence, and Admin verification. Keep the resulting distributor payable separate from COD receivable; never mark receipt/inspection alone as a completed refund or automatically net balances. Only an explicit Admin-approved offset may clear both subledgers, capped by verified refund payable and open COD receivable less pending remittances, in one serializable balanced journal/allocation/audit transaction.
- Dead-stock collection is not a write-off: move only quantities physically handed over into transit, receipt quantities into quarantine, and record damaged/missing quantities as open discrepancies. Investigation notes/evidence are append-only and do not resolve a discrepancy, determine financial responsibility, adjust stock, or post a journal. Keep missing units in transit until an authorized resolution; do not post inventory loss, impairment, donation, or sale accounting without accountant/auditor-approved ownership, valuation, and tax policy.
- Snapshot return charges at Admin approval against returned product value; the original delivery fee is not refundable. Do not cache financial balances or use client-supplied amounts as accounting authority.

### 1.6 Match the repo’s naming and state conventions

Use status strings and IDs consistent with Prisma and the current service layer. For example:

- roles are stored as uppercase codes (`ADMIN`, `CUSTOMER`, `MANUFACTURER`, `MARKETING_PARTNER`)
- many domain models use `status` and `state` strings rather than booleans for workflow progression
- route and permission handling is exact; avoid introducing new permission names without updating both backend and admin permission maps

### 1.7 Gift promotion and inventory rules

- Gifts are reusable retention/promotion inventory, not a loyalty-only feature. Loyalty eligibility comes from the backend's active reward snapshot; order-value promotions remain separately configurable. Card gift claims create pending customer entitlements for the next checkout. Keep trigger evaluation and exact-to-the-cent value matching in backend services; the UI is not authoritative.
- Product-tier reward eligibility accepts only `ALL`, `S`, `A`, or `B`. Enforce it using product tiers loaded by the backend, calculate discounts from only matching-tier line subtotals, and leave tier-specific card gifts pending until a matching product is ordered. Do not trust client-supplied tiers. Own Store campaign rewards must remain immutable after card or batch generation.
- Each checkout group may receive at most one physical gift, even when fulfilled by multiple distributors. At distributor `letter_ready`, select randomly among equivalent gifts from accepted stock at distributors already assigned to that checkout, preferring customer district, then province, then other eligible assigned distributors. Do not create a gift-only shipment or allow a distributor to select arbitrary stock.
- Distributor gift distributions record units sent separately from units acknowledged by the distributor. Only the acknowledged quantity is available. Claim stock atomically, link the exact inventory batch to the order, and record each movement; release reserved inventory on cancellation, deduct only on delivery, and handle returns/loss through the explicit lifecycle.
- Admin gift stock must originate from a recorded, costed supplier purchase lot. Keep acquisition cost separate from `GiftCatalog.priceValue`; allocate eligible inbound freight/customs to lot cost, hold VAT-bill lots from transfer pending review, and settle any payable against its source bill. Admin-to-distributor gift dispatch is custody only and must decrement Admin lot stock atomically with creation of the pending distributor lot.
- Gift expiry is optional per lot. Exclude expired and VAT-pending lots from transfer/reward allocation; choose FEFO among eligible lots. On confirmed handoff post acquired gift COGS to 5100 against 1140, reverse it only for an intact, non-expired returned gift, and do not post COGS when a reserved gift expires before handoff. Evidence-backed costed-stock write-offs debit 5500 and credit 1140; do not directly adjust costed gift stock.
- Admin gift replacement must use accepted stock at the same assigned distributor, match the entitlement value exactly, and atomically reject changes once packing has started. Do not allow catalog value edits to silently invalidate an active unfulfilled gift assignment.
- Distributor actions that change a hub order gift must verify authenticated distributor ownership. Legacy manufacturer gift rows remain historical and must not be treated as distributor inventory.
- Direct hub orders, hub inventory, physical marketing-card stock, and gift stock are distributor features. Direct hub stock reads and deductions must use the distributor inventory ledger; never use `ManufacturerInventory` as a distributor fallback. Keep their routes, permissions, UI access, and admin allocations distributor-scoped.
- NCM delivery status is authoritative for delivered-gift deduction. Do not mark a gift delivered from optimistic frontend state.
- Update this guide and the project overview, architecture, schema, UI, and security-flow docs when gift routes, permissions, states, or lifecycle rules change.

## 2. Do’s and Don’ts

### Do

- Use Prisma schema and backend service logic as the canonical model for data behavior.
- Validate user input against the existing backend validation and sanitization patterns.
- Preserve the support for both `Authorization: Bearer ...` and legacy token-header patterns where the code explicitly supports them.
- Keep RBAC and audit logging in place when changing auth-sensitive endpoints.
- Write new tests around real behavior, not mock-only assertions.
- Keep access tokens in page memory, refresh tokens in HttpOnly cookies, and non-secret refresh expiry metadata in localStorage through the existing auth interceptors.

### Don’t

- Do not bypass the API with client-only stock checks that overwrite official backend rules.
- Do not add unscoped routes or partner/admin endpoints without proper RBAC.
- Do not invent new marketing or payment flows without verifying backend support.
- Do not assume secrets belong in `.env.example`, frontend files, or source-controlled config.
- Do not treat notifications as production-ready without validating the worker, credentials, and staging environment.
- Do not make one-off changes to schema fields without checking cross-portal impacts.

## 3. Critical Project Constraints

### 3.1 Security constraints

- JWT secrets must be distinct between access and refresh tokens.
- CORS settings are explicitly layered and environment-driven.
- MFA requirements are enforced in the auth middleware, not only in the UI.
- Password-change enforcement is part of the current auth flow for certain accounts.

### 3.2 Data integrity constraints

- Orders, delivery jobs, marketing cards, and exchange requests require explicit status tracking.
- Inventory and stock movement should not be treated as simple frontend counters.
- NCM and delivery jobs must preserve idempotency and reconcile unknown outcomes rather than assuming success.
- Accounts and sessions must not be treated as stateless objects in a way that bypasses the `AuthSession` logic.

### 3.3 Frontend constraints

- The frontends are UI layers and should remain thin compared to the backend business logic.
- Use existing `react-toastify`, in-memory access-token helpers, HttpOnly refresh-cookie flow, and router patterns instead of introducing new auth patterns.
- Keep route/portal logic aligned with the backend permission names and the admin permission map.

## 4. Error-Free Development Guidelines

### API responses

Follow the repo’s current response style:

- `success: true|false`
- `message` for user-facing text
- optional `code` for security and API-specific errors
- avoid leaking raw backend stack traces to end users

### Edge cases to keep explicit

- out-of-stock product or size-color combination
- invalid or expired JWTs
- repeated card scans, duplicate redemption attempts, and manual exchange locking
- Own Store campaign limits are five scans per customer/campaign/calendar week and two per customer/campaign/assigned organization; count and insert must remain server-side and transactional
- card-reward and loyalty-reward application are mutually exclusive; checkout must validate and consume a card claim atomically with order creation
- NCM ambiguity where the platform cannot determine whether a create request succeeded
- supplier and customer return outcomes that influence inventory and reconciliation
- permission-denied or password-change-required states

### Future feature work

New features should be implemented in a way that preserves existing flows:

- maintain route-level permission checks
- maintain separation between customer/admin/manufacturer/marketing contexts
- keep data models aligned with `schema.prisma`
- prefer one backend service and one route contract over isolated UI-only logic

## 5. Repository-Specific Reminder

This codebase has documented gaps and intentionally gated features. Future agents should treat the repo as a real production architecture with active business logic, not as a demo scaffold. The safest workflow is:

1. inspect the backend route and service contract,
2. check the Prisma schema and permissions,
3. patch the right layer,
4. validate with the project’s targeted tests and builds.

When in doubt, default to the current code pattern already checked into the repository rather than inventing a new convention.
