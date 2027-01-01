# Frontend and UI Reference

## Runtime configuration and portal security

Each portal requires `VITE_BACKEND_URL` at Vite startup/build; production builds require HTTPS. This is public client configuration. Backend browser origins are configured as an exact allowlist in `CORS_ALLOWED_ORIGINS`, with configured portal URL variables accepted as fallbacks; origin values are normalized before comparison. CORS is not authorization. Portal APIs rely on session-aware JWTs and backend RBAC, not browser-shipped shared secrets. Passwords use the backend's purpose-bound public-key envelope. Never put credentials or private keys in `VITE_` variables.

Portals keep access JWTs in page memory only and proactively restore/rotate sessions through the HttpOnly refresh cookie. The browser stores only the refresh-session expiry timestamp, not a bearer token. Refresh requests require an explicitly configured portal Origin; configure `VITE_BACKEND_URL` and include each deployed portal origin in the backend's `CORS_ALLOWED_ORIGINS`.

Each portal coalesces concurrent identical JSON GETs and uses a bounded,
two-attempt exponential-backoff-with-jitter retry for network errors, 408, 429,
502, 503, and 504 responses. `Retry-After` is honored up to the configured
client delay cap. Non-GET operations—including financial, order, and inventory
writes—are never automatically retried. Cache/session invalidation prevents a
delayed retry from crossing a mutation or token change. The storefront keeps
backend-Redis-backed catalog responses out of its completed browser cache, but
still coalesces concurrent duplicate catalog GETs. Storefront catalog effects
abort obsolete requests when filters change or components unmount.

The four portals are currently hosted as separate Netlify sites, with Cloudflare
providing authoritative DNS for `https://koyain.com`,
`https://admin.koyain.com`, `https://marketing.koyain.com`, and
`https://manufacturer.koyain.com`. Each site's build needs its public
`VITE_BACKEND_URL`, and the backend must allow all four exact origins in
`CORS_ALLOWED_ORIGINS`. See [the Netlify and Cloudflare DNS deployment guide](./CLOUDFLARE_DEPLOYMENT.md)
for site, environment, domain, and DNS setup. Wrangler configs remain available
but are not part of the current hosting path.

Admins can create multiple festival/special-offer campaigns; every campaign whose schedule is active appears as its own storefront banner with only its selected, published products. Each campaign uses two admin-selected six-digit hex colors with a fade between them and contrasting text for readability. Campaign banners remain visible even if no selected products are currently published. The storefront refreshes active campaigns every 60 seconds and when it regains focus, so campaign edits appear without requiring a full page reload.

## 1. UI Architecture

The project uses a multi-app frontend architecture:

| Portal | Purpose | Router pattern |
| --- | --- | --- |
| `frontend/` | Customer storefront | `react-router-dom` routes, navbar + footer layout |
| `admin/` | Admin dashboard / ops portal | `Routes` with permission gating |
| `manufacturer/` | Manufacturer fulfillment portal | `BrowserRouter` + protected layout |
| `marketing/` | Partner campaign portal | `BrowserRouter` + protected route shell |

### Frameworks and styling

- Vite as the build tool for all portals
- React as the UI layer
- Tailwind CSS for layout and utility styling
- `react-toastify` for in-app notifications
- `lucide-react` for icons
- `axios` for API access
- localStorage for non-secret client state; access tokens remain in page memory

### Shared company branding

The admin-managed `StorefrontContentConfig` is the canonical source for company/store name and optional logo. Each independent portal reads the public `GET /api/storefront-content` endpoint; the storefront, Admin, Manufacturer/Distributor, and Marketing shells and their branded print views use this saved identity. The initial/default name is Pokhara Threads; the branding migration replaces known legacy defaults while preserving custom saved names. When no logo is configured, portals show the saved company name as text; browser tab icons use the saved logo when available. Admin storefront-content saves refresh branding immediately in the Admin session, and other portals read the latest value on load.

The customer storefront exposes public `/terms-and-conditions` and `/privacy-policy` pages backed by `GET /api/storefront-content`. Admins manage both policies in Storefront Content settings; the privacy page also uses the saved support email and phone. The Google sign-in disclosure and storefront footer link to these pages. Configure the deployed absolute URLs as the Terms of Service and Privacy Policy URLs in the Google OAuth consent-screen settings.

All four portals show an individual cookie and browser-storage consent dialog on first visit. Necessary storage remains enabled; visitors can accept or open Preferences to allow optional analytics/marketing storage, reject optional categories, or save a custom choice. Each portal stores its own choice in browser storage for 180 days. Settings can be reopened from the storefront footer or the other portals' Cookie settings control. Optional analytics and marketing integrations must check the saved consent before loading; the portals currently do not load analytics or advertising trackers.

### List pagination and response caching

Bulk APIs accept `page` and `limit` and return pagination metadata alongside records once under the endpoint-specific key (for example, `products` or `orders`). Do not add a generic `data` alias that repeats the same records. The public product list/detail responses use a storefront-specific projection and must not expose internal fields such as product cost or low-stock thresholds. Product creation and updates require at least one explicitly configured size/color variety; the admin does not generate a default size or `Standard` color. Admin product create/edit forms configure a 0–365-day return/exchange window (default 7; 0 disables customer requests); order items snapshot the setting, the storefront displays the product-specific period, and customer order history shows each item's delivery-based eligibility deadline (using the current product setting for legacy items without a snapshot) and hides expired items from request selection. Admin-created return/exchange cases can override the time window. Product descriptions preserve paragraph whitespace and support paragraphs, bullet lists, and tables for About and Fabric & Care. Pros and cons are maintained in the admin Fabric & Care editor and displayed as a two-column table in the storefront Garment Story tab. Product comparison is selected directly from two product cards on category pages; a compact, responsive comparison tray and dialog stay available while browsing. An optional product-specific size chart is managed by admins and shown only in the storefront size-guide modal; its measurement columns and rows can vary by garment, including tops and bottoms. Legacy Size & Fit tables are read as charts for compatibility, but are no longer rendered in the description tab. Operational list screens request bounded pages and place recently updated records first where supported. Direct detail pages request the record by ID, so links remain valid regardless of which list page contains the record. The admin manufacturer directory and marketing campaign list now also use bounded server-side pagination and search, alongside the admin Orders and Delivery Monitor, admin Stock Transfers, manufacturer Factory Transfers, and distributor inbound-transfer lists.

Order history, admin order views, and shipping labels display the persisted
order reference rather than a truncated database UUID. The same reference is
used by NCM as the vendor reference for newly submitted deliveries.

Customer order history switches to compact order cards on mobile, while larger
screens retain the sortable-width table. The order-details receipt is a
scroll-contained mobile sheet with readable item cards and touch-sized actions;
desktop keeps the itemized table and receipt layout. Receipt discounts are
reconciled against the accepted order total, and any other charges or commercial
rounding are shown separately so the displayed calculation balances. Order
history shows only the return/exchange settlement amount per request; the
order-details receipt retains the full settlement description. It includes
approved customer
refunds net of the snapshotted return charge, exchange price difference plus
customer exchange charge (including approved settlement overrides), and whether
the customer owes or is owed money. Return charges and the original non-refundable
delivery fee are itemized when present. Partial returns are distinguished from a
fully refunded order. Orders-page
API calls emit structured browser-console completion, rejection, and failure
events with the operation, method, status, and duration; tracked customer actions
use stable event names, without logging tokens, request bodies, or response data.

Admin monitor order details show the initial distributor from the order-allocation audit history and the current distributor from the active assignment record. If the assignment has changed, both are shown; if the initial audit history is unavailable, the UI says so rather than treating the current distributor as the original. A rejected latest assignment is identified as most recently assigned, not as an active assignment.

The Admin Customers screen shows aggregate customer analytics without loading customer identities: total, active, and disabled accounts; customer counts by province and district; weekly, monthly, yearly, and selected-period new-account counts; and the repeat-purchase rate. Purchase transactions group split shipment-order rows by `checkoutGroupId`; the retention metric is customers with more than one non-cancelled transaction divided by customers with at least one. It also reports all-time non-cancelled sales by the province/district in each order's delivery address, distinct purchasers, transaction counts, sales, estimated COGS, recorded NCM delivery charges, and approximate profit. Production overhead for this sales estimate is derived only from overhead amounts attached to sold order-item cost snapshots, summed and divided by that product's all-time non-cancelled units sold, then allocated to locations by units sold. Unsold production/inventory quantities and cost-layer production quantities are not used in this overhead allocation. Profit uses available per-order/accepted product-cost data and excludes unrecorded NCM charges, local distributor delivery costs, refunds/returns, and other operating expenses; treat it as an estimate rather than accounting profit. Customer rows remain search-first: an administrator must search or explicitly apply status, province/district, or account-creation date filters before records load. Search/filter results are server-paginated and ordered by most recent non-cancelled order; rows show location, account creation date, lifetime order value, order count, exchange count, latest order date, and account status. “View details” navigates to `/customers/:customerId`, where the profile, addresses, summary metrics, account disable/re-enable action, and letter archive are presented. Order history opens in its own modal and uses the separately paginated customer-orders endpoint.

All four portals use a bounded in-memory cache for eligible JSON GET responses only (10-second TTL, 100 entries maximum). Keys are scoped by request URL, query parameters, access token and, in the manufacturer portal, active workspace. Successful mutations and auth token changes clear cached responses. Binary downloads bypass this cache. The customer storefront bypasses this browser cache for product lists, catalog lookups, published collections, and public storefront content; those reads use the backend's optional shared Redis cache so catalog invalidations are visible on the next request. Logged-in carts use a private backend Redis cache with a 72-hour sliding TTL; cart persistence remains in MySQL, and cart writes invalidate the cached version after persistence. Redis expiry or outage does not remove a cart. Redis invalidation does not push updates into an already-open page's React state; the page refreshes its data on its next normal fetch or reload.

The Manufacturer/Distributor portal uses a desktop side navigation and an Admin-style slide-out navigation drawer on mobile and tablet widths. Pickup setup is available from the account profile menu rather than duplicated in the sidebar. Operational tables remain horizontally scrollable where their columns cannot safely collapse, with touch scrolling enabled. Sign-in MFA, password-recovery, and distributor COD-delivery codes use individual digit boxes while retaining a single accessible numeric input for typing, paste, and operating-system one-time-code autofill. Manufacturer and distributor route screens load on demand to keep the initial mobile download smaller; their JSON GET cache remains short-lived and browser-memory-only.

Location-entry forms across the storefront, Admin, and Manufacturer/Distributor portals load province and district choices from `GET /api/lookups/nepal`; active NCM branches and covered areas are also database-backed for workflows that need carrier coverage selection. The API shares successful lookup responses through Redis for ten minutes, while each portal also reuses them in memory for ten minutes. NCM branch synchronization invalidates the shared response generation. Customer checkout and Admin direct/social order creation use a required free-text street/neighborhood field with a separate NCM branch selector; manufacturer/distributor workflows retain covered-area selectors where operationally required. Lookup failures are shown in affected location selectors rather than silently allowing stale or empty options to appear valid.

Admin direct/social order creation does not show or require a customer code. A phone number matching an existing customer account links the order to that account and keeps the customer eligible for loyalty and gift benefits; unmatched historical anonymous orders do not grant existing-account benefits. A saved email for a matched customer is read-only in Admin order creation. A new customer email is validated against unified accounts and legacy customer, Admin, manufacturer, and marketing-partner profiles before the order is created. Social-profile activation preserves an email entered on the original order; if none was provided, the customer enters the email used for account sign-in.

### Styling setup

The frontend CSS is defined in `frontend/src/index.css` and uses the following design tokens:

- base colors:
  - `--paper`: `#f8f7f4`
  - `--ink`: `#161714`
  - `--white`: `#ffffff`
  - `--stone`: `#eae8e2`
  - `--line`: `#dedbd3`
  - `--muted`: `#6f6d68`
  - `--accent`: `#d85b3f`
- Tailwind also exposes canvas, ink, terracotta, and semantic status text/background/border tokens.
- fonts:
  - `DM Sans` for body text
  - `Space Grotesk` for headings / title styling
- layout conventions:
  - neutral paper background
  - compact storefront shell
  - minimal, editorial e-commerce presentation
  - utility-first Tailwind composition, visible terracotta focus states, reduced-motion support, and reusable classes like `fashion-shell`, `.eyebrow`, `.announcement-bar`, and `.cart-count`

## 2. Customer Storefront (`frontend/`)

### Core entrypoints

The storefront app is bootstrapped through `frontend/src/App.jsx` and includes routes such as:

| Route | Purpose |
| --- | --- |
| `/` | Home |
| `/shop` | Product collection with category, subcategory, and S/A/B product-tier filters |
| `/collections` | Published collaboration, handmade, and curated collection directory |
| `/collections/:slug` | Collection landing page with category filters and assigned products |
| `/combo-bundles` | Bundle directory |
| `/combo-bundles/:slug` | Single bundle view |
| `/product/:productId` | Product detail |
| `/cart` | Cart overview |
| `/login` | Auth entry |
| `/place-order` | Checkout |
| `/orders` | Customer order history |
| `/profile` | Customer profile |
| `/marketing-cards` | Public Card Scan page; login is required to scan and access personal cards |
| `/wishlist` | Wishlist |
| `/verify` | Verification flow |

