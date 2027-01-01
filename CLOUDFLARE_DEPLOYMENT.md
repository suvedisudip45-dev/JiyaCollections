# Cloudflare Workers deployment

The four independent Vite portals are configured as Cloudflare Workers static
assets. Cloudflare serves the built files, serves `index.html` for React Router
navigation, applies the existing portal security headers, and provisions the
configured custom domain. Static asset requests are free and unlimited on the
Workers Free plan. The Express API, database, Cloudinary, and other backend
services are separate and are not deployed by these commands.

| Portal | Directory | Worker | Production hostname |
| --- | --- | --- | --- |
| Storefront | `frontend/` | `koyain-storefront` | `https://koyain.com` |
| Admin | `admin/` | `koyain-admin` | `https://admin.koyain.com` |
| Marketing | `marketing/` | `koyain-marketing` | `https://marketing.koyain.com` |
| Manufacturer | `manufacturer/` | `koyain-manufacturer` | `https://manufacturer.koyain.com` |

## 1. Add koyain.com to Cloudflare

1. Create or sign in to a Cloudflare account and choose **Add a domain**.
2. Add `koyain.com` and select the Free plan.
3. Review the DNS records Cloudflare imports. Make sure any existing email
   (MX), verification, and other service records are present before changing
   nameservers.
4. At the domain registrar, replace the current nameservers with the two
   Cloudflare nameservers shown for the zone.
5. Wait until the zone in Cloudflare shows **Active**. Do not remove the old
   host's DNS records until you have confirmed what other services use them.

The domain must be an active Cloudflare zone for Workers custom domains. The
four Wrangler files already declare each production hostname as a custom
domain. Deploying a Worker creates its DNS record and manages its TLS
certificate; do not create a second conflicting A or CNAME record manually.

## 2. Set the portal build environment

Each Vite build embeds the API origin in the browser code, so this is public
configuration, not a Worker secret. From the relevant portal directory, copy
`.env.example` to `.env` and set:

```env
VITE_BACKEND_URL=https://YOUR_EXISTING_HTTPS_API_HOST
```

Use the actual HTTPS origin of the separately deployed Express API, with no
path, query, or credentials. For `frontend/`, also set:

```env
VITE_SITE_URL=https://koyain.com
```

`VITE_GOOGLE_CLIENT_ID` is optional and belongs only in the storefront build
configuration when Google sign-in is enabled. Never put API credentials,
private keys, or backend secrets in a `VITE_` variable. For automated builds,
set these as build environment variables in the deployment service; they are
not configured in `wrangler.jsonc`.

## 3. Deploy each portal

Install that portal's dependencies, then log in to Wrangler once:

```powershell
cd frontend
npm ci
npx --yes wrangler@4 login
npm run deploy:cloudflare
```

Repeat from each other portal directory:

```powershell
cd ..\admin
npm ci
npm run deploy:cloudflare

cd ..\marketing
npm ci
npm run deploy:cloudflare

cd ..\manufacturer
npm ci
npm run deploy:cloudflare
```

Each command runs the existing production build and then deploys the matching
`wrangler.jsonc`. On first deploy, Wrangler may prompt to select a Cloudflare
account. Once deployed, test each hostname, a direct refresh on a nested
React Router page, and the browser console/network requests.

### Choose which GitHub branch deploys automatically

The Wrangler files do not select a Git branch. For automatic GitHub
deployments, connect each portal as its own Worker and set its production
branch in Cloudflare:

1. In **Workers & Pages**, open the portal's Worker.
2. Go to **Settings** > **Build** > **Branch control**.
3. Choose the branch that should publish to that portal's production hostname
   (for example, `main` or `production`) and save.
4. Repeat for the other three Workers. Each Worker has its own branch setting,
   so they can all deploy from the same branch or from different branches.

When connecting a portal to the GitHub repository, set its root directory to
the matching folder in the table above. Set the build command to
`npm ci && npm run build` and the deploy command to `npx wrangler deploy`.
Cloudflare runs production builds for pushes to that Worker's selected
production branch. Other branches create preview builds only when preview
builds are enabled; they do not publish to the production custom domain.
See Cloudflare's [Workers branch controls documentation](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/).

For a manual deployment instead, Wrangler deploys the code currently checked
out locally. Switch to the intended branch first, then run
`npm run deploy:cloudflare` from the portal's directory.

For Cloudflare Workers Builds, set the `VITE_` values under **Settings** >
**Build** > **Build variables and secrets**. Workers Builds can provide
deployment authentication. If using a separate CI service, use the portal
directory as its project root, `npm ci && npm run build` as the build command,
and `npx wrangler deploy` as the deploy command; store
`CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit) and `CLOUDFLARE_ACCOUNT_ID` as
CI secrets. Never expose the API token as a `VITE_` variable.

## 4. Allow browser origins in the backend

Add all four exact origins to the backend's `CORS_ALLOWED_ORIGINS`:

```text
https://koyain.com,https://admin.koyain.com,https://marketing.koyain.com,https://manufacturer.koyain.com
```

Keep existing production origins that are still needed. Restart/redeploy the
backend after changing its environment. CORS allows the portals to call the
API but is not authentication; the backend must remain separately secured and
available over HTTPS.

## Troubleshooting

- **Workers Builds cannot auto-configure Vite:** use Vite 6 or later and a
  compatible `@vitejs/plugin-react` version in each portal; verify the resolved
  versions in that portal's lockfile.
- **Custom domain deployment fails:** verify the Cloudflare zone is Active and
  that the hostname is not already attached to another Worker or conflicting
  DNS record. Inspect existing DNS usage before removing anything.
- **Build fails about `VITE_BACKEND_URL`:** set it in that portal's `.env` (or
  CI build environment) and rerun the build. It must be an HTTPS origin for
  production.
- **Portal loads but API calls fail:** verify the configured API origin,
  backend availability, HTTPS, and all four backend CORS origins.
- **Nested page refresh returns an error:** keep
  `not_found_handling: "single-page-application"` in that portal's
  `wrangler.jsonc`.
