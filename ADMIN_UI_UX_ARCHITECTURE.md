# Admin Portal — UI/UX Architecture

## Purpose and scope

This document is a design handoff for improving the **existing admin portal UI**. It describes the current screens and workflows, then recommends a more systematic navigation and screen layout for Stitch to visualize.

**Design constraint:** this is a frontend-only redesign. Preserve every current route, feature, field, action, permission check, status, confirmation, and workflow. Do not change backend APIs, business rules, database behavior, authentication, or authorization. A visual regrouping of links is acceptable only if it preserves each route and its existing permission visibility.

The inventory is based on the current admin routes and sidebar. Pages that exist in the source but are not routed are called out separately; do not make them appear as new features.

## 1. Product and users

The portal is a dense back-office for staff handling:

- Product catalog and merchandising
- Customer orders, direct orders, returns, and exchanges
- Delivery routing, carrier records, self-delivery, and COD reconciliation
- Manufacturers, distributors, production, inventory, and stock transfers
- Marketing cards, customer retention, and CRM
- Cash, finance, accounting, and audit controls
- Platform configuration and account access

Optimize for quick scanning, safe consequential actions, traceable status, and efficient repeated work. This is an operational console, not a storefront or a marketing dashboard.

### Operating principles

1. Keep related tasks together in navigation and on each screen.
2. Make record identity, current status, and available next action easy to see.
3. Keep read-only reports, editable settings, and actions that change a record visually distinct.
4. Preserve data density and useful context; do not replace operational tables with decorative cards.
5. Do not invent actions, statuses, metrics, defaults, or automated workflows.
6. Preserve Nepal-specific context: `Rs` amounts, Nepal provinces/districts, and NPT dates. Keep Nepali text and bilingual product fields as data.

## 2. Current application shell

### Header

- Sticky top bar, approximately 65px high.
- Left: mobile navigation toggle, backend-configured company logo/name, and “Admin Management Console” label.
- Right: “Jump to a page” control, date in Nepal time on larger screens, notification bell, and account avatar menu.
- The notification bell shows an unread count and a paginated dropdown; selecting an item marks it read and navigates to its in-app destination when one is provided.
- The account menu shows administrator identity, profile image upload, and Log out. Logout revokes the session and clears local authentication.
- Quick navigation is a **page navigator**, not a record search. It currently offers six permission-filtered destinations, opens from Ctrl/Cmd+K, searches destination names/descriptions, closes with Escape, and opens the first result with Enter.

### Sidebar

- Permission-aware collapsible groups and links; inaccessible routes are hidden.
- Desktop: independently scrollable fixed-width left rail with a footer.
- Small screens: dismissible drawer with backdrop; selecting a route closes it.
- Footer: Change Password and workspace identity.
- Root `/` currently redirects to `/orders`; there is no separate home/dashboard screen.

### Page container

- Breadcrumbs sit above routed content.
- Main content uses responsive padding and a capped content width.
- Toasts are available globally. Individual pages also show inline loading, empty, and error states.
- Detail routes generally reuse the list/page component rather than opening a separate application shell.

### Authentication and permissions — preserve as-is

- The sign-in flow includes email/password; it can then offer delivery-method selection and a one-time verification code with an expiry countdown, resend cooldown, and back/restart actions.
- The app validates the session and Admin role before showing the portal.
- A required password change blocks normal content until completed.
- Route access and sidebar visibility use the current permission system. Some screens also hide individual actions according to action-level permissions.
- Keep all current visibility and permission rules. A new visual grouping must not expose a link or action to a role that cannot currently use it.

## 3. Recommended navigation architecture

The current sidebar has many sections with overlapping operational concepts. Use the following proposed grouping to reduce context switching. This is a **navigation-only proposal**: retain the same routes, page components, and permission gates. A route may appear in one primary section only; cross-links between related screens are fine if they already navigate to existing routes.