Product-detail breadcrumbs follow actual storefront routes (`Home > Shop > product name`). Product category and subcategory are classification/filter fields, not separate breadcrumb pages.
The Shop collection page provides a labeled quality-tier dropdown that filters products through the paginated product-list API, preserves the selected tier in the URL, and offers S, A, B, or all tiers.
Product cards in the Men/Women homepage showcases and category collections use the matching optional category-specific cover and hover photos configured in Admin > Add Product or Admin > Product List. New photo selections come from the product's shared gallery; unchanged legacy selections are preserved during unrelated product edits even if those files are no longer in the gallery. Unset overrides retain the regular gallery behavior.
Admin and manufacturer image uploads accept JPEG, PNG, WebP, and AVIF; server-side validation checks the declared MIME type, matching extension, image container signature, and decoded image content.
The Shop Women homepage image tile carousel only includes products with a configured Women cover photo, preventing a shared or Men cover from appearing there.
Product-detail tabs stack as full-width controls below the medium breakpoint to keep long labels accessible on narrow screens; they return to a horizontal row on wider screens. Product titles and tab-panel content wrap within the available viewport width.
The home-page hero always includes four fixed destinations: Shop Men, Shop Women, New in Store, and Featured Product. Admins can add up to four optional Explore Shop slides; only slides they add are displayed. Headings, descriptions, desktop images, and optional mobile images are editable in Storefront Content Settings. At widths below 768px, a configured mobile image is used; when it is blank, the desktop image is reused. Catalog imagery fills a slide when no desktop image is configured. Recommended source sizes are 1920 × 820 px for desktop/tablet and 1080 × 1440 px for mobile. The Featured Product portal links to a catalog product, and no slide displays price or discount. Cloudinary storefront images use responsive `f_auto,q_auto` delivery variants bounded to rendered dimensions. Hero auto-rotation runs every seven seconds only while the carousel is near the viewport and the browser tab is visible; it stops for reduced-motion preferences.
The home-page category image tiles show Men and Women in a shared 3:4 portrait aspect ratio and full-bleed layout. They stack on mobile and share a row at medium widths and above. Their image carousels advance every ten seconds only while visible in the viewport and foreground tab; reduced-motion preferences disable rotation. Cloudinary-backed carousel, promo, and product-card images use responsive width variants, and their image requests are deferred until the containing item is visible.

### Storefront SEO

- The storefront sets route-specific titles, descriptions, canonical URLs, Open Graph/Twitter metadata, and JSON-LD for the online store, product offers, breadcrumbs, and loaded collection items. Public collection pages and their product links are included in the generated sitemap when the collection API is reachable. Product ratings are included only when verified review data exists; private customer routes use `noindex,nofollow`.
- `frontend/public/robots.txt` allows public crawling. When a canonical site URL is configured, the production build generates `sitemap.xml` from public landing pages and, when the public backend catalog is reachable, published products and their categories. A catalog fetch failure is reported and leaves a landing-page-only sitemap.
- Set `VITE_SITE_URL` to the finalized HTTPS storefront origin in Netlify. Until then, the primary Netlify `URL` is used during builds and the current browser origin is used for runtime canonical links.
- Configure real customer contact details in Admin > Storefront Content. Legacy placeholder North American contact details are cleared and blank values are permitted.
- Search visibility depends on the final production domain, useful product/category copy, performance, external reputation, and Google Search Console; these technical changes do not guarantee a particular ranking.

Customer, manufacturer, distributor, and driver login screens expose a **Forgot password?** flow (the customer entry is enabled unless `VITE_PASSWORD_RESET_ENABLED=false`). Customer sign-in does not require OTP-based login 2FA; SMS OTP is used only in its password-recovery flow. Recovery collects the account email and phone number, which must both match the active account for the selected portal; driver recovery also requires an active linked driver and distributor. It shows the masked SMS destination returned by the API, verifies the SMS code, and encrypts the matching new-password and confirmation fields using the portal's password envelope before submission. Passwords must contain at least 8 characters, including uppercase and lowercase letters, a number, and a special character. Reset requests are limited to one every rolling 7 days and three per UTC calendar month per account; request, verification, and completion endpoints also enforce IP rate limits. The flow returns the user to normal sign-in; it does not offer email recovery or automatically log the user in. Driver recovery and provisioning remain restricted outside development and test until production SMS delivery, shared rate limiting, staging verification, and the operational recovery procedure are complete.

### Key client state

The store is driven by `frontend/src/context/ShopContext.jsx` and manages:

- `cartItems`
- `products`
- `wishlist`
- `token`
- `search` and `showSearch`
- `shippingConfig`
- `platformFeatures` (public feature flags fetched from `/api/features`)
- `storefrontContent` (public announcement, shared header/footer logo, three policy/benefit cards, footer details, About page, and Terms & Conditions / Privacy Policy pages fetched from `/api/storefront-content`)

The cart logic includes stock checks by size and color, quantity validation, localStorage persistence when no token exists, and backend cart sync when a logged-in customer is present. Cart product IDs are revalidated against the public catalog; valid products are loaded even when outside the initial catalog page, while deleted or unavailable products are removed from guest and authenticated carts.

### Major customer components

The component tree includes:

- `Navbar`
- `StorefrontCollections` — customer-facing collection directory/detail pages; collection badges link to collection pages, while product category and inventory behavior remains unchanged
- `OurPolicy`
- `SearchBar`
- `Footer`
- `Hero`
- `LatestCollection`
- `BestSeller`
- `CategoryShowcase`
- `ProductItem` — product cards swap to the next non-color gallery image on hover; narrow screens show a plus control on the product-title row, while wider screens reveal an “Add to cart” button over the image on hover. The size/color selector opens as a compact panel anchored to the image bottom and uses existing cart stock validation. Low-stock badges honor the Admin display flag and actual stock, while zero stock always shows out of stock.
- `RelatedProducts`
- `ReviewSection`
- `NepalMapModal`
- `NewsletterBox`
- `DigitalScratchCard`
- `TermsAndConditionsModal`
- `SponsorAdModal`

### Checkout pricing and NCM status handling

The storefront checkout is designed around server-authoritative pricing rather than local product-price assumptions. `ShopContext`, `Product.jsx`, `Cart.jsx`, and `PlaceOrder.jsx` fetch or verify current location-aware pricing using the customer’s saved address or selected province/district, and they reject stale or invalid quote state before creating an order. Customer order totals round to the nearest 0 or 5 rupees: final digits 0–3 round down, 4–7 round to 5, and 8–9 round up to the next ten. The backend applies this rule to the saved total, including split-shipment orders.

Storefront checkout submits COD; Admin social-media order entry remains COD.
In Admin order control, authorized staff can make a fixed-NPR discount or
increase to the final amount including delivery, and can record partial or full
bank transfer/QR payments for an online storefront order after verifying that
the funds reached the selected active Treasury account. Each receipt is capped
at the displayed outstanding balance; the order remains COD until fully paid.
The UI shows the verified receipt history and remaining COD. For a booked NCM
waybill, the COD update is verified before out-for-delivery; reconciliation is
required if the carrier update and local posting do not agree. Admins can also
record receipt of the remaining COD into Treasury. These actions post as
customer advances and do not change delivery status. Marketing cards are
promotional benefits, not payment cards, and no payment gateway or
payment-provider callback is part of this release.

In Admin order control, NCM COD is shown as paid by the customer only after a
recognized NCM payment status has been synchronized; delivery status alone is
not payment evidence for internal accounting. In customer order history and
tracking, a successfully delivered COD order is displayed as **COD paid**;
this customer-facing display does not post or verify the distributor/NCM
collection, which remains separately reconciled by Finance. Distributor
self-delivery COD collections that were declared but not independently
verified remain pending in distributor finance. Completed customer returns
show **Refunded** in the payment status. Otherwise customer history shows the
exact amount due and when it is due. Partial payments are not currently
supported.

The nearest-NPR-5 behavior is the existing commercial checkout convention, not the internal accounting NPR two-decimal HALF_EVEN policy. The backend keeps exact Decimal calculation values in a version-3 pricing snapshot under the order's existing `locationPricingSnapshot` JSON field and keeps legacy numeric order fields for portal/API compatibility. Order-level loyalty, marketing-card, and admin discounts are allocated to eligible merchandise lines in that snapshot, alongside each line's returnable net value and share of commercial rounding. Returns and exchanges use the accepted net value for the claimed quantity rather than the pre-voucher unit price; repeated partial claims allocate cents deterministically so the full line value is not over- or under-refunded. Sales invoice line snapshots retain these allocations for reconciliation. Historical snapshots remain unchanged and use their saved discount/reward data when a line allocation must be derived.

Manufacturer fulfillment summaries read product and order discount totals from
the accepted version-3 pricing snapshot, including separate loyalty and
marketing-card amounts; legacy orders retain their captured reward/item
fallbacks.

Existing product percentage discounts also round the discounted unit price to a whole rupee before multiplying by quantity (`Math.round` for positive prices); the backend preserves that established per-unit behavior with Decimal HALF_UP. This is separate from the final-order nearest-5 rule and the accounting HALF_EVEN policy.

The storefront shell uses shared responsive page and section gutters with a 1440px content cap. Major home sections, category product data, and footer content align to those gutters; category grids, policy highlights, the newsletter form, and footer columns reflow for narrow screens.

Checkout refreshes its shipping quote when the customer changes the delivery province, district, NCM branch, cart, or delivery method. The quote API uses the prioritized active distributors with available distributor-ledger stock. For a same-district/service-zone distributor (including the Kathmandu Valley cluster), checkout offers door-to-door only. For remote routes, checkout offers door-to-door or NCM door-to-hub (customer pickup at the destination branch), each showing its configured fee. If the cart splits across hubs, the quote uses the separately configured split-shipment fee for the selected delivery method once for the checkout group. The price summary confirms distributor stock and whether a matching place-wise price rule is applied without exposing distributor names or internal allocation details. Order creation recalculates availability, delivery method, and fee server-side, creates one independently assigned order per supplying hub, and stores a shared `checkoutGroupId` on those orders; each hub receives only its own item lines and creates its own delivery record. Existing free-shipping and loyalty rules continue to apply. Admin social-order creation previews the likely distributor allocation and offers the same delivery choices; manual delivery-fee override remains available. Shipping Settings exposes independent same-province, cross-province, and split-shipment fees for both delivery methods.

From any order in a multi-hub checkout, the customer can open one return or exchange form covering eligible, unclaimed items across all delivered child orders. The form identifies each item's hub; exchange replacement options and stock validation are scoped to the hub that fulfilled that child order. Submission creates linked order-level cases atomically, so NCM and self-delivery parcels, decisions, refunds/price settlements, and accounting remain independent even though the customer submits once. Orders outside the same checkout group cannot be included.

Place-wise pricing rules are managed in Admin Location Pricing by customer province/district, product, expected distributor, and discount percentage. The customer-facing quote resolves the distributor from current distributor-ledger stock and applies that distributor's matching rule (falling back to a legacy district-wide rule, then the regular product discount). Manufacturer coverage and manufacturer inventory do not influence this rule. Product detail, cart, and checkout price quotes use the resolved fulfillment plan; checkout refreshes it when the selected NCM branch changes.

Customer checkout and admin-created direct/social orders collect the customer's street/neighborhood as required free text instead of choosing an NCM covered area. Checkout provides an interactive Nepal map modal using OpenStreetMap/Nominatim; confirming a selected location prefills the street/area and applicable province/district/branch fields while leaving them editable. The Admin direct-order form looks up customers by phone and loads saved profile or previous-order details for a match; the email is read-only for an existing account, and the backend uses that account's saved email when creating the order. The Admin form offers a separate Google Maps search link. The backend strips HTML from the street field, enforces non-empty text and a 255-character limit, and rejects recognizable SQL injection syntax; database writes use Prisma parameterization. The NCM branch remains a separate delivery-routing selection.

The Place Order submit action is disabled and shows a progress indicator during order submission. A synchronous handler guard also prevents repeat submissions before the disabled state renders.

`PlaceOrder.jsx` loads the customer's claimed Own Store discount rewards and eligible VIP loyalty reward in the Offers Available section. Checkout defaults to no reward; the customer may select one reward or none. Rewards show their eligible product tier (ALL/S/A/B) and per-claim expiry timestamp when configured. Reward validity starts at the individual claim time, not the campaign end or card expiry, and remains usable at checkout after the marketing-card feature is disabled. The storefront filters card rewards by product tier, campaign minimum order value, and campaign province/district before offering them; the backend remains authoritative and recalculates the tier subtotal and reward from database product records. Loyalty tier progress uses delivered, paid orders, nets accepted return line values, and counts split shipments once; cancelled and fully returned orders no longer contribute. The UI does not stack card and loyalty discounts.

The customer order receipt shows applied order-level loyalty and marketing-card discounts separately from the merchandise subtotal and delivery charge. It uses the accepted pricing snapshot where available, with legacy loyalty/reward fields as a fallback for older orders. Return and exchange amounts use the saved line allocation of those discounts, not the undiscounted line price.

Carrier state labels are also intentionally strict. A failed NCM booking is presented as "Failed to Book Courier" or equivalent failure text instead of the optimistic "Courier Booked" state, and the manufacturer UI uses the same failed-state labels to prevent false-positive booking confirmations.

In the manufacturer portal's distributor workspace, the final order-assignment step offers Self Delivery only when the customer district matches the distributor's own or actively covered district. Selecting Self Delivery or NCM places the packed order on hold instead of dispatching it immediately. While held, distributors can switch between the two methods; a ready-for-pickup self-delivery order can also switch to NCM before dispatch. Switching NCM to self-delivery cancels only a local NCM draft with no possible carrier submission. A self-delivery order already dispatched to a rider can switch to NCM only after the distributor confirms the parcel is physically back at the hub and records a reason; this also reschedules the active route stop and supersedes any pending delivery OTP. When marketing cards are enabled, a valid card in the distributor's available inventory must be attached before packing/handoff; if the hub has no active, unexpired available card, the distributor can complete the checklist and delivery without one.

