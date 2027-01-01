# Netlify hosting with Cloudflare DNS

The four portals are independent React/Vite single-page applications. Each is
built and hosted as a separate Netlify site; Cloudflare remains the
authoritative DNS provider. Netlify serves the static `dist/` output and
manages HTTPS. The Express API, database, Cloudinary, and other backend
services remain separately hosted.

| Portal | Netlify base directory | Production hostname |
| --- | --- | --- |
| Storefront | `/frontend` | `https://koyain.com` |
| Admin | `/admin` | `https://admin.koyain.com` |
| Marketing | `/marketing` | `https://marketing.koyain.com` |
| Manufacturer | `/manufacturer` | `https://manufacturer.koyain.com` |

Each portal already has a `netlify.toml` defining `npm run build`, `dist`,
security headers, and the React Router fallback. The Wrangler configurations
remain in the repository for possible future use; they are not used for this
Netlify deployment.

## 1. Keep Cloudflare as the DNS provider

If `koyain.com` is already an active Cloudflare zone, leave its nameservers at
Cloudflare. If it is not, add the domain to Cloudflare, review imported DNS
records, preserve mail (MX), verification (TXT), and other service records,
then change nameservers at the registrar and wait for the zone to become
**Active**. Do not move DNS hosting to Netlify.

## 2. Create one Netlify site per portal

For each portal, create a Netlify site from the Git repository
`suvedisudip45-dev/JiyaCollections`. Use the `prod` branch for production. If
the branch is not selectable during initial setup, select it later in that
site's build/deploy settings.

Set the **Base directory** to the portal directory in the table above. This is
important: Netlify installs dependencies and runs commands from the base
directory. If Netlify's monorepo detection only sets a Package directory and
leaves the Base directory at the repository root, set the Base directory
manually to the portal path.

Use the build command `npm run build` and publish directory `dist`. Netlify
installs dependencies from that portal's lockfile before the build; do not
run `npm ci` from the repository root. The matching `netlify.toml` supplies
the build, publish, redirect, and header settings.

Create four sites, one for each portal. A successful build should run the
portal's Vite version (6.4.6 for the first three portals and 8.3.0 for
Manufacturer) and publish its `dist/` directory.

## 3. Set the portal build environment

Each Vite build embeds the API origin in browser code, so these are public
build variables, not secrets. In each Netlify site's environment-variable
settings, set:

```env
VITE_BACKEND_URL=https://YOUR_EXISTING_HTTPS_API_HOST
```

Use the actual HTTPS origin of the separately deployed Express API, with no
path, query, or credentials. For the Storefront site, also set:

```env
VITE_SITE_URL=https://koyain.com
```

`VITE_GOOGLE_CLIENT_ID` is optional and belongs only in the Storefront build
when Google sign-in is enabled. Never put API credentials, private keys, or
backend secrets in a `VITE_` variable. If Google sign-in is enabled, add the
production storefront origin to the OAuth client's authorized JavaScript
origins.

## 4. Assign custom domains and configure Cloudflare DNS

In each Netlify site's **Domain management**, add the production hostname from
the table above. Add `www.koyain.com` to the Storefront site as well if it
should be supported, and choose the preferred primary domain in Netlify.

Use the exact DNS targets shown by Netlify under the site's pending DNS
verification. In Cloudflare DNS:

- For `koyain.com` (the apex), use a flattened CNAME/ALIAS target of
  `apex-loadbalancer.netlify.com` if Netlify requests it. Cloudflare supports
  CNAME flattening at the apex. If Netlify instead specifies an A-record
  fallback, use the IP it provides (Netlify's documented standard fallback is
  `75.2.60.5`).
- For `www`, `admin`, `marketing`, and `manufacturer`, create CNAME records
  targeting the corresponding Netlify site's `*.netlify.app` hostname.

Set these web records to **DNS only** (grey cloud) while Netlify verifies the
domain and provisions its TLS certificate. Keep them DNS-only for the simplest
setup; Cloudflare remains the DNS provider and Netlify serves HTTPS. Do not
delete unrelated records. Remove or replace only conflicting web records for
the same hostname, and preserve MX/TXT records used by email and verification.
DNS changes may take time to propagate.

## 5. Allow browser origins in the backend

Add all four exact origins to the backend's `CORS_ALLOWED_ORIGINS`:

```text
https://koyain.com,https://admin.koyain.com,https://marketing.koyain.com,https://manufacturer.koyain.com
```

Keep existing production origins that are still needed. Restart/redeploy the
backend after changing its environment. CORS allows the portals to call the
API but is not authentication; the backend must remain separately secured and
available over HTTPS.

## Troubleshooting

- **`npm run build` says the script is missing:** Netlify is probably running
  from the repository root. Set the site's Base directory to the portal folder
  (for example, `/frontend`) rather than setting only its Package directory.
- **Build fails about `VITE_BACKEND_URL`:** set it in that Netlify site's
  environment variables. It must be the HTTPS API origin without a path,
  query, or credentials.
- **The build uses the wrong branch:** set the site's production branch to
  `prod` and push a new commit there. Retrying an old deployment rebuilds the
  commit and branch associated with that deployment.
- **DNS verification or HTTPS is pending:** compare Cloudflare records with
  Netlify's pending DNS verification details, remove conflicting records for
  the same hostname, keep the web records DNS-only, and allow time for DNS
  propagation and certificate provisioning.
- **Portal loads but API calls fail:** verify the configured API origin,
  backend availability, HTTPS, and all four backend CORS origins.
- **Nested page refresh returns an error:** keep the SPA redirect in that
  portal's `netlify.toml`; each file already redirects `/*` to `/index.html`.

See Netlify's [monorepo build settings](https://docs.netlify.com/build/configure-builds/monorepos/)
and [external DNS instructions](https://docs.netlify.com/manage/domains/configure-domains/configure-external-dns/)
for current dashboard details.