| Proposed sidebar group | Links and routes | Why grouped |
|---|---|---|
| **Orders & Returns** | Customer Orders `/orders`; Create Direct Order `/create-order`; Returns & Exchanges `/returns` | Customer order lifecycle, staff-created orders, and post-order service. `/add-order` remains an alias, not a separate menu item. |
| **Catalog & Merchandising** | Product Catalog `/list`; Add Product `/add`; Categories & Types `/categories`; Combo Bundles `/combo-bundles`; Offers `/special-offers`; Product Performance `/product-analytics`; Discount Analytics `/discount-analytics` | Product setup, storefront merchandising, and related sales analysis. |
| **Delivery & Fulfillment** | Order Routing `/order-assignments`; Delivery & COD Monitor `/delivery-monitor`; NCM Deliveries `/ncm-deliveries`; Distributor Self-Delivery `/self-deliveries`; NCM Tools `/ncm-tools` | Work performed after an order is assigned. Keep NCM and distributor self-delivery clearly separate within the group. |
| **Supply Partners & Production** | Manufacturers `/manufacturers`; Production Requests `/manufacturer-production`; Distributor Applications `/distributor-applications`; Distributor Directory `/distributors`; Bulk Stock Transfers `/stock-transfers`; District Rules `/location-pricing` | Partner onboarding, production planning, coverage, and replenishment. Manufacturer and distributor details remain nested from their respective directories. |
| **Inventory & Costing** | Inventory & Stock `/inventory`; Multi-Hub Stock `/manufacturer-inventory`; Inventory Ledger Audit `/inventory-ledger`; COGS & Margins `/cogs`; Shipping Rates `/shipping` | Inventory visibility, stock movement audit, product cost, and shipping configuration. |
| **Customers & Engagement** | Customer Profiles `/customers`; VIP Loyalty Tiers `/loyalty-levels`; Gift Promotions `/gift-promotions`; Product Reviews `/reviews`; Story Letter Library `/story-letter-library`; Marketing Card Engine `/marketing-cards` | Customer support, rewards, content, and engagement. Marketing partner details remain accessible from card/partner records at `/marketing-partners/:partnerId`. |
| **Finance** | Financial Dashboard `/finance`; Cash & Banks `/treasury`; Assets & Depreciation `/assets`; Partners & Investors `/partners`; Expenses & Overhead `/expenses`; Tax Compliance `/tax`; Payables & Receivables `/payables`; Financial Statements `/statements` | Operational financial views and cash/payable workflows. |
| **Accounting & Period Control** | Chart of Accounts `/chart-of-accounts`; Journal Entries `/journal-entries`; Accounting Approvals `/accounting-approvals`; General Ledger `/general-ledger`; Trial Balance `/trial-balance`; Fiscal Periods `/fiscal-periods`; Accounting Health `/accounting-health` | Accounting setup, posting review, reports, and close controls. Keep approvals and period close easy to find. |
| **Platform Settings** | Feature Settings `/platform-features`; Storefront Content `/storefront-content`; Nepali Calendar `/nepali-calendar` | Storefront and platform behavior configuration. |
| **Access & Audit** | Portal Users `/access-control/users`; Driver Access `/access-control/drivers`; Admin Roles `/access-control/roles`; Permissions `/access-control/permissions`; Audit History `/audit-history` | Identity, role administration, restricted driver access, and traceability. |

### Navigation behavior to retain

- A section appears only when the current user has at least one of its existing permissions.
- A route link appears only when the user has permission to access that route.
- Open the section containing the active route; use a clear active state and preserve keyboard focus indication.
- Keep Change Password and workspace identity in the sidebar footer.
- Make the current location legible on deep routes, including customer, manufacturer, distributor, order, and transfer details.
- Do not add a new “Overview” page or change the current default route as part of this visual handoff.

## 4. Standard page layout

Use the same page anatomy across modules while allowing the relevant form and table fields to remain domain-specific.

1. **Breadcrumb** — above the page title; current page is not a link.
2. **Page heading** — concise title and one-line explanation. Put the main task action at the right on desktop; stack it beneath the title on mobile.
3. **Context/summary** — only the metrics or warnings that help the task. Avoid repeating totals already clear from the table.
4. **Filter/search bar** — directly above the result set; label filters; include clear/reset only when there are active filters. Show active filter count if advanced filters collapse on mobile.
5. **Main workspace** — table, cards, report, settings form, or review queue. Keep columns and actions aligned consistently.
6. **Pagination** — immediately below the list; preserve current range, total, page, and loading/disabled states where the current screen supports pagination.
7. **Feedback** — preserve inline errors and loading states; toasts supplement rather than replace important error context.