Self-Delivery Management presents a paginated table with order/product, customer/destination, customer delivery instructions in a prominent amber callout, payment and COD amount, delivery status, created date, and the expected per-order delivery charge from the distributor's active rate card. Driver manifests also carry those customer instructions through to each stop. Dispatchable orders can be selected and dispatched together; individual results show any orders that need attention. Orders can also be dispatched or progressed individually. After Admin approval, self-delivery returns and exchanges are assigned to the original distributor. Admin selects and locks the return refund payer at approval (Hub Visit returns are distributor-funded); distributors cannot override it during QA. The approved refund amount is shown before payment. For distributor-funded refunds, an amount change must be requested and Admin-approved before the distributor can submit payment evidence; Admin verifies the evidence and the reimbursement becomes a distributor payable. Admin-funded refunds use the customer payable workflow. In a self-delivery exchange, the distributor scans and dispatches the replacement first, verifies customer handoff with a short-lived OTP, then scans and inspects the original item returned by the customer. Each original unit is classified as restockable or damaged; restockable units return to distributor stock and damaged units are quarantined with an open discrepancy. The exchange is completed only after that original-item receipt and inspection. Unavailable secure SMS configuration blocks replacement-delivery confirmation. For NCM-delivered customer returns, Admin chooses customer doorstep pickup or customer drop-off at an NCM branch, then the backend creates a separate zero-COD NCM waybill to the original distributor's configured receiving address. The new waybill is tracked through distributor receipt and inspection; refund approval and settlement remain separate Admin actions. If NCM's create response is ambiguous, Admin must reconcile the created waybill ID before the return can proceed. NCM exchanges retain their separate return/replacement workflow. Admin sets an exchange charge per request, including zero; the portal shows and collects/refunds the net of item price difference plus charge. For an NCM exchange with a positive net amount, Admin enters replacement-waybill COD up to that amount; any uncollected remainder is waived. NCM collects the entered amount at delivery. For a negative net amount, the assigned distributor's exact-amount customer refund evidence is still required before NCM submission. NCM return/exchange logistics charges remain merchant carrier costs, not customer exchange charges. Distributor order details show product SKU codes and self-delivery milestone timestamps from assignment through dispatch, delivery, and return.
The customer exchange selector shows only available SKU/variant combinations at the distributor who handled the original delivery. Other-product search is likewise limited to active products and variants with unreserved stock at that distributor, and the order's own products show only available replacement variants; the backend scopes this lookup to the authenticated customer's delivered order.

The distributor self-delivery list, distributor route stops, and driver manifests show the remaining COD after Admin-recorded partial payments, matching the amount used by delivery confirmation rather than the original order total. Customer order, tracking, and invoice views show “COD paid” once distributor collection is reported or an NCM COD order is delivered; internal distributor cash-handover verification does not change the customer-facing collection result.

Held NCM orders appear under NCM Deliveries, where distributors can review order details and submit selected orders together; each order is still booked individually and retains its own NCM result. The NCM page includes on-hold, failed NCM, active booked (excluding delivered orders), delivered, and all-NCM views, with carrier-status filtering for Pickup Order Created, Sent for Pickup, Drop off Order Created, Pickup Complete, Sent for Delivery, Dispatched, In Transit, Arrived, Out for Delivery, Delivered, and Returned in the applicable booked, delivered, and all-order views. Where webhook normalization groups carrier labels, selecting either label matches the same persisted state; the table shows the latest original carrier status when present. A failed NCM submission can be reapplied directly by the distributor without admin review. Likely delivery time is displayed only when an NCM event includes a recognized expected-date field; otherwise the UI states that NCM did not provide one.

The NCM order list shows outstanding COD after Admin-recorded partial payments for held/retryable orders and the carrier's current COD for booked waybills, rather than the gross order total.

Admins with `order:control` can edit a customer or social-order delivery address with a required reason before carrier handoff. Once NCM has a waybill, address changes must use the NCM details panel's redirect form so the carrier and local order stay synchronized. For self-delivery, Admin address changes also update active route-stop snapshots and notify the assigned distributor; the distributor must pass the new destination to any rider already carrying the parcel. The same permission allows hub reassignment through packing, provided the distributor has not dispatched the parcel and no NCM pickup request has reached the carrier. Reassignment transfers the stock reservation and attached marketing-card hub linkage without making the attached card available.

The distributor packing checklist shows the resolved PAN/VAT document type and
locks the bill-medium choice and physical number once recorded. Exchange
accounting records a reversal of the original invoice and a replacement
invoice/issue status; no provider request is sent until IRD integration is
configured. A non-zero price difference also holds
NCM submission until Admin enters the NCM COD amount, capped at the exchange
price difference; any remainder is waived. The assigned distributor then enters
replacement package details and submits both waybills. The replacement label is
updated and verified before the waybill is treated as ready. For NCM exchanges,
distributor cards expose return inspection after Admin's carrier reconciliation
confirms the return arrived; the assigned distributor creates both NCM
exchange bookings and Admin reconciles them. Distributor payment evidence is required for negative-net
(downgrade) NCM exchanges, while positive net is handled through Admin-entered
replacement COD. Self-delivery exchange cards require replacement scanning and
dispatch followed by OTP-verified customer delivery before the distributor can
receive and inspect the original item. The original unit is then classified as
restockable or damaged, and the exchange is completed after its receipt is
recorded. A self-delivery exchange with a price difference cannot be marked
delivered until Admin verifies the distributor's exact-amount payment evidence.

For distributor-assigned customer orders, the admin Order Assignments detail
opens the package-details workflow (product/package type, description, delivery
instructions, weight, dimensions, fragile handling, and quality/packaging notes).
The distributor portal does not request package dimensions. Admins can request
NCM delivery after package details are complete. Customer-order booking and
tracking state is stored in the backend; NCM webhook updates are applied before
acknowledging the webhook, and admin/distributor/manufacturer views read the
persisted status instead of repeatedly querying NCM. The NCM create request sends the combined
contents and handling summary as `package`, the selected parcel choice as
`package_type`, and fragile status as `handling` (`Fragile` or `Non-Fragile`),
so these values appear in their matching NCM portal fields. NCM delivery
charges are settled by the platform/admin and are not partner payables.
The Admin NCM deliveries table has an all-ages “Needs reconciliation” filter.
Ambiguous or out-of-order provider updates retain the last trusted delivery
status and appear with the carrier status/reason in the details view. Admins can
fetch the current carrier status or explicitly confirm delivered/not delivered;
both decisions require an investigation note. Confirming delivery uses the
normal delivery, inventory, and accounting transaction, while confirming not
delivered preserves the current state and records the decision.

The Admin portal does not provide a way to simulate NCM webhook events. Delivery
updates come from authenticated NCM callbacks or the supported carrier-status
reconciliation flows.

For bulk distributor stock transfers, the manufacturer view shows the end-to-end
transfer stages (demand, admin approval, factory preparation, carrier custody,
and distributor receipt QA) separately from each shipment's NCM carrier
milestones. Every NCM shipment has its own booking outcome, carrier order ID,
carrier-versus-receipt progress, unit QA totals, and expandable event and package
details; failed and uncertain booking attempts are distinguished, and return
requests are offered only for confirmed bookings. Manufacturer and distributor
views show the persisted NCM event timeline in chronological order, while only
admins can explicitly reconcile against the NCM order detail/status APIs.
Manufacturer, admin, and distributor shipment details surface the recent
provider events and last-update time; a stale event remains visible in event
history but cannot rewind the current carrier state or trigger custody movement.
Booking acceptance is shown as booked, not dispatched; manufacturer stock stays
reserved until pickup/custody is confirmed. The manufacturer NCM booking form requires package type, product
type/contents, measured weight, dimensions, and offers delivery instructions,
fragile handling, and packaging notes. The backend stores these details with
the shipment and maps them onto NCM's documented `package`, `instruction`, and
`weight` fields; dimensions and package type are not sent as unsupported fields.
Admins, manufacturers, and distributors can see the saved package details.
The portals also display the NCM route and branch verification state; a
destination matching the active NCM catalog is verified by the backend at
booking, while rejected or unavailable branches remain ineligible.
Carrier delivery is separate from distributor receipt and inspection.
The manufacturer can request a carrier return with a reason. The UI distinguishes
NCM's return request from physical receipt: returned stock remains subject to
the distributor receipt checklist and inspection. NCM charges are identified as
platform/admin settlement, never payable to the manufacturer or distributor.

## 3. Admin Portal (`admin/`)

### App shell

The admin app is structured as a protected workspace with a sidebar layout (`Sidebar`) and an authenticated session check in `Admin/src/App.jsx`. Access to pages is gated by `ADMIN_ROUTE_PERMISSIONS` and `PermissionsContext`.

Admin Axios requests are logged globally with operation path, method, status, and
duration. Successful responses use info events, application rejections and
client errors use warnings, and server/network failures use errors. Path
identifiers that look numeric, opaque, or email-like are redacted, and query
strings, tokens, request bodies, and response data are not logged. The
password-encryption-key fetch uses the same structured logging.

The top navigation includes a notification bell backed by `/api/portal-notifications`.
It polls the unread count, loads newest-first batches of ten as the user scrolls,
marks a notification read when opened, and can mark all unread notifications
read for the signed-in Admin account. Admin inbox entries are account-scoped;
the notification service fans Admin events out only to active Admin accounts.
The top-right account menu shows the signed-in Admin and profile image, supports
image updates, and contains logout; the notification bell sits immediately to
its left.

The customer storefront places the authenticated customer's bell in the responsive
top navigation. It shows order lifecycle updates and new-product announcements
for active customer accounts; order status messages show product names instead of
order references, and the internal `letter_ready` step does not create a customer
notification. Notification pages and unread counts use bounded, recipient-scoped
Redis caching; successful API writes invalidate the cache, with MySQL remaining
authoritative. Product announcements are shared records merged
into the customer feed; opening one records a read receipt for that customer
without generating a notification row for every customer at publish time. The
customer and Marketing Partner inboxes use the same unread badge, newest-first
ten-item scroll pagination, and mark-read behavior; both can mark all unread
items read, including shared product announcements for customers. Neither
renders for logged-out visitors. The storefront refreshes its unread badge on
load, when returning to a visible tab, when opening the inbox, and after
marking items read instead of polling continuously.

### Admin routes and modules

The application exposes modules such as:

- `/finance`, `/treasury`, `/assets`, `/partners`, `/expenses`, `/tax`
- `/access-control/roles` and `/access-control/permissions` manage Admin roles and the permission catalog. Role permission assignment supports selecting or clearing all permissions matching the current search, or all matching permissions in an individual category; bulk selection includes only Admin-assignable permissions.
- `/returns`, `/payables`, `/statements`, `/chart-of-accounts`
- `/add` creates product variants from a size/color matrix, supports selecting individual combinations or adding all combinations, and keeps stock at zero until it is received through an inventory workflow.
- `/admin-goods` records supplier goods purchases as VAT invoices, PAN bills, or purchases without a tax invoice, alongside non-VAT landed costs included on the same supplier bill and upfront payment/payable splits. Goods entry separates product/variant selection from quantity and unit costs, then reviews each SKU as an editable purchase line with recalculated totals before submission. VAT invoices require supplier VAT identity, invoice evidence, and reviewed VAT math; PAN bills record supplier PAN and do not claim input VAT. Separately billed carrier freight and a separate freight-VAT claim are not supported in this form. Recent purchase records can print one QR label per purchased unit, including goods held for VAT review; labels identify the existing product SKU and do not create or move inventory. Product descriptions and selling details remain managed in Product Catalog.
- `/stock-transfers` reviews distributor requests and dispatches Admin Hub goods with local logistics or an active NCM origin branch. Local freight is accrued at dispatch; actual NCM freight is accrued only after confirmed delivery.
- **Storefront Collections** lets Admins manage curated, collaboration, and handmade storefront groupings. Published collections remain visible even before products are assigned; their detail pages show an empty state until products are added. Card and banner images are selected from the device, validated as JPG, PNG, or WebP up to 10 MB, uploaded to Cloudinary, and previewed before saving the collection.
- Finance dashboard and financial statements accept inclusive Bikram Sambat date ranges (`YYYY-MM-DD`); the backend converts them to Asia/Kathmandu day boundaries before filtering reports. Fiscal periods, journal-entry filters/manual journal dates, general ledger, and trial balance use the same configured BS calendar.
- Fiscal-year creation uses the shared BS year/month/day selectors for its start and end dates; selectable day values follow the configured month lengths.
- `/nepali-calendar` lets finance-configure admins add or edit BS-year mappings for the current fiscal year or later; only future fiscal-year mappings can be deleted. Past-only fiscal years are locked, and edits must preserve continuity with configured neighboring years. Delete is confirmed and audited, allowing a conflicting future mapping to be removed before correcting and re-adding an adjacent year. Date ranges validate against saved mappings while weekdays derive from Gregorian dates.
- Tax Compliance uses configured BS selectors for filing periods, paper-bill reporting/issue dates, registration and VAT-rate effective dates, VAT payments/amendments, and corporate-tax policies. It sends date-only BS values with `calendar: "BS"`; the backend performs the authoritative conversion to Kathmandu-day boundaries.
- Operating expense, payable due-date, and direct-income dates and filters use the configured BS calendar; API requests pass date-only BS values with `calendar: "BS"` and transaction dates are stored at Kathmandu boundaries.
- Admin expense and payable amount inputs preserve decimal strings rather than converting monetary values to JavaScript Number. The expense workflow records the total together with the upfront-paid and payable remainder; backend reports and some legacy settlement-history displays still require Decimal/serialization completion.
- Admin Payables/Receivables lists invoice-backed customer receipt history and exposes a full-reversal request per receipt (one action for a receipt allocated across multiple invoices). Requests require a correction mode, reason, and evidence and enter the existing independent Admin approval queue; approved reversal history is shown with the original receipt. No partial-reversal action is offered.
- In the initiated-payout evidence panel, a different Admin checker can confirm the actual cash paid and fine/discount for generic account-payable and manufacturer payouts. The changed amount/adjustment requires a reason; the UI shows the original reserved amount, while the backend atomically reconciles the reservation, outstanding payable, cash movement and journal at confirmation. CPA and distributor payouts remain on their dedicated adjustment-restricted flows. Receivable adjustments are entered with the actual receipt, and NCM differences use the NCM batch variance approval workflow.
- Admin Treasury includes a paginated, read-only customer-receipt reconciliation panel for internal receipt, invoice-allocation, Treasury, journal, duplicate-reference, and reversal links. It labels caller-supplied references as unverified; this customer-receipt panel itself does not confirm external settlement or mutate accounting records.
- Admin Treasury supports mapped CSV imports for bank/wallet statements and manual physical cash-count records, with preview, exact automatic transaction matching, unmatched-item and balance-variance summaries, and recent history. The UI explicitly states that these are evidence snapshots: they do not adjust Treasury/GL balances, post journals, or imply independent review or complete accounting coverage.
- Treasury account creation is a maker-checker request, not an immediate account creation. A different Admin account with `accounting:approval_read` and `accounting:approval_review` reviews it at **General Ledger → Accounting Approvals**; the submitting account cannot approve it.
- Admin Manufacturer Details displays finance-summary money returned by the settlement-summary API with the Decimal-safe formatter. No Manufacturer portal form currently submits `POST /api/manufacturer/finance/settlement-request`; any API caller must provide a stable idempotency key and decimal-string amount. This API increment has unit tests but no persisted-database or reconciliation evidence.
- Partnership profit-distribution periods and loan start dates use the configured BS date pickers and send date-only values with `calendar: "BS"`; the backend resolves the persisted Gregorian instants using the configured mapping.
- In Partnership Equity, a first primary issuance with no existing shareholder records may use Rs 0 pre-money: it issues the initial 100,000 shares to the investor (100% ownership), with post-money valuation equal to cash invested. Zero pre-money is rejected once any shareholder is recorded; do not use this shortcut if founders, prior owners, or contributed assets establish pre-existing company value.
- Fiscal-year setup requires an exact Shrawan 1-to-Ashadh-end BS range. The backend creates its 12 continuous month periods in the same transaction as the fiscal-year record, using configured month lengths and Kathmandu boundaries.
- `/fiscal-periods` loads the active versioned checklist from the backend and submits its version with source/evidence references, a distinct Admin reviewer for close approval, and reasoned maker-checker reopen requests. An approved, still-closed period can be exported as a SHA-256-hashed JSON close pack; export attempts are audited. Evidence references remain unverified, and the pack is an internal workpaper, not a digitally signed, audited, or statutory report.
- `/returns` includes Admin review of distributor-paid customer refund evidence and the separate treasury payout action for the resulting distributor payable.
- The Admin supplier-return form submits a reasoned request for independent maker-checker approval; no inventory or accounting posting occurs until approval. The supplier-returns tab exposes read-only historical accounting-evidence status and permits users with `finance:payable_settle` to request applying a posted supplier credit note to an eligible later-issued bill for the same vendor. The application preserves the original return journal and uses the existing idempotency/audit path.
- For products with inventory-ledger stock, the supplier-return form requires selecting an available exact SKU and Admin Hub source location. The backend rejects missing/mismatched selections and insufficient or reserved stock; only products without a positive ledger balance can use the legacy aggregate stock path.
- The Admin Returns table shows each returned item's inspection condition and cost split, plus the inventory/cost journal reference. Distributor inspection cost posts are distinct from the later refund/credit-note journal; manufacturer/NCM returns continue showing their combined return journal.
- Financial Statements' P&L shows Sales Returns from contra-revenue account 4500 even when the period balance is zero; returns and exchange price reductions only appear when a posted journal hits 4500 in the selected date range. An unexpected credit balance is flagged for review. Refund payouts settle the refund payable and do not create a second P&L return. Export / Print includes only the selected P&L, Balance Sheet, or Cash Flow statement; portal navigation, date controls, banners, and other page content are excluded. The cash-flow estimate warning remains on its printed statement.
- Balance Sheet opposite-side control balances appear separately as review lines (debit balances in liability controls under assets; credit balances in mapped asset controls under liabilities). These presentation lines do not replace party-level reconciliation or post reclassification journals.
- General Ledger, Trial Balance, and Financial Statements display the API's posted-ledger basis limitations. A balanced Trial Balance is a debit/credit check of included journal entries, not evidence that all source events or subledgers are complete.
- Admin General Ledger requests 50 detail rows per page; opening balance, period totals, and closing balance cover the full selected date range, and each row's running balance continues from prior pages. Changing account or date filters resets the detail to page 1. Separate page requests are separate ledger snapshots.
- `/distributors/:distributorId` Finance shows gross company receivables/payables, including hub-sale receivables and exchange refund payables, the signed net position, open source documents, pending distributor remittances, issued settlement requests, and settlement history. Distributors can submit evidence-backed online COD-only remittance batches, which Admin verifies and allocates only to online COD receivables; in-store sales are excluded. Admins separately issue partial/full requests for the net amount; collection proof is submitted by the distributor for Admin verification, while Admin records payout proof and the distributor acknowledges receipt.
- Distributor Finance dashboard separates online COD evidence reconciliation from broader company balances and lets distributors submit a transfer amount, reference, and proof only up to the verified unremitted COD and open COD receivable. Admin review is required before the remittance reaches Treasury; the batch cannot settle a hub-sale receivable.
- Legacy return/exchange logistics payables that remain only in Accounts Payable are itemized, included in the gross payable/net balance, and block unified settlement until paid through that existing workflow.
- `/payables` now includes a distributor-wise settlement summary with gross receivable, payable, per-distributor net due, and pending distributor remittances. Its aggregate net receivable/payable totals are computed per distributor and never cross-offset one distributor against another; the original legacy liability tabs remain separate.
- `/journal-entries`, `/general-ledger`, `/trial-balance`, `/fiscal-periods`, `/accounting-health`
- `/payables` displays distributor-wise gross/net positions and legacy settlement requests. New unified settlement requests are issued from Admin distributor Finance detail and can only be completed through the request's evidence/verification or payout/acknowledgment lifecycle.
- Admin distributor Finance offers a paginated Settlement activity view that combines legacy earnings requests, Admin-issued net-balance requests, and direct balance settlements. It labels the source workflow and exposes available cash/journal references, payout evidence, and requested, paid, and remaining amounts without conflating the underlying request types.
- `/distributor-applications` shows a COD receivable/pending-remittance warning beside legacy Admin service-settlement requests. Requests lacking earning documents are labeled reconciliation-required and do not expose the normal pay action.
- `/add`, `/list`, `/inventory`, `/cogs`, `/special-offers`
- Admin Add Product and Product Catalog edit forms provide a display-only low-stock alert flag. It does not alter quantities or inventory thresholds; storefront out-of-stock status takes priority.
- Admin product edits in `/list` let staff select an existing or newly uploaded gallery photo as cover, add up to eight new gallery photos per update, and remove unwanted existing or newly added photos. Variant/color images remain separate from the cover gallery, and at least one gallery photo must remain before saving.
- `/create-order`, `/orders`, `/product-analytics`, `/discount-analytics`, `/order-assignments`, `/delivery-monitor`, `/ncm-deliveries`, `/self-deliveries`, `/ncm-tools`
- In `/order-assignments`, Admins with `order:control` can manually assign failed, unassigned online orders and reroute an existing distributor assignment before acceptance or delivery handoff. The assignment table exposes **Reassign hub** for both `assigned`/pending-acceptance and rejected distributor assignments when no delivery record exists; it is hidden after acceptance or delivery handoff. Both dialogs require an active distributor and a reason; rerouting atomically transfers the exact stock reservation, and backend validation does not silently substitute another hub.
- `/orders/:orderId` displays the permission-protected control timeline to authorized Admins: checkout split shipments, current assignment and delivery state, bounded carrier attempts/events, distributor cash/accounting entries, and order audit history. Admins can advance fulfillment to its next validated stage with a reason; acceptance reuses the normal acceptance workflow, and the control is blocked after a delivery record exists.
- Delivered Admin order details show customer return and exchange requests from both Admin and customer, including request origin, status, item selection, request time, and the complete product-image evidence history. Customer return/exchange submissions require 1–5 JPG/JPEG/PNG product images (8 MB each); Admin can request more images from the Returns or Exchange Requests panels, and customers can append them from order details. A rejected request releases its item claim so the customer can submit a new request with different images. Evidence is stored as private Cloudinary assets and exposed only through short-lived signed links to authorized customer/Admin reads. Admins can still create single-order or multi-hub cases; Admin-created requests do not require customer proof. Supplier debit notes remain a separate supplier-accounting flow.
- Authorized Admins may cancel an unpaid order before carrier handoff from the order detail. The action requires a reason, releases eligible reservations transactionally, and is blocked for paid orders or any confirmed/ambiguous NCM handoff.
- Customers may cancel an unpaid order directly, without Admin approval, until the assigned distributor packs it or delivery handoff begins. Cancellation marks the distributor assignment cancelled and releases any attached marketing card; orders with recorded payment activity still require the approved refund workflow.
- `/manufacturers`, `/manufacturer-inventory`, `/manufacturer-production`, `/distributor-applications`, `/stock-transfers`, `/marketing-cards`
- The Admin Multi-Hub Stock Monitor reads SKU/location `InventoryBalance` records from active manufacturer factories and active distributors. Product totals aggregate tracked SKU balances across both hub types; expanding a product shows per-hub totals and each size/color SKU's on-hand, reserved, and available counts. It does not use legacy `ManufacturerInventory` totals.
- `/customers`, `/loyalty-levels`, `/gift-promotions`, `/categories`, `/combo-bundles`
- `/reviews`, `/story-letter-library`, `/shipping`

In Manufacturer Management, admins can update manufacturer profile, pickup,
contract, quality, and availability details. The manufacturer finance view
shows selected-period COGS/direct-sales activity separately from current COGS
payable and direct-sales margin receivable balances. These balances are settled
independently, without automatic netting. Admin manufacturer finance also shows
direct-sales margin receivables separately from accounting-document receivables;
it has no commission proposal or rate editor.
- Manufacturer `/finance` includes a paginated settlement-request history with requested, paid, and remaining amounts plus expandable per-attempt payout, treasury, evidence, cash-transaction, and journal references; Admin manufacturer settlement details can filter pending, partially paid, paid, and rejected requests and inspect the same payout trail.
- `/platform-features` (requires `platform:features_manage`)
- `/access-control/users`, `/access-control/roles`, `/access-control/permissions`
- `/audit-history`

Portal users includes linked Distributor accounts. It uses the distributor application workflow for account lookup and activation/suspension, preserving application approval rules and dual Manufacturer/Distributor workspace access.

The `/finance` dashboard shows gross profit and profit-before-tax from posted journals in its authoritative ledger summary; ROI, break-even, live assets, and operational cost details remain labeled estimates. The operational cost breakdown includes product COGS and stock-transfer logistics, fixed overhead, marketing, and total operating expenses. Its live-assets snapshot values on-hand stock in platform-owned inventory locations at production-layer cost where available, with product cost as the fallback for uncosted or legacy stock; stock recorded as lost is excluded. Local logistics details use dispatched MANUAL shipments; confirmed Admin NCM freight details use the posted carrier bill only, not a quote. Admins can open logistics details to see date, transfer, carrier, tracking reference, freight amount, and paid/outstanding amounts. Paid manufacturer LOGISTICS settlements are allocated FIFO by dispatch date, with partial shipment settlements visible. Fixed and marketing overhead details show the recorded expense, date, vendor, invoice, payment status, and notes. Product COGS details retain order/product-level quantity, rate, calculation source, and linked cost-layer reference where available. The dashboard API includes itemized `costsAndExpenses.details` alongside the category totals.

The `/assets` page keeps financial book balances separate from provisional per-asset tax estimates. Asset registration captures the available-for-use date, useful life, residual value, and financial depreciation method. Admins preview the full current BS-period proposal and explicitly post it once; posting rejects stale previews and writes asset-linked journal lines plus per-asset financial/tax history. The table and history view distinguish financial book value from tax written-down value. Tax estimates are not represented as Nepal IRD-compliant pooled tax depreciation or a filing amount; confirm tax treatment with a qualified local adviser.

Journal entries, general ledger, trial balance, financial statements, and accounting health display a shared delivered-sale posting warning when the backend reports unresolved outbox events. The warning shows pending/processing/failed/blocked counts and a bounded list of order amounts, and explicitly states that those amounts are excluded from posted ledger balances until posting succeeds.
Accounting Health also compares stored GL balances against journal-derived balances for every account, including original journals marked reversed and their posted reversal entries. Any unexplained stored balance (including an opening balance without journal support) is shown as a variance; this check does not replace the page's explicitly partial operational-subledger coverage. The balance-sheet coverage table lists all 23 configured control accounts with their source scope and exact remaining gap; source-scoped and treasury-register-only rows are not presented as fully reconciled. Collaboration fee receivables are checked across invoice totals, receivable documents, posted 1130 invoice debits, recorded allocations, and linked posted 1130 journal entries. Users with `finance:receivable_collect` can apply a verified partner credit note to an eligible later open invoice; the operation records paired offsets and does not post a second journal. This does not cover cash refunds, unlinked or legacy collections, or prove the full 1130 balance. The NCM carrier-fee panel matches 2180 accruals to fee bills, allocation records, and 2180 debits in linked remittance journals; historical and broader carrier obligations remain outside this check. Manufacturer payable panels separately match posted 2160 accepted-production journals to production-request bills and local-freight journals to shipment bills, including outstanding bill balances. Customer refund reconciliation compares platform-funded return and exchange downgrade AP originals to source-linked 2110/2140 journal credits and displays paid/open amounts; it does not claim settlement clearing or full AP reconciliation. These source-scoped checks do not claim full 2160 reconciliation; legacy delivery accruals, other payable sources, and historical balances remain unresolved.
The page also displays AR/AP `AccountingDocument` integrity by side and source type, including original/allocated/open balances, document counts, and bounded exceptions for status arithmetic, allocations, reversal links, and journal references. Credit-note open balances are shown net in the AR/AP side totals. A clean integrity result is not a full GL or source-event reconciliation; source coverage remains partial, and legacy AR/AP records are displayed separately.
The fixed-asset panel compares active register gross cost and book accumulated depreciation to mapped GL controls 1510–1530 and 1590 using the existing posting-engine category map. It flags asset book-value/category anomalies and checks arithmetic within the tax register, but does not compare the provisional tax book to GL or validate statutory tax treatment. It is not a physical count or historical opening reconciliation.
The Marketing CPA panel compares partner `BENEFIT_REDEEMED` events and their captured CPA-rate snapshots with 6420/2170 journals and partner payable bills. It shows expected CPA, recorded amounts, bill balances, historical events whose rate is unknown, and source-level review flags. Customer-claimed checkout rewards are not CPA accrual evidence. `/payables` lists source-linked Marketing CPA bills and supports mapped-Treasury payouts with initiation, reservation, payment-evidence confirmation, failure release, and returned-funds correction. The UI states that this is cash-only: it does not calculate or clear withholding tax, and any unpaid amount remains open. Legacy events without snapshots, old settlements, and the full 2170 control remain unresolved.
The inventory panel compares the layer-traced value of current platform-owned quantities to Account 1140 only when ledger layers exactly match on-hand balances. It surfaces uncosted/mismatched or negative units, invalid/orphaned layers, lost stock, and sensitive damaged/in-transit/quarantine/return quantities for review. It does not use the dashboard's product-cost fallback and is not a complete historical, supplier-stock, ownership, or policy-approved valuation reconciliation.
Legacy balances are intentionally not auto-converted; Finance review and an approved cutover are required before historical records can be treated as reconciled.