### Common control placement

- **Primary action:** top-right of the page heading (e.g. Add Product, Create Direct Order, Add Admin) where the existing page has one.
- **Refresh/export/print:** secondary actions beside the heading or above the affected table. Keep print actions close to the selected records and show the selected count.
- **Search and filters:** one compact toolbar immediately above the list; keep record search local to its page.
- **Row actions:** rightmost column, compact but labeled/accessible. Put routine actions first; destructive actions last or inside a row menu.
- **Long forms:** group fields into titled sections. Use two columns on wide screens and a single column on mobile. Keep Save and Cancel together at the end; show saving state and prevent duplicate submission.
- **High-impact actions:** confirm with the record name/ID and action summary; do not rely on color alone.
- **Long details:** use a drawer or tabbed detail page when it helps retain list context; on mobile, use a near-full-screen sheet with a sticky title/action area.

## 5. Screen inventory and UI behavior

The route list below is the coverage checklist. The route and data behavior is current; the suggested placement and visual treatment are design guidance only.

### A. Orders & Returns

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/orders` | Website and admin-created order lists; source/status filters; order summaries; selection, courier slip printing, details, and applicable status/update actions. | One order workspace with clearly visible source tabs/filters, status chips, compact totals, searchable/filterable table, selected-count batch bar, and a distinct action column. |
| `/orders/:orderId` | Order facts and fulfillment context; customer return and exchange panels with review/decision actions. | Order identity/status header; grouped customer/address, items, payment, assignment, delivery timeline, and return/exchange sections. Keep status updates and consequential decisions separate. |
| `/create-order`, `/add-order` | Same direct-order screen: customer lookup/verification; channel and customer details; Nepal delivery location, NCM branch, required street/neighborhood, optional landmark and notes; product/variant/quantity; discount, payment, status and shipping fields; product selector; label printing after success. | Guided form sections in workflow order. Keep address context and required fields visible; show selected products and order totals together. Retain all current fields and existing validation. |
| `/returns` | Customer return requests and supplier debit notes; product/treasury choices; create customer return or supplier note. | Separate customer-return and supplier-note areas/tabs without mixing their records. Keep decision state and record context visible. |

### B. Catalog & Merchandising

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/list` | Product search/list, pagination, category/subcategory and bestseller filters; edit, bestseller/publish toggles, confirmed delete. Edit includes bilingual identity, description, category, price, flags, variants and images. | Table with thumbnail, product identity, category, price, stock/variant summary, publish/bestseller states and row actions. Use a structured edit surface with image area and grouped fields. |
| `/add` | Product image gallery/cover; English/Nepali names and transliteration; structured description tabs; category/subcategory and inline creation; price, discount, low-stock threshold; merchandising/published flags; size/color matrix and color images. | Full-page create form, sections for media, identity, discoverability, commercial details, and variants. Let admins choose sizes and colors, add all combinations or toggle individual cells, and show that inventory starts at zero until received through stock workflows. Keep transliteration and description tabs in their current field groups. |
| `/categories` | Category, subcategory and color management; create/edit/remove; subcategory descriptions and feature imagery; product selection and bestseller controls. | Three clearly labeled management areas with contained forms and searchable product selection. Keep delete separate and confirmed. |
| `/combo-bundles` | Bundle list; create/edit bundle selecting products/category; delete. | Bundle list with included-product summary; create/edit dialog or page with searchable products and a visible selected-products summary. |
| `/special-offers` | Festival/special offer list/cards; create/edit title, subtitle, badge, date range, discount, products, active state; product search/select-all/clear; confirmed delete. | Campaign list with dates/status and product count; form organized into campaign identity, schedule, discount and product scope. |
| `/product-analytics` | Product sales performance, charts, table, location and timeline components. | Report layout with filters first, concise summary, charts, then detail table. Keep currency and units aligned. |
| `/discount-analytics` | Discount/campaign performance analytics. | Same report grammar as product analytics; use consistent date/filter placement and clearly distinguish discount metrics. |