### Admin UX behavior

- requires a valid admin token and permission set before route access
- uses a local permissions provider to evaluate route access
- centralizes permission guard logic in `admin/src/auth/adminRoutePermissions.js`
- `/platform-features` lets authorized admins enable or disable loyalty, marketing cards, and letters, plus the IRD online-billing master switch and all-distributor-hubs switch. Both IRD switches default off; the hub switch requires the master. The switches control whether provider operations may be queued/started but do not configure or connect IRD. Disabling marketing cards stops new customer scan/claim, distributor card, and partner QR/redemption/rejection operations, while read-only card/reward views and checkout use of existing unexpired claims remain available. Marketing Partners retain login and other portal access.
- `/customers` starts empty and searches only after an admin submits a query. The detail view aggregates orders and delivery/COD, loyalty, cards, letters, returns/exchanges, reviews, and recorded notification history. Account disable/re-enable is separately guarded by `customer:account_manage`.
- `/audit-history` requires `access:audit_read` and displays paginated actor/action/entity/date/result-filtered system audit records, including authentication and security signals, with before/after diffs and CSV export. Failed/blocked entries are visually distinguished and explicitly described as signals rather than confirmed breaches. Its in-memory query cache is bounded to 20 entries with a 15-second TTL; Refresh clears the cache and reloads the current query.
- Category/subcategory/color, special-offer, and review controls are shown only when the current Admin has the matching action permission. Special-offer and review data fetching also checks read/list permission. These UI checks improve usability but do not replace backend authorization.
- The Journal Entries page offers generic reversal only for `MANUAL_JOURNAL` entries and requires a reason. Source-backed journal entries must be corrected through their originating business workflow.
- `/accounting-approvals` lists pending accounting actions for users with `accounting:approval_read`; a reviewer with `accounting:approval_review` can approve or reject with a reason. The backend blocks self-review, and the UI presents the request as pending until a distinct active Admin decides it. Internal approval does not represent CA or statutory approval.
- Accounting Approvals also lists open manufacturer/distributor NPR accounting documents and their recent adjustment history. Users with `accounting:journal_create` can request a signed increase/decrease, split the balancing amount across one or more compatible GL accounts, and provide reason/evidence. The UI previews the new total and remaining balance; a second Admin approves before the backend updates the document and posts its balanced journal. This is not a cash settlement.
- In Expense Management, paid-expense and manual Other Income submissions show as pending until independent Admin approval. Treasury and GL values do not change on submission; the approval page shows the submitted details and result, and rejected requests can be resubmitted as new requests.
- `/product-analytics` is a separate permission-guarded Sales & Orders page (`product:sales_analytics_read`). It follows the admin portal's compact light analytics layout with a shared period/date control, Overview first, and underlined tabs; only the active Overview, Charts & comparisons, Products & returns, Sales by location, or Product timeline panel mounts. The Overview combines four summary cards with the five leading products from a separate product-list request. Admins can choose vertical bar diagrams or pie charts for product, location, and distributor comparisons; one shared measure selector switches between quantity, revenue, and estimated gross profit, and the same records are not rendered in both chart types at once. The Sales by location panel has its own product selector, defaults to all products unless reached with a selected product, and reports distinct customers and orders for each province/district. Product Timeline has an in-panel product selector and loads the selected product's daily or monthly sales and completed-return history. Chart results are bounded to leading records; detailed product lists are separately paginated, and timeline details load only after selecting a product. Revenue uses order-item price snapshots and excludes delivery; estimated gross profit subtracts recorded historical item COGS and completed refunds but excludes delivery and operating expenses. Reports flag missing cost data. Completed refunds are shown by refund-completion date, while sale location comes from the order's province/district snapshot.
- `/discount-analytics` is a separate `product:sales_analytics_read` Admin page for total and classified discount reporting. It supports all time, today, week, month, year, and custom dates (up to 366 days), with shared filters for discount category, province, district, distributor, and customer. Overview tables break totals down by category, location, distributor, and product; customer rows drill into paginated order history with item- and order-level discounts. Discount categories include product-setting, place-wise, loyalty, marketing card/voucher, combo bundle, admin order, and legacy/unclassified reductions. Reports use historical order price/reward snapshots, exclude canceled orders, and disclose that unrecorded free-shipping savings and missing historical original prices cannot be reconstructed.
- `/ncm-deliveries` and `/self-deliveries` are distinct compact paginated tables with Kathmandu-local today/week/month/year/all/custom filters. They show only summary fields until a row is opened; NCM detail lazily loads event, return/exchange, financial-settlement, and customer data, while self-delivery detail loads the explicit assignment, distributor location/quality rating, customer order, and return/exchange history. NCM COD receivables link to the dedicated NCM settlement workflow, which requires bank evidence and the actual deposit; they are not recorded through the generic customer-receipt form. Self-delivery excludes direct distributor phone/walk-in orders and NCM-linked assignments.
- In Admin Returns Management, approving an NCM customer return does not create an NCM waybill. Admin chooses the refund payer per return and can adjust the system-calculated refund before inspection accounting/payment begins. Admin-funded refunds use the company payable workflow. NCM-funded completion requires successful pickup-leg carrier status and creates a return credit that Admin can select in a later actual NCM COD remittance; the offset is separately visible from COD and exact carrier fees, and remains available if unused. Pickup-COD variances remain accounted to NCM receivable/suspense controls; drop-off COD is not used for this calculation. **Reconcile latest NCM status** polls both legs and retries exact carrier-charge lookup; if exact charge is unavailable, the UI says unresolved and no estimate is accrued. This action does not complete distributor inspection or inventory receipt. After NCM's warehouse-arrival milestone, the assigned distributor is notified and inspects/restocks from its dashboard; Admin then finalizes the return without duplicating inventory receipt. Exchange COD/payment behavior remains separate from customer returns.
- Admin Returns Management and Exchange Requests expose evidence-noted retry and safe close controls for unfulfilled cases. Exchange Requests can convert an inspected exchange to a return/refund; verified exchange cash is netted into the customer/distributor settlement. For NCM exchanges, Admin approval is distinct from booking: the assigned distributor creates the return/replacement waybills with package details, while Admin reconciles carrier status. The distributor receives approval/return-arrival notifications and inspects returned goods. Good units return to hub inventory and damaged units are quarantined with discrepancies.
- NCM order, branch/rate, staff/customer, label/comment, and support-ticket tools are split into focused tabs on `/ncm-tools`; `/ncm-deliveries` includes a bulk COD settlement manager where Admin filters delivered records by date range, selects up to 100 eligible waybills, creates an NCM ticket, and confirms one actual aggregate deposit. Each selected waybill remains separately identified in the settlement batch; delivery COD and exchange COD may be combined, but stock-transfer freight is excluded. Bank and account-holder fields accept text only, and the account number accepts digits only; the backend applies the same checks before sending the request to NCM. When NCM rejects a COD ticket with HTTP 4xx, its safe field-level error detail is shown without echoing the submitted bank values. The UI requires a variance category and explanation when NCM's amount differs; shortfalls remain open as COD receivables and overpayments as payable suspense until explicitly resolved. Admin can record partial/full shortfall collections, refund overpayments, or apply overpayments to open COD receivables, with a required reference and explanation; the activity retains its amount, journal, treasury movement when applicable, and remaining variance. No variance is silently written off. NCM support lists active and closed tickets from the local database without a carrier request; support and COD tickets are indexed using the scalar `ticket` ID in NCM's create response. Fetching a ticket by ID loads its latest details and records a local summary. Older tickets can be added to the local index by fetching them once by ID. Webhook callbacks are handled by the backend rather than an admin URL control. The supplied carrier docs provide no full date-range NCM order listing or payable/receivable ledger, so the UI does not claim to reconcile carrier-only orders or a complete external financial ledger.
- In the NCM batch history, an Admin with `finance:payable_settle` can open **Correct** on a batch and must distinguish an unexecuted remittance from returned funds, provide the external evidence reference and reason, then confirm. The backend reverses all linked journals, cash movements, subledger allocations, and batch-only fee/suspense documents; restores delivery settlement states; and leaves a `REVERSED` batch and audit trail. Legacy batches missing the original delivery state are not automatically corrected.
- Accounting approval review shows the full submitted request details and any evidence URLs or references inside the review dialog for both approval and rejection. NCM COD remittance confirmation requires uploaded bank evidence, a bank reference, and the actual deposit; these details, including the evidence URL, remain on the maker-checker approval request for the independent checker to execute. Variance collection/refund/offset are also submitted for approval; neither the Treasury balance nor the settlement/subledger state changes until an independent Admin approves.
- an authenticated visit to `/` redirects to `/orders`; unmatched admin paths render a 404 page with a return-to-orders link
- Admin Order Management can print a tabular report for the active Admin-created-orders or website-order monitor scope. The report loads every page matching the active status/search filters, then supports inclusive date range, minimum/maximum order amount, and delivery-status filters before printing or saving as PDF.
- `/marketing-cards` guides admins through a three-step setup: configure a campaign and offers, generate and print a card batch, then distribute cards. Campaign dates and optional promo media are grouped under collapsed advanced settings; offer reward validity is configured separately as an optional number of days from each customer's claim. Campaign end, physical card expiry, and claimed reward expiry are independent. Promo uploads are limited to JPEG, PNG, WebP, MP4, or WebM, with backend content validation. Own Store public, partner, and custom-organization assignments use the configured per-account scan cap (default one), plus the existing weekly and organization caps; these cards do not require a delivered order. Distributor stock is separate: an attached Own Store card is bound to the corresponding order, and only that order's customer can scan and claim it after delivery. Distributor-issued cards bypass scan caps, so separate cards attached to multiple delivered orders can each yield one customer claim. Customer-order card attachment and delivery handoff validate distributor ownership against the order's `OrderAssignment`, including automatically allocated orders that do not store a direct `Order.distributorId`. If an attached order card's campaign ends or the card expires before fulfillment, the distributor portal releases it, attempts to attach an available card from an active, unexpired campaign, and blocks fulfillment until a valid replacement is attached. The marketing-partner card list also provides an `Expired` category that automatically includes cards whose campaign status is expired, campaign end date has passed, or card expiry date has passed, without changing their physical inventory status.
- Marketing partner overview/approval UI is isolated in a reusable component. Partner rows link to `/marketing-partners/:partnerId`, a separate detail page with current/expired campaign filters and campaign, distributor, scan-location, and distribution-location tables. The page requests its partner-scoped aggregate payload from a dedicated API module; analytics access is guarded by `marketing_card:analytics_read`. Admin-created partner credentials are removed; public partner signup and admin approval remain.
- integrates `react-toastify` for action feedback
- Tax Compliance displays physical, electronic, and no-bill choices separately from issuance status. Pending/failed e-bill operations and return/exchange reversals remain visible for audit; VAT reports include taxable sales across all media and show provider-state breakdowns. No IRD submission is made until a provider integration is configured.
- `/gift-promotions` provides gift catalog/rule management, Admin supplier purchases and costed stock lots, VAT review, optional lot expiry, landed-cost allocation, Treasury payment/payable display, evidence-backed write-offs, distributor custody dispatch and good/damaged/missing receipt counts, gift-order exceptions, and an Admin-editable **Scheduled rewards** tab. Scheduled rewards support minimum-spend, specific-product/quantity, or loyalty-tier triggers; guaranteed or per-checkout chance outcomes; editable terms; active windows; award caps; and one-time digital voucher-code import. Codes are encrypted at rest and never returned to Admin APIs. Winning rewards appear in the customer's Profile only after the complete checkout group is delivered and paid. Physical gift inventory remains a separate workflow. Third-party code revocation requires provider support.
- `/returns` includes customer RMA review and complete NCM audit details for returns and exchanges: original/return/replacement waybill IDs, leg statuses, pickup/delivery timestamps, package details, carrier charges and payer, submission errors, attempt request/response payloads, timestamps, and event timelines. NCM carrier charges shown as payable are exact order-detail `delivery_charge` values; unresolved fees stay visibly pending, and shipping-rate quotes/configured estimates are never accrued. Admin reconciliation can retry exact-charge lookup after a return/exchange completes. It also exposes verified timeout reconciliation, inspection/refund milestones, supplier-return tools, and Admin review of distributor-submitted NCM exchange downgrade-refund evidence. Admin customer-return creation accepts an order ID or public order reference, fetches the delivered order's returnable variants, and requires choosing the exact item when an order contains multiple variants; quantities already returned are excluded. Admin sets an exchange charge per request (zero is valid), and the signed net of the item price difference and charge determines collection versus refund. For an NCM exchange with a positive net settlement, Admin enters replacement-waybill COD up to that amount; any remainder is waived. The submitted amount is verified against the replacement label and drives exchange GL postings and the NCM settlement receivable. Exchanges record original-invoice reversal and replacement-invoice/issue status; no provider request is submitted until an IRD integration is configured. Supplier debit-note entry captures a stable vendor reference, original invoice reference, explicit invoice-supported VAT reversal, settlement type and, for cash refunds, the receiving mapped Treasury account; the reasoned request requires independent Admin approval before inventory or accounting changes occur, and posted journal/document/cash references appear only after approval.
- The customer storefront includes a persisted light/dark theme toggle. Admin configures separate light-theme and dark-theme logos; the matching logo is used in the header, footer, and browser icon, while legacy logo data remains a fallback. Product detail color and size selectors keep selected and sold-out variants readable in dark mode.
- VAT filing, payment, and amendment actions from `/tax` enter the accounting approval queue; the Admin page reports submission as pending, not as an IRD filing or completed cash movement. The statutory submission and appropriate Finance/CA validation remain external.
- `/tax` distinguishes `UNREGISTERED`, `PAN_ONLY`, and `VAT_REGISTERED`, and does not preselect a new VAT rate. Missing registration history displays as `UNREGISTERED`; this is a fail-closed operational default, not a legal determination. Unregistered sales are internal-only records, and statutory paper-bill issuance is blocked. VAT calculation requires explicit effective registration and rate records. The sales invoice table shows online and hub sales with the assigned hub, taxable base, effective VAT rate, VAT amount, gross total, physical bill number, and issue status; the date-filtered report includes online invoice status even when no assignment has a bill record. Manufacturer production quotes also leave VAT rate blank and require an explicit positive rate and invoice reference when VAT applies. Distributor service-fee rate cards default to zero and warn that the screen does not verify invoice evidence or approve input VAT.
- Distributor `/distributor/paper-bills` lists physical PAN/VAT ranges assigned by Admin. New allocations remain pending until the distributor confirms physical receipt; only accepted active ranges can validate bill numbers during packing. The acceptance action is scoped to the authenticated distributor and audit-recorded.
- `/accounting-health` compares the source-scoped NCM/distributor party-document balances against GL controls 1170, 1190, 2180, and 2190, alongside the existing legacy AR/AP and treasury checks. A match for these source types does not imply full historical coverage.
- the exchange panel supports admin-created cases, replacement-stock tracking, charge allocation, Admin NCM reconciliation and exception handling, NCM upgrade COD verification on replacement labels, Admin verification/rejection of screenshot-backed distributor refunds for NCM exchange downgrades, and source-linked history for dedicated Admin refund payouts
- `/distributor/deliveries` (Self-Delivery Management) loads assigned delivery orders and delivery logistics only. Online order pick/pack scans are required before the final packing checklist; only the order's expected SKU variants and remaining quantities are accepted. Self-delivery net collections/refunds and delivery confirmation remain in this workflow; direct store sales and checkout are unchanged.
- `/distributor/exchanges` loads customer return requests, exchange requests, and damage claims only; it does not display assigned delivery orders or logistics. Approved customer returns, NCM returns after confirmed warehouse receipt, and exchange returns use request-bound scans; the selected good/damaged condition is retained per scan and must match submitted inspection quantities. Scans only record verification progress: existing confirmation actions remain responsible for inventory, refund, and accounting changes. Replacement-item scan panels show the approved product, size/color, and required quantity; each replacement unit must be scanned before distributor dispatch or NCM exchange submission. Distributor settlement displays and evidence amounts honor an Admin-approved exchange amount override. Accidental scans can be voided. QR values identify a product variant, not a unique garment. NCM return cards show the original and return waybill IDs, pickup status, carrier charge, submission error, attempt history, and persisted carrier status history. NCM exchange cards show both waybill IDs, leg statuses, package details, submission error, attempt history, and persisted status history for both return and replacement legs. Good returned units are restocked to the distributor hub and damaged units are quarantined with discrepancies. NCM downgrade distributors submit exact refund evidence; positive net NCM exchange amounts use the approved replacement COD.
- `/distributor-applications` separates regular distributor sign-up applications from manufacturer requests for distributor access; manufacturer requests are listed from `/api/admin/distributor-applications` and approved or rejected through its review endpoint
- Manufacturer request rows expose the existing pickup contact, pickup address, NCM branch, and active manufacturer province/district locations for review. Approval provisions those business and pickup details in the distributor profile; distributors can later edit their copied business/contact/location and pickup details from the Distributor workspace's Pickup Profile page.
- Distributor sign-up uses the manufacturer registration fields for business/contact credentials, province/district, NCM branch and covered area, address, pickup/return details, and contract dates. Admins can edit those stored registration details from each application row; service-district coverage remains editable separately.
- `/distributors` is a searchable, server-paginated directory; searches require at least two characters and results are fetched only after submit. Rows include contact/location, account status, assignment count, and latest assignment. “View details” opens `/distributors/:distributorId`, a dedicated page with independent Profile, Stock request access, Hub sales, Finance, Inventory, Damage/loss claims, Stock transfers, Orders & delivery, Returns, Exchanges, and Login history sections. Admins with `transfer:admin_review` can allow specific manufacturers and/or Admin Hub for that distributor; no source is allowed by default. Hub sales are paginated and show customer contact/address, sale items and serialized unit codes, distributor-reported in-store tender, VAT bill issue status/number/amount, and linked return VAT reversals/credit-note references, plus each linked return or exchange with product/replacement details, inspected defective-piece count, refund/settlement, and workflow/NCM history. Each section loads only when selected and uses focused APIs.
- Distributor Direct Hub Orders shows the bill medium, statutory issue state, bill number, VAT amount, and return credit-note details per sale. In-store tender is recorded from the distributor's report without separate cash evidence and is not included in online COD reconciliation. Electronic bill status remains pending until provider acknowledgement; the portal does not claim an e-bill was issued before that acknowledgement.
- Distributor Inventory summarizes current on-hand, available, and defective pieces. The defective total counts stock in active, platform-owned distributor `DAMAGED` locations; it is not a cumulative count of return/exchange inspections and excludes items still awaiting inspection in return holds.
- Distributor Inventory allows users with `distributor:admin_stock_return` to submit and review stock-return requests, record partial/full carrier handovers, enter warehouse receipt counts, and record a separate quantity-reconciled inspection with condition evidence and proposed disposition routes. Only explicitly restock-reviewed good units can be released from return quarantine to sellable Admin Hub inventory; other dispositions remain quarantined. Admins can append investigation notes and HTTP(S) evidence to open return discrepancies; the UI keeps the case unresolved and makes no responsibility or accounting decision. Layer COGS is traceability only; impairment and final accounting disposition are not implemented.
- The same Inventory section supports Admin review of distributor cycle counts, scheduling and confirming damaged-goods pickups, and creating a distributor hub store sale. Cycle-count approval posts an auditable stock adjustment only if on-hand stock has not changed since the count; stale counts require a fresh count. Damaged-goods pickup scheduling reserves the stated quantity, and confirmation records actual handover into return quarantine; uncollected quantities remain with the distributor and can be rescheduled. For Admin-created store sales, the distributor collects from the walk-in customer; recording tender evidence is optional, while the company receivable and distributor compensation follow the sale accounting flow.
- In the distributor replenishment receipt modal, accepted good, damaged, missing, and put-away quantities are entered separately. Put-away is bounded by accepted good units and defaults to the full accepted quantity; confirming put-away records receipt-line evidence and does not add another inventory movement.
- The Admin stock-transfer detail view lists distributor receipt records. An eligible original receipt can be corrected with a reason, optional HTTP(S) evidence URL, and exact corrected good/damaged/missing/put-away quantities. The UI submits an idempotency key and reloads the transfer after success; it does not edit the original receipt row directly.
- Admin Inventory Ledger Audit provides a bounded, read-only catalog projection comparison against available platform-owned stock at active distributor locations. It shows product-total and configured variant differences page by page; if its 10,000-balance-row cap is reached, it marks that page incomplete rather than treating it as matched. It does not adjust stock, verify physical counts, or claim to reconcile factory legacy inventory.
- The same audit page compares paginated legacy `ManufacturerInventory` on-hand quantities with matching factory-location ledger balances. It flags legacy aggregate/variant inconsistencies, non-platform or inactive factory balances, and scan truncation. It intentionally does not compare reservation counters, identify ledger-only rows, or perform stock repairs.
- Admin settlement request history shows the saved cash/set-off allocation per accounting document and source, including snapshots retained after the underlying documents are closed. Cash and offsets are applied to that plan rather than an implicit cross-source FIFO.
- The distributor detail Damage/loss claims tab lists eligible discrepancies and decision history. Admins with stock-return review permission can record rejection or non-financial resolution; company compensation also requires payable-settlement permission, and distributor liability requires receivable-collection permission. Financial decisions require evidence and create separate payable/receivable documents; no automatic earnings or deposit offset is performed.
- The distributor detail page (`/distributors/:distributorId`) is the single Admin UI for distributor rate configuration. Its Profile section edits contact/address/pickup fields through the existing audited profile endpoint and provides the approved general rate-card editor for delivery/return charges, the separate per-successful-NCM-delivery transfer fee, commission basis/rate, and VAT. Commission basis is net product sales or gross profit (net sales less delivered-unit COGS, excluding operating overhead). The duplicate rate-card editor was removed from Distributor Management. The NCM transfer fee is shown separately in the distributor finance summary and itemized ledger. A separate admin editor configures additive monthly completed-delivery bonus tiers; per-delivery incentives are disabled for new earnings. Linked manufacturer accounts are shown separately with a link to `/manufacturers/:manufacturerId`; their operational records are not merged.
- Inventory shows on-hand/reserved/available quantities plus total retail/cost estimates based on current product prices, labelled as estimates rather than historical cost-layer valuation. Finance separates balances from paginated transaction and settlement-request histories, exposes monthly target progress and itemized settlement snapshots, and shows delivery units with their locked per-unit rates. Delivery history displays assignment status, self-delivery/NCM type, COD, and recent delivery events.
- `/manufacturers` retains the existing searchable directory and opens `/manufacturers/:manufacturerId` for dedicated manufacturer details. Profile, factory ledger inventory, production, distributor transfers, finance, accounting transactions, and payable requests are separate permission-filtered sections; history is paginated and loaded per section. Registration and profile editing capture the manufacturer's PAN/VAT type and 9-digit tax ID alongside business/contact/pickup and contract-date fields, synchronize linked login email changes, and leave contract/account status controls to their existing workflow.
- Distributor Management includes a Service-area coverage tab for assigning active distributors province/district coverage. Allocation prefers stocked exact-district hubs, then stocked same-province hubs, then review-ranked nationwide hubs. The customer Orders page lets customers rate the assigned hub after delivery; order allocation still requires every ordered variant and quantity to be available in distributor-ledger stock.
- Distributor Hub Orders retains delivery-queued, courier-booked, and delivered assignments so the distributor can open their details, including saved packaging specifications. Order detail shows the variant SKU code and exact QR unit codes linked to each item's inventory-unit IDs, rather than product UUIDs, other units sharing its SKU, or exchange replacements; the API rejects a linked unit whose inventory SKU differs from the order item. After queue handoff or carrier booking, the assignment detail is view-only and backend status updates reject fulfillment edits. Its tabular order report includes all pages matching the active tab and search, with date-range, amount, and delivery-status filters before printing or saving as PDF.