### C. Delivery & Fulfillment

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/order-assignments` | All/unassigned order lists, assignment controls, and NCM delivery request with dispatch packaging/quality details. | Queue with unassigned work easy to identify; show order, location, stock/assignment context and next action. Use a contextual assignment dialog. |
| `/delivery-monitor` | Delivery status and COD settlement monitoring; settlement summary/list; request transfer, confirm remittance, correct batch with external evidence, resolve NCM handoff. | Split into delivery operations and COD settlement areas while retaining the current functions. Put totals above the settlement table; keep evidence and destination-account fields in the relevant action form. |
| `/ncm-deliveries` | NCM-linked delivery records; date range, status, order/delivery search; NCM tools and bulk COD settlement links; row detail drawer. | Distinct carrier view with NCM ID and reconciliation state prominent. Do not imply this is a carrier-wide ledger; preserve the current locally linked record scope. |
| `/self-deliveries` | Distributor self-delivery records; date range, status, distributor and order/delivery search; row detail drawer. | Separate from NCM delivery; show distributor/location and delivery status, with its own detail view. |
| `/ncm-tools` | Tabs for Orders, Branches & customers, Support. Order tools include ID lookup, detail/status/comments/label data, comment submission, bulk status and labels (up to 50 IDs). | Technical tools page with strong tab labels and clearly grouped forms/results. State that actions contact NCM; show returned data and request errors in context. |

### D. Supply Partners & Production

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/manufacturers`, `/manufacturers/:manufacturerId` | Manufacturer list/onboarding and profile; register/edit; contracts, quality, branch sync and ratings; details include finance context. | Directory with profile entry point. Detail organized into profile, contracts, quality, branches and finance information as currently available. |
| `/manufacturer-production` | Create production order with manufacturer, SKU quantities, fabric/GSM, target date and batch plan; review quote and approve/reject terms. | Production request form followed by a distinct quote-review queue. Keep required specs and review decision together; make approval consequences clear. |
| `/distributor-applications` | Application review, profile edit, coverage/location setup, rates/incentives and settlement actions. | Review queue with applicant, location, current status and application context. Put profile, coverage, rates and settlement in separate labeled sections/actions. |
| `/distributors` | Search-first distributor directory; results show identity/contact, location, assignments/latest order, status and profile link. | Keep the search-first empty state, paginated results and “View details” action. |
| `/distributors/:distributorId` | Profile header, contact/status, refresh, permission-filtered tabs for Profile, Finance, Inventory, Stock transfers, Orders & delivery, Returns, Exchanges and Login history. | Profile summary followed by horizontal tabs (scrollable on small screens). Preserve per-tab permission visibility and active tab state. |
| `/stock-transfers`, `/stock-transfers/:transferId` | Distributor demand approvals and transfer details; review controls and shipment/NCM resolution/sync. | Queue and detail state should show transfer identity, origin/destination, status and shipment context. Make review, sync and resolution distinct and confirm consequential decisions. |
| `/location-pricing` | Manufacturer service district assignment and location-based product pricing/discount rules. | Separate coverage rules from pricing rules; show current scope and values before save. |