## 4. Manufacturer and Distributor Portal (`manufacturer/`)

The `manufacturer/` app serves separate manufacturer and distributor workspaces,
selected through `activeWorkspace` and protected by backend role permissions.
Factory production and replenishment stay in the manufacturer workspace; hub
inventory, direct hub sales, customer-order fulfillment, gift stock, and
marketing-card stock are distributor-only. Customer loyalty, marketing-card,
and letter links/actions follow the public platform feature configuration.
New database seeds leave these optional features disabled until an admin enables
them; core production, transfer, ordering, and delivery actions remain available.
Turning a flag off does not delete loyalty or personalized-letter history. Its route list includes:

The shared top navigation includes a notification bell for Manufacturer,
Distributor, and Driver workspaces. It displays the current workspace's unread
count and loads newest-first batches of ten on scroll; clicking an item marks it
read, and the menu can mark all unread notifications in the active workspace as
read. Switching workspaces clears and reloads the inbox so notifications remain
separated by account and active role. Drivers receive manifest assignment
notifications. Distributor order-assignment notifications link to assignment
details, with order-ID links from older notifications resolved only within the
active distributor's assignments. Distributor Finance calculates the displayed
net position as company receivables minus payables, matching the gross balances
shown on the same card. Marketing Partners use the separate header bell in their portal.
The account avatar menu is aligned at the top-right with the bell immediately
to its left. Manufacturer and Distributor users can update the account image,
open Pickup setup, switch between available workspaces, request Distributor
access when eligible, or log out from this menu.
Distributor order details use a compact, responsive fulfillment progress bar;
post-handoff statuses continue through delivery progress, and read-only orders
do not show disabled workflow actions.

| Route | Purpose |
| --- | --- |
| `/` | Dashboard |
| `/orders` | Assigned customer-order queue (distributor workspace only) |
| `/orders/:id` | Distributor customer-order fulfillment workflow, including explicitly linked sold unit codes in order item details (unlinked codes are not guessed from scan order) |
| `/distributor/deliveries` | Assigned self-delivery tracking, dispatch/confirmation, parcel slip printing, and order pick/pack QR scanning |
| `/distributor/exchanges` | Distributor-routed customer returns and exchanges, inspection scans, refund evidence, replacement tracking, and damage claims; sold unit codes remain hidden from distributor return-request details |
| `/distributor/logistics` | Delivery manifest management, reviewable deterministic route-order proposals, route dispatch, POD capture, COD verification, and authenticated private evidence retrieval |
| `/distributor/peer-transfers` | Peer-distributor stock requests, approvals, dispatch, receipt, discrepancy evidence, disputes, cancellation, and custody history |
| `/distributor/operations` | Distributor-scoped reconciliation history with category, severity, lifecycle, and date filters; bounded pagination; finding age and safe workflow links; manual runs with source-coverage status; acknowledgement without source-record mutation |
| `/driver` | Mobile-first assigned manifest and stop workflow, canonical POD/COD completion, saved-address navigation, and authenticated private evidence retrieval; available only in the restricted DRIVER workspace |
| `/ncm` | NCM booking/tracking and parcel slip printing |
| `/direct-orders` | Retail distributor direct hub orders for platform-owned stock at admin catalog prices; the product picker is removed in favor of a prominent camera QR scanner, with manual eight-character unit-code/QR, barcode, and SKU entry retained; each successful camera scan adds one unit and closes the scanner so the bill can be reviewed; serialized units stay attached to the order and are de-duplicated, and the backend verifies each scanned code still matches its exact serialized unit before consuming stock; inspected-good returned/exchanged units can be scanned and resold using their original unit code, while damaged units are blocked with a clear damaged-item message; quantity increases on serialized lines require another unique unit code, and quantities can be reduced or lines removed; walk-in lines may opt into the Admin-configured product discount individually, while manual discounts and phone-order discount selection stay disabled; accepted discounted prices are reflected in the customer receipt, pricing snapshot, tender, sales/VAT accounting, and counter-sale commission; walk-in sales require full cash/QR/card tender (with QR/card reference) and an explicit customer bill choice, validating physical bill numbers against the distributor's active accepted range; phone-order self-delivery requires a physical, electronic, or no-statutory-bill choice before delivery accounting posts; electronic e-bills remain pending IRD acknowledgement until confirmed; walk-in sales print a shop-payment receipt and show Kathmandu-local shop-reported daily totals without treating them as company remittances |
| `/production` | Manufacturer production QA and inventory operations; after Admin accepts completed production, manufacturers can print one QR label per accepted good unit, with product title, size, and color |
| `/inventory` | Distributor ledger-backed hub stock (distributor workspace only) |
| `/distributor/demand` | Admin-authorized manufacturer/Admin Hub stock requests, inbound carrier/local transfer tracking, and receipt QA |
| `/pickup-profile` | NCM pickup settings |
| `/performance` | Production/performance metrics |
| `/finance` | Manufacturer finance data; distributor delivery earnings plus COD receivable, remittance evidence/status, and separate refund payable |
| `/customer-loyalty` | Distributor customer loyalty and promotion view |
| `/gift-inventory` | Distributor gift-stock acceptance/rejection with counted received quantity and available/reserved counts |
| `/marketing-cards` | Distributor card receipt and processing |

Dealer accounts and B2B wholesale quotations/orders are not available in the
distributor portal. The operations page obtains the distributor identity from
authenticated backend context. It displays bounded stock-transfer, inventory-discrepancy,
missing-POD, and stale/conflicted-offline findings with source coverage and run
status. Acknowledgement changes only the audit trail; it does not resolve a
discrepancy or mutate inventory, delivery, or accounting records. The page
does not reconcile COD-settlement, general-ledger, or inventory-wide
ledger/balance comparisons.

Logistics users can preview a route-order proposal for an undispatched manifest,
review its ordered stops and any stops without routable coordinates, then apply
or decline it. Until a documented routing provider is selected and configured,
the proposal is marked `DETERMINISTIC_FALLBACK` and uses the existing
priority/time-window/district/city ordering; it omits distance, duration,
traffic, and ETA fields. The displayed current order is unchanged until the user
applies the proposal.

The driver screen stores assigned-manifest snapshots and unsent POD drafts in
account-scoped IndexedDB, including photo/signature evidence as blobs. It stores
neither access tokens, OTP values, private evidence URLs, nor COD amounts.
Cached data is local to the browser and is not encrypted by the application;
use a device/browser profile controlled by the driver and clear local data on
shared devices. Confirmed local drafts are removed after 30 days; unresolved
drafts remain until explicitly removed. Local records are not server delivery
records. A connection is required to verify COD or finalize COD collection;
queued COD outcomes are not synchronized as completed deliveries. Other queued
outcomes sync only through the assigned-driver route and canonical POD service.
Uncertain requests require an authoritative manifest refresh and explicit
reconciliation before retry. The service worker caches only the app shell and
static assets, never API responses; this is not full offline synchronization.
POD photo and signature evidence may accompany delivered, partial, or failed
outcomes; delivered outcomes still require evidence.

Admin users with `access:driver_users_manage` can open `/access-control/drivers`
to link an existing active unlinked driver to restricted DRIVER login access.
The screen does not generate or expose a password; drivers use the existing
Forgot password flow to set one. Password recovery uses random per-challenge
codes, but account provisioning remains disabled outside development and test
until HTTPS SMS delivery, shared rate limiting, staging verification, and an
operational recovery procedure have been verified.

These hub pages are gated to `activeWorkspace === "DISTRIBUTOR"`; they are not manufacturer features. Distributor order packing displays the assigned catalog gift and requires an explicit inclusion check before the packing transition is accepted. It also records whether the customer requested a physical bill and, when requested, the number attached to the parcel; walk-in sales record this choice at sale creation, and the backend resolves PAN/VAT document type from the company's tax registration and validates the number against the active allocation. Delivery handoff remains blocked without the bill choice for phone orders. Gift delivery status follows the authoritative NCM webhook rather than a frontend-only success action. Historical manufacturer gift/card/order records remain available in storage but new hub activity uses distributor ownership and backend authorization.
The exchange panel retains the original physical bill for equal-value exchanges; if the customer requested a bill and an exchange changes the value, it requires the distributor to enter a new number from the active allocation before dispatching the replacement.

Hub Inventory lists each stocked SKU with on-hand, reserved, available, and
damaged quantities grouped under one product row; product-level quantities are
the sum of its variants. Expanding a product shows its size/color SKUs, and each
SKU's details show current counts and the authenticated hub's paginated
inventory movement history. Existing SKU-oriented inventory consumers retain
the default API response; Hub Inventory requests product grouping explicitly.
Cycle counts compare physical counts to on-hand quantities (including reserved
units) and record variances only; they do not adjust stock, determine
responsibility, or post accounting entries. Unknown/stale SKU IDs are rejected,
so refresh the inventory list before recording a count.

Distributor self-delivery and NCM order lists allow selecting orders for a shared compact 80 mm thermal parcel slip. The slip includes recipient and sender contact/location, order and carrier references where available, item variants, quantities, unit and line prices, assigned gifts, totals, and the amount to collect. Print slips separately from dispatch or NCM booking; attach each printed slip to the outside of its parcel. The browser print dialog should use the printer's 80 mm roll setting.

The distributor Finance dashboard keeps distributor receivables distinct from delivery-service earnings: COD collections and direct-sale receivables from counter and delivered phone orders, pending remittance, verified refund payable, and eligibility for an Admin-approved offset are shown separately. Earnings include delivery compensation, per-product stock-transfer compensation for successfully delivered units across delivery channels, and a separate net hub counter-sale summary; itemized transactions and settlement breakdowns display hub-sale compensation and return reversals. Monetary values use decimal-string helpers, and VAT labels use API-provided rate metadata rather than a hardcoded percentage. The cash panel spans the dashboard width rather than being squeezed into the earnings summary grid. Distributors submit remittances against verified COD collections or open direct-sale receivables with a bank/wallet reference and proof; Admin verification posts the receipt. Admins can explicitly approve a partial or full offset in distributor detail after reviewing refund evidence; the UI presents the available cap and offset history. Self-delivery QA requires a JPG/PNG photo of returned goods and an explicit choice of refund payer. Distributor-funded refunds show the currently approved amount; an adjustment request is reviewed by Admin before the distributor can pay and submit receipt evidence. Admin verifies the exact-amount payment evidence before the distributor reimbursement becomes payable. For hub sales, the Admin profile includes a 0–365-day return window (default 7, with 0 disabling returns); each sale snapshots its window, and the physical return must reach the hub by the recorded deadline. Accepting a hub return credits the distributor receivable and reverses the sale's remaining distributor compensation in full; the distributor refunds the customer without a separate company reimbursement. Delivery/refund money flows are not browser-cached because stale financial balances could permit invalid submissions.

Self-Delivery Management lets the distributor choose delivered quantities before confirming each attempt. For unpaid COD, the UI requests the attempt's exact collection amount and OTP (or explicit collection confirmation when SMS is disabled), then locks the quantity selection until submission. The backend still revalidates the quantities and amount and binds an OTP challenge to the selected items. Each attempt can be replayed idempotently; partial attempts leave remaining units available for a later trip. Admin distributor Finance includes a read-only earning reconciliation report for missing completed-delivery and attempt earnings, snapshot/component drift, payable-document mismatches, and invalid journals; it does not edit posted earnings.

The Admin distributor profile's general rate card separates self-delivery/phone-order compensation, per-unit stock-transfer compensation (additional across all successful delivery channels), and hub counter-sale compensation. Rate changes create immutable approved versions; portal earnings are snapshots, and accepted hub-sale returns reverse the sale's remaining counter-sale and stock-transfer payables in full.

The public `GET /api/features` response reads company contact values from the Admin-editable `StorefrontContentConfig`. The initial email and phone are inserted by the backend seed only when the default configuration row is first created, so later seed runs preserve Admin edits. The Manufacturer/Distributor portal displays those values on parcel slips; blank values are omitted. The same content configuration includes an Admin-editable store name used throughout the customer storefront only; it does not change Admin, Manufacturer, Distributor, or Marketing portal branding.

The distributor demand screen loads the factory catalog separately from inbound
transfer history so a history API error does not hide requestable stock. Its
factory selector lists only active factories with unreserved ledger quantities
for active SKUs on published products; each factory's returned `stock` array is
the SKU variant list used to compose a request. A successfully loaded empty
selector means there is no eligible factory stock in that catalog response,
not that a request can be submitted against legacy-only inventory; catalog
authorization or loading failures are shown separately.
The stock-request composer groups these variants by product, displays the
product image and available size/color stock, and supports searching products.
Distributors can set each selected variant's quantity by typing it directly or
using the increment/decrement controls. Submitted quantities must be positive
whole numbers and cannot exceed the displayed unreserved factory stock.

## 5. Marketing Portal (`marketing/`)

The marketing portal is built around a protected dashboard layout and includes the following paths:

| Route | Purpose |
| --- | --- |
| `/login` | Partner login |
| `/signup` | Partner registration |
| `/dashboard` | Overview |
| `/campaigns` | Campaign list |
| `/campaigns/:id` | Campaign detail |
| `/cards` | Card inventory |
| `/cards/:id` | Card detail |
| `/redemptions` | Redemption processing |
| `/qr-validator` | QR validation |
| `/reports` | Campaign reporting |
| `/profile` | Partner profile |
| `/settings` | Settings |

This portal is clearly structured around the backend `marketing-cards` router and is meant to be partner-scoped rather than admin-scoped. QR validation distinguishes a genuine card from one flagged/rejected by a partner and displays the rejection state without offering redemption. The Dashboard timeframe filters scan, unique-customer, redemption, and gift counts. Reports supports all-time, today, week, month, year, and custom date ranges plus campaign, province, and district filters; campaign/offer and scan-location tables are aggregates and do not expose customer identities. Partner reports show redemption counts by offer type, not monetary discount totals, because partner-store QR redemption does not capture an order subtotal or applied amount.

## 6. Client-Side State and Flow

### Customer flow