### E. Inventory & Costing

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/inventory` | Product catalog stock overview. | Searchable inventory table; make product/SKU and quantity easy to scan. Do not imply it replaces ledger or hub-specific inventory views. |
| `/manufacturer-inventory` | Manufacturer/distributor multi-hub inventory monitor. | Show hub/owner/location context with SKU and quantity. Keep distinct from customer-order fulfillment assignment. |
| `/inventory-ledger` | Inventory ledger options and reconciliation results. | Audit/report layout with filters/options, result summary and movement/reconciliation details; distinguish current quantity from movement history. |
| `/cogs` | Manufacturer unit-cost/profit and cross-city cost comparison; accept/reject pending manufacturer price proposals. | Cost comparison table plus a separate pending-proposal review area. Show unit context and explicit proposal decision actions. |
| `/shipping` | Configure within-district, within-province, cross-province, split-shipment and free-delivery rates; corridor exceptions; simulate a shipment. | Rate tiers in a clear configuration form and a separate origin/destination simulation panel with itemized result. Keep rule scope visible. |

### F. Customers & Engagement

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/customers` | Customer analytics; search-first, paginated profiles; filters for status, province/district and account creation period; open details. | Do not load personal customer rows before an explicit search or supported filter. Show high-level analytics separately from search results. |
| `/customers/:customerId` | Customer 360: identity/contact/addresses, status, orders, loyalty/rewards, marketing-card activity, letters, returns/exchanges, reviews, delivery details and notifications; upload/delete letters; permission-gated disable/re-enable. | Profile header and key facts, then grouped tabs/sections for Overview, Orders & Delivery, Loyalty & Cards, Letters, Returns & Exchanges, Reviews and Activity where the existing data supports them. Preserve confirmation and reason prompts. |
| `/loyalty-levels` | Loyalty tier list and add/delete actions. | Tier table with criteria/reward summary and compact create form. |
| `/gift-promotions` | Gift catalog, order-value tiers/triggers, hub stock lifecycle and distributor stock assignment. | Separate gift catalog, eligibility/tier rules and stock assignment; do not conflate rules with stock counts. |
| `/reviews` | Paginated product-review moderation and delete. | Moderation table with product/customer/context and explicit delete confirmation. |
| `/story-letter-library` | Story/template library; create/edit stories, letters and templates; reorder letters within a story. | Library hierarchy with story → letters and templates clearly separated. Provide edit preview and a visible reorder affordance. |
| `/marketing-cards` | Partner/campaign metrics; create partner/campaign; generate/print QR batches; assign cards; approve partners; invalidate cards; campaign-media upload. | Separate partner, campaign, card inventory/assignment and performance sections. Show selected batch count and a print-ready QR preview. |
| `/marketing-partners/:partnerId` | Marketing partner detail and analytics. | Partner header and analytics sections; preserve existing entry links from the marketing card workflow. |

### G. Finance

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/finance` | Finance dashboard, metrics, break-even, asset/net-worth snapshot and analytics; month selector and refresh. | Period selector and refresh beside heading; concise metrics then supporting charts/details. |
| `/treasury` | Treasury accounts and cash transactions; create account, map to ledger account, transfer between accounts, enter inflow/outflow. | Account overview, transaction list and clearly separated account/transfer/transaction forms. |
| `/assets` | Fixed asset register; purchase/create asset, run depreciation, review depreciation history, record damage/disposal. | Asset register first; purchase and damage/disposal actions separated. Depreciation preview/history should identify period and posting context. |
| `/partners` | Cap table, ownership/ledger and valuation; financing/debt, share issue/transfer/sale, profit distribution, loan schedule and repayment. | Ownership/valuation summary with dedicated action forms. Keep share and debt workflows distinct and confirm financial postings. |
| `/expenses` | Expense/income lists and summaries; add direct income, expense category, delete expense. | Separate expense and income views with period summaries; keep destructive delete away from add actions. |
| `/tax` | Monthly VAT reconciliation and corporate income tax projection/advisory content; month selection. | Month selection first; separate VAT reconciliation from projection/advisory explanation. |
| `/payables` | Payables/receivables, manufacturer summary, settlement/cashflow audit; create/pay/settle payable; create/collect receivable; payout status and reversals. | Separate payable, receivable and settlement/reversal panels. Preserve record IDs, amounts, request state and confirmations shown by the current UI. |
| `/statements` | Financial statements including P&L, balance sheet and cash flow with reconciliation status. | Report chooser/period at top; printable report sections with aligned amounts and reconciliation state. |

### H. Accounting & Period Control

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/chart-of-accounts` | Account list and create/update account form. | Searchable account table with account code/type visible; create/edit form in a consistent side panel or dialog. |
| `/journal-entries` | Journal list and manual journal form; reversal only for manual journals and requires a reason. | Journal list with posted/balanced state; manual entry form with aligned debit/credit rows; reasoned reversal confirmation. |
| `/accounting-approvals` | Approval queue with status filter, refresh, selected request review, approve-and-execute or reject-without-execution. | Clear pending/review queue and a contextual review panel showing action type and consequences. |
| `/general-ledger` | Account selector and selected-account transaction ledger. | Account selection and period/filter row above a readable, aligned transaction ledger. |
| `/trial-balance` | Trial balance report. | Period context, debit/credit columns, totals, and balanced/unbalanced state. |
| `/fiscal-periods` | Fiscal years and monthly period close; evidence checklist; submit for independent review; approve/reject; reasoned reopen request/review; approved close-pack export. | Timeline/table by fiscal year and period. Separate prepare, submit, independent review and reopen actions. Do not introduce direct period toggles. |
| `/accounting-health` | Subledger reconciliation and control comparisons, including AR/AP, carrier, partner, returns/exchanges, fixed asset, inventory and balance-sheet/trial-balance checks. | Report index or anchored sections with a consistent severity/coverage summary and drill-down tables. Keep reconciliation exceptions legible and avoid presenting the page as a data-entry form. |

### I. Platform Settings and Access

| Route | Existing purpose and controls to preserve | Recommended presentation |
|---|---|---|
| `/platform-features` | Toggle customer loyalty, marketing cards and customer letters; save feature settings. | One clearly explained setting per row; show enabled/disabled text and a single save action. Preserve explanation of impacts. |
| `/storefront-content` | Storefront logo upload/default; two announcement messages; homepage carousel images/headings/descriptions and optional Explore Shop slides; footer, About page, policy/benefit cards, and sign-up Terms & Conditions. | Long settings form with anchored sections, previews beside uploads, section-level context and a persistent save/cancel area. Preserve every existing field and upload constraint. |
| `/nepali-calendar` | Nepali calendar/tax-period configuration. | Keep calendar context, year/month selectors and current editable controls grouped together. Do not add unsupported calendar actions. |
| `/access-control/users` | Portal user tabs, search, paginated list, add Admin (when permitted), view details/effective permissions, edit, assign roles, activate/deactivate. Primary Admin protections are shown in the UI. | Tabs by portal; search above user table; row actions labeled or explained. Keep Primary Admin warning and protected-account restrictions prominent. |
| `/access-control/drivers` | Select distributor workspace, unlinked active driver and driver email; create restricted driver login; refresh and inline outcome. | Short, sequential form with explicit restriction explanation and disabled/loading states. Do not show credentials or imply wider access. |
| `/access-control/roles` | Search roles; create/edit role; manage role permissions through a searchable permission interface. | Role list then role editor; permission selection grouped/searchable with selected count and clear save/cancel. |
| `/access-control/permissions` | Search permission catalog by code or description; read-only permission reference. | Searchable table/list with permission code and description grouped consistently. |
| `/audit-history` | Search and filter recorded events by action, entity, record/correlation ID; clear filters; inspect before/after state in detail. | Audit table with a filter row and a detail drawer showing actor, action, time and before/after data. Preserve the caution that failed/blocked activity alone does not confirm a breach. |

### Routes with special handling

- `/add-order` renders the same form as `/create-order`.
- `/orders/:orderId`, `/manufacturers/:manufacturerId`, `/distributors/:distributorId`, and `/stock-transfers/:transferId` render details using their associated page components.
- `/change-password` is available from the sidebar footer; forced password change temporarily replaces the normal shell content.
- The wildcard `*` route shows the admin not-found page for unknown routes.
- `DeliveryRecords.jsx` is shared by NCM and self-delivery routes. `ManufacturerPickupProfile.jsx` and `TreasuryReconciliation.jsx` exist as page files but are not direct routes in the current app. Do not present them as standalone destinations without a separate product decision.

## 6. Cross-screen flows that must remain distinct

These are separate functions. The visual redesign must not merge their controls or imply interchangeable records:

- **Customer order fulfillment:** Orders → Order Routing → NCM or distributor self-delivery → delivery details/COD monitoring.
- **Customer return/exchange:** order/customer context → existing return or exchange request review. Keep it separate from supplier returns.
- **Distributor replenishment:** distributor demand/application context → Stock Transfers → shipment/receipt context. Do not present this as customer-order fulfillment.
- **Manufacturer production:** production request → specification/quote review → production and inventory context. Do not present manufacturers as storefront-order fulfillment hubs.
- **Inventory views:** product stock overview, hub stock, and inventory-ledger movements are different perspectives. Do not collapse them into one manually editable quantity.
- **Finance and accounting:** operational cash/payable tasks are not the same as ledger reporting, approvals, or fiscal close. Keep review and report contexts visible.
- **NCM vs self-delivery:** retain separate views, status semantics, record detail, and settlement context.