1. Product catalog loads from the backend. Product cards and details display an assigned S/A/B tier as a neutral product classification; the detail page also presents Admin-entered pros/cons and lets customers compare tier, price, garment notes, and sizes against a published product in the exact same subcategory. Existing products without a tier remain unassigned.
2. `ShopContext` handles cart state and local storage fallback.
3. Customer registration and social-profile activation require explicit Terms & Conditions consent. The submitted version must still be current; the backend records the immutable terms snapshot, SHA-256 version, server timestamp, source, request IP, and user agent atomically with account creation/activation. Social-profile activation creates and links the customer's unified-auth account in the same transaction. An email captured on the original Admin order is locked; when that order has no email, the customer supplies one during activation. Existing code-verified social profiles left without a unified-auth account can use activation to repair the link. Customer Google login/registration uses Google Identity Services' authorization-code popup when `VITE_GOOGLE_CLIENT_ID`, backend `GOOGLE_CLIENT_ID`, and backend-only `GOOGLE_CLIENT_SECRET` are configured; the single authorization requests sign-in and available People API fields together. The Google disclosure links to the public Terms & Conditions and Privacy Policy pages, whose content is Admin-managed through the backend. Existing customers sign in directly; new customers with an available valid, unused Nepal phone number are registered and signed in automatically with the current Terms version recorded. If Google does not provide a valid phone, the form asks for it manually. If it is already registered, the form opens with the number prefilled and explains that it cannot be reused or linked; the customer can enter a different number or log in to the existing account. Google may not share phone or gender even when stored in account settings; missing gender defaults to `PREFER_NOT_TO_SAY`. The backend exchanges the one-time authorization code and reads profile details; no second Google authorization prompt is used and Google tokens are not stored. If an authenticated customer's profile has no valid phone, the storefront requires one before protected customer actions; the server enforces the same gate and saves the number to both account and customer profile. Registering a form account with an email already in use switches to login and prompts the customer to sign in.
4. Checkout uses backend order creation plus shipping/config lookup.
5. Customers scan a marketing card's QR directly without entering its card code. The live camera opens in a full-viewport scanner with an alignment frame and an accessible close control. The server validates the QR, campaign, card status, order delivery, and customer eligibility before consuming the card; the scan response does not disclose whether the card has a reward or its value. Configured campaign advertising appears in a full-screen interstitial after a successful scan and before the scratch/reveal flow. The customer must keep the loaded image visible or video playing for five visible seconds before the continue and partner-link actions appear; the ad cannot be dismissed with a close button or Escape. Only after the scratch interaction completes does the storefront request and display the reward result. Customer marketing-card scans report server-enforced Own Store quotas (five per campaign per calendar week, two per campaign/organization for the campaign lifetime, and the configured campaign lifetime cap per account) for public, partner, and custom-organization assignments. Distributor-issued Own Store cards are order-bound, available only to the customer on the delivered order, and exempt from scan caps; distinct cards from multiple orders can each be claimed once. Every physical card is consumable by one successful QR scan only; after scratching/reveal it cannot be scanned again by the same or another account. Eligible discount, voucher, and gift rewards can be claimed. Customer card lists show campaign end, card expiry, and the per-claim reward expiry separately; an existing reward remains visible/usable after campaign or card expiry until its own timestamp. Disabling marketing cards hides scanning and new claims but does not hide existing claims or block their checkout use. Storefront pages omit generic default brand and product filler when no custom copy or product details are configured.
6. Checkout retains its mutually exclusive reward selection and defaults to no reward. Rewards identify their ALL/S/A/B product tier; discounts apply only to matching-tier items, and card-gift entitlements remain pending until a checkout contains a matching-tier product. Loyalty perks, including free shipping and gifts, require at least one product in the configured tier. Physical gifts can be attached from Own Store card entitlements created after the customer scans and claims the card, or from the loyalty gift when the customer selects that reward. Loyalty gifts first try exact-value accepted stock held by distributors assigned to the checkout; if unavailable, the order is unaffected and the entitlement is retried on a later checkout after all shipments from the original checkout are packed. Gift catalog category is not a matching constraint. Order-value rules do not attach physical gifts.
7. `Orders` page presents order history in a table with order ID, product summary, order status, total, payment status, return/exchange amount, delivery date, and any physical gift assigned to that shipment. The View order details receipt shows each item's product/SKU code, order and delivery details, and return/exchange activity, evidence, and balances in a compact layout. Creation time and detailed return/exchange settlement descriptions remain in that receipt. The receipt also identifies the gift. One checkout group receives at most one physical gift, even when it ships from multiple distributors. Customer notifications report return/exchange approval or decline and confirmed NCM delivery, not return pickup/receipt or intermediate carrier progress.
8. Return/exchange requests await admin approval. Customers can submit and view them from storefront order details. Admin order details show requests from either requester and allow authorized Admins to create a per-order case or one combined request across selected delivered child orders in a multi-hub checkout; the backend links each hub case and retains separate logistics and accounting. Admin may override the customer return window, but cannot claim undelivered or already-claimed quantities. Admin-created returns require independent review rather than policy auto-approval. The Returns page identifies request origin in its customer-return and exchange panels. Supplier debit notes remain separate from customer returns/exchanges. The Admin panel identifies the original delivery handler. For NCM-delivered customer returns, Admin chooses customer doorstep pickup or customer drop-off at an NCM branch; approval creates a separate zero-COD waybill to the original distributor's configured receiving address. The new NCM order ID—not the delivered order ID—drives return tracking, distributor receipt, and inspection quantities, which flow through the linked stock-transfer receipt and inventory ledger. Known NCM booking rejections can be retried; ambiguous outcomes require Admin to confirm and record the created return-waybill ID before retry or processing. Refund approval and settlement remain separate Admin actions. Self-delivered returns are assigned to the original distributor. For NCM exchanges, the assigned distributor submits the return/replacement waybills with replacement package weight, description, and delivery instructions; Admin reconciles carrier status and customer settlement. The original distributor's configured pickup contact/address is used for the return leg and the replacement remains addressed to the customer. NCM-specific charge, attempt, and reconciliation controls are shown only on NCM cases; reconciliation warnings identify incomplete carrier history. Customers can see exchange progress, request origin, and recorded charges, including a replacement-verification hold when applicable. Admin order details show remaining eligible quantities across both returns and exchanges and support searching the active catalog for a different replacement product. Return and exchange claims are serialized together, so rejected requests release their quantity while open requests and completed exchanges/refunds remain visible against the purchased variant. A delivered exchange replacement becomes a separate eligible item under its replacement delivery window; the exchanged original stays claimed, and a successfully returned item cannot be requested again. Admin sees the marketing card's physical/reward status and a warning when a partner benefit was already provided. Customer return submission suspends the reward until rejection restores it or the return proceeds; a pending NCM delivery-return request also suspends it, and an NCM cancellation/rejection restores its prior state. Exchange keeps the original card/reward and requires no new card. Exchange selection shows replacement catalog prices and variant stock, an estimated price difference, and admin links to the posted journal/period. Exchange records include an original-invoice reversal and replacement-invoice/issue status. Admin sets an exchange charge per request, including zero; the signed net of item price difference and charge determines whether the customer pays or receives a refund. For a positive NCM net settlement, Admin configures replacement-waybill COD up to the net amount; the service verifies the changed label before reporting successful NCM submission. Any uncollected remainder is waived. NCM exchange creation uses two standard carrier orders and preserves saved waybill IDs when one leg is rejected. The Admin panel shows the carrier replacement verification state and prevents delivery completion until the replacement matches the approved plan. NCM net downgrades continue through the assigned distributor's evidence flow and must be verified before distributor submission or manual waybill registration; self-delivery collections/refunds continue through the distributor. Admin Exchange Requests now also expose evidence-backed recovery/inspection of an undelivered replacement, tracked dispatch of an inspected original item back to the customer, and separate delivery confirmation; verified unposted exchange cash is reversed through GL and party subledgers when that cancellation is confirmed.
9. Customer tracking follows the actual fulfillment route: NCM orders show carrier tracking, while distributor self-delivery uses the assigned distributor's status and dispatch/on-the-way/delivery timestamps. Completed self-delivery COD collections remain pending until cash collection verification; once verified, the order is shown as paid. Completed customer refund workflows show Refunded in order history.
10. Access tokens remain in page memory and are refreshed through the HttpOnly cookie-backed auth interceptor; the browser persists only a non-secret refresh expiry timestamp.

Customer marketing-card rewards use compact voucher tiles on the card page and at checkout. Tiles show discount/gift value, offer and terms, eligible product tier, campaign minimum/location conditions, and the reward's own expiry (or validity period). Checkout lays eligible discount vouchers out in a responsive selection grid, shows ineligible claimed discounts with the reason they cannot be used for this order, and displays claimed gift vouchers separately from discount choices.

### Admin flow

1. Admin logs in and receives a token.
2. `PermissionsProvider` resolves role permissions.
3. Shipping Rate Settings manage normal customer delivery tiers and four company-paid return/exchange settlement rates; the latter are snapshotted on approval and are not displayed as customer delivery charges.
4. Storefront Content Settings updates an uncapped list of announcement messages, the shared storefront header/footer logo, homepage carousel slides, and three policy/benefit cards, including image uploads, headings, and descriptions. Announcement messages are shown together in the existing scrolling marquee. Carousel destinations remain fixed while slide copy and images are editable; removing a custom slide image restores catalog-image fallback. Uploaded images are managed through the protected image-upload endpoint, and the storefront reloads this content from the public endpoint.
5. Route access is checked against the route-permission map.
6. Each module calls the backend APIs for product, order, accounting, or access-management actions.
7. Marketing Cards includes an Own Store Analytics tab with date, campaign, province, and district filters. It reports campaign and offer redemption totals and actual checkout discounts recorded in Own Store orders; it does not infer a currency amount for partner-store redemptions. Admin can set each Own Store offer's eligible product tier and edit rewards only before card batches/cards are generated; generated rewards remain immutable. The backend accepts percentage discounts only from above zero through 100%, and requires positive values for gift and cash vouchers so unusable offers cannot be issued.
8. The Marketing Cards page also lets Admins set, edit, or remove a preferred campaign for each product. A preferred campaign with active stock overrides its minimum-order and geographic targeting rules. Distributor order detail can attach or refresh a card before delivery handoff; campaign choice remains random among matching product preferences, while card serials are consumed in order. The Admin card tracker displays partner-rejection status and reason, and lets an authorized Admin clear an active rejection with a required resolution note. Reprinting retrieves the existing stable QR token without rotating it. Cards created before static reprinting was introduced require explicit confirmation before their unrecoverable legacy QR is replaced; future reprints then remain identical.
9. The Returns page displays the distributor assigned to each distributor-handled order, its fulfillment status, and return-received date alongside evidence; settling a verified distributor refund still requires selecting the company treasury payout account.
10. Customer return requests, processed customer returns, supplier returns, and customer exchanges use server-side pagination. Customer return workflow and refund/accounting history are separate selectable views so the same return is not displayed twice at once. Each record starts as a compact summary with its order/reference, status, date, and financial amount; opening the row reveals its operational details and existing actions. For NCM returns, Admin selects NCM or Admin as refund payer. Admin-funded returns require zero COD on both NCM labels and settle through the Admin refund payable. NCM-funded returns store both label COD values separately from the actual customer refund, display the variance, and require a successful NCM pickup status before completion. Before that pickup status, Admin can adjust the actual customer refund with a required reason; this never changes either NCM waybill. For an active exchange, Admin can adjust a booked NCM replacement COD after label verification or adjust a distributor self-delivery's signed settlement; both controls require a reason and are hidden after delivery or payment evidence. Exchange COD/payment behavior remains separate from customer returns.
11. Returns > Manufacturer Damage Claims is the Admin review/credit/physical-dispatch panel. Distributor Self-Delivery Management lists claims and allows submission only from eligible NCM return/exchange damaged discrepancies; the manufacturer dashboard captures the manufacturer's proposed resolution/evidence and per-SKU receipt counts. Received units enter its `DAMAGED` location. Short counts remain in transit with an open discrepancy and an Admin-visible `RECEIPT_EXCEPTION`; Admin records investigation notes/evidence for every shortage before the explicit write-off action moves missing units to `LOST`. That action posts no second COGS expense because the original damaged-return cost was recognized during inspection. Claim approval or receipt never authorizes sellable stock.

### Manufacturer flow

1. Manufacturer logs in to a dedicated portal.
2. The provider loads manufacturer context and verifies a valid token.
3. Orders, inventory, and pickup configuration are managed via manufacturer-specific pages.
4. The orders page shows a manufacturer-scoped queue of incoming customer returns with pickup state and NCM charge payer.
5. The production pre-check sends `fabricPassed`, `qualitySamplePassed`, and `colorShadeMatched` boolean fields; the API also accepts the prior UI field aliases for compatibility.
6. Admin creates each production order by selecting the manufacturer, product SKUs and quantities, fabric/GSM, target date, and batch plan. Admin can edit the order until the manufacturer passes its pre-production checklist; edits clear the quote and checks and require a new quote/approval. The manufacturer portal only shows assigned orders and lets the manufacturer submit per-piece pricing, order-level production expenses, VAT terms, and a note; the quote must be approved by Admin before the manufacturer can complete the pre-check and start production. A passed pre-check exposes Start Production; an in-production request exposes post-production QA and stock intake. The post-check submits one actual count per requested size/color variant using the backend checklist contract.
7. Distributor stock requests can be edited by the distributor, assigned manufacturer, or Admin until every manufacturer preparation check passes. Any edit clears preparation checks and approvals and returns the request to Admin review; requests are locked once checks pass or shipment activity begins.
   Manufacturer onboarding and Admin manufacturer registration require a PAN/VAT selection and a 9-digit number. Production screens show the supplier tax identity, gross estimated manufacturer payable, and potential input VAT receivable separately. VAT cannot be quoted by a PAN-only supplier. Admin acceptance posts inventory, gross manufacturer payable, and eligible input VAT atomically; input VAT requires a verified dated invoice, a VAT-registered manufacturer, and the buyer's effective VAT registration on that invoice date. Delivery freight is shown separately on stock-transfer screens and is not included in production batch charges. The Admin VAT reconciliation displays posted journal totals rather than recalculating credits from estimated COGS.
7. The manufacturer dashboard shows factory products/SKUs and available factory units separately from inspected production and damaged counts. Factory stock does not show as available to customers; that happens only after the distributor receives the transfer.
8. The manufacturer dashboard also lists distributor manufacturer-damage claims and lets the manufacturer submit a credit, replacement, repair, or consolidated physical-return proposal with notes/evidence. Admin review remains mandatory.
8. The **Distributor Demands** page only shows admin-approved distributor requests; its sidebar badge refreshes periodically and announces newly approved demands. Manufacturers must save passing checks for availability, quality, color, size, and packaging before delivery controls unlock. They can choose NCM or local freight, while a transfer between the same account's manufacturer/distributor profiles automatically uses direct own-store delivery with NPR 0 freight.

### Marketing partner flow

1. Partner signs in or signs up.
2. Protected routes ensure partner-only access.
3. Campaigns and cards are fetched from backend endpoints and manipulated through partner-specific views.

### Operational list and detail pattern

Operational queues use compact, responsive tables to show only identifiers, dates,
customer or counterparty, product summary, quantity/value, and current status.
Explicit row actions navigate to dedicated detail routes; state-changing actions
(such as accepting/rejecting an application or recording receipt QA) remain
deliberate and are not triggered just by opening a record. Breadcrumbs appear in
the storefront, admin, manufacturer/distributor, and marketing shells, with parent
links for navigating back to the relevant list. Admin-created and storefront
orders retain separate views, with print/selection controls preserved. Manufacturer
assignment and stock-transfer detail routes retain NCM milestones, preparation
checks, approval/reconciliation controls, and receipt inspection actions.
Marketing campaigns link to their existing detail route, while already table-based
card and redemption lists remain unchanged. Customer-facing order history is not
an operational queue and retains its dedicated tracking/detail experience.

## 7. UI-specific implementation details

- `react-toastify` is used for action messages and error feedback.
- `localStorage` is used for non-secret client state and some cart/wishlist state; access tokens are not persisted there.
- `axios` is configured with interceptors for backend auth flows.
- Route-level restrictions are a consistent pattern across the projects.
- Frontend views do not treat client state as the security boundary; the backend remains the source of truth.