## 7. Visual system and reusable components

Use the current palette as a baseline and normalize inconsistencies instead of introducing competing styles.

| Token | Current/reference value |
|---|---|
| Canvas | `#f8fafc` |
| Card/dialog surface | `#ffffff` |
| Subtle surface | `#f1f5f9` |
| Brand tint | `#effcf9` |
| Main text | `#0f172a` |
| Secondary text | `#334155` |
| Muted text | `#64748b` |
| Border | `#e2e8f0` |
| Primary action | `#0d7a68` |
| Primary hover | `#0b6657` |
| Success / warning / danger | Green / amber / red with readable text and a label |

- Interface type: Outfit. Use Space Grotesk sparingly for display headings and JetBrains Mono for IDs/codes/aligned numbers.
- Use an 8px spacing rhythm, modest 8px control radius, 12px card radius and 16px dialog radius.
- Keep table rows compact but readable; use tabular numerals for money and quantities.
- Use consistent components for page heading, filter toolbar, table, pagination, status chip, form field, empty/loading/error state, toast, confirmation dialog, detail drawer, upload preview, print preview and quick-jump.
- Normalize legacy indigo/blue/purple accents to the approved semantic palette where they are decorative. Preserve meaning, status text, and contrast.
- No status should be indicated by color alone. Pair color with a text label and, when useful, an icon.

## 8. Responsive, accessibility, and feedback requirements

- Desktop: keep the header sticky, sidebar independently scrollable, and content flexible.
- Tablet/mobile: sidebar becomes a drawer; page heading/actions stack; forms become one column; filters wrap or move to a labeled filter sheet.
- Tables must scroll inside their own container or use a deliberate compact row-card layout; do not cause whole-page horizontal overflow.
- Dialogs become near-full-screen sheets on small screens, with sticky title/actions and a scrollable body.
- Preserve visible keyboard focus, logical tab order, labels for icon-only buttons, dialog close behavior, and reduced-motion support.
- Loading: preserve page context with skeletons/inline loading. Empty state: explain the next valid step. Error: show a clear inline message and retry where supported. Success: show updated state plus toast where already used.
- Uploads: show image preview, selected file/status, supported type/size guidance and failure feedback; do not imply fake progress.
- Printing: provide a print-ready view, current item/count, and keep interactive controls out of the printed result.

## 9. Stitch handoff checklist

Ask Stitch to provide:

1. A desktop admin shell, tablet layout, and mobile drawer layout.
2. A redesigned grouped sidebar with route mapping for every route in Section 5.
3. Reusable page patterns for list/search, detail, settings, review queue, analytics/report, long form, and print workflow.
4. High-fidelity examples for Orders/detail, Create Direct Order, Product List/Edit, Delivery & COD, NCM vs self-delivery, Distributor Detail, Inventory/Ledger, Finance/Accounting approvals, Customer Search/Customer 360, and Access Roles.
5. Component states for loading, empty, error, disabled, saving, selected rows, permission-denied and confirmation.
6. A route-by-route mapping and an explicit statement that all existing fields, buttons, permissions and workflows are retained.
7. Any proposed workflow changes listed separately as optional ideas, not silently included in the visual redesign.

### Copy/paste prompt

> Redesign the Admin Management Console as a clear, calm and highly usable operations workspace. Use `ADMIN_UI_UX_ARCHITECTURE.md` as the source of truth for the current routes, screens, controls and workflow boundaries. This is a UI/UX-only enhancement: do not change backend APIs, business rules, fields, validation, status transitions, role/permission behavior, or remove or invent features. Regroup the existing routes using the proposed sidebar architecture, and provide a route-by-route mapping. Prioritize scannable operational tables, clear page headings and filters, grouped forms, contextual detail panels, safe confirmations, visible loading/empty/error states, readable financial data, and responsive layouts. Preserve the distinction between customer orders, returns, manufacturer production, distributor stock transfers, product stock, hub stock, inventory ledger, NCM delivery, and distributor self-delivery. Keep customer records search-first. Use the current slate/white/teal palette and accessible status labels. Deliver desktop, tablet and mobile variants plus reusable components and representative high-fidelity screens listed in Section 9. Separate any optional workflow suggestions from the requested visual redesign.
