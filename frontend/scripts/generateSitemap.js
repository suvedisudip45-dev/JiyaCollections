import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const frontendDirectory = path.resolve(scriptDirectory, "..");

const escapeXml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

export const buildSitemapXml = (siteUrl, {
  categories = [],
  productIds = [],
  collectionSlugs = [],
} = {}) => {
  const origin = new URL(siteUrl).origin;
  const paths = new Set([
    "/",
    "/shop",
    "/shop?featured=new",
    "/shop?featured=bestseller",
    "/collections",
    "/about",
    "/contact",
  ]);

  categories
    .filter((category) => typeof category === "string" && category.trim())
    .forEach((category) => {
      paths.add(`/shop?category=${encodeURIComponent(category.trim())}`);
    });

  productIds
    .filter((id) => typeof id === "string" && id.trim())
    .forEach((id) => {
      paths.add(`/product/${encodeURIComponent(id.trim())}`);
    });

  collectionSlugs
    .filter((slug) => typeof slug === "string" && slug.trim())
    .forEach((slug) => {
      paths.add(`/collections/${encodeURIComponent(slug.trim())}`);
    });

  if (paths.size > 50_000) {
    throw new Error("The generated storefront sitemap exceeds the 50,000 URL limit.");
  }

  const urls = [...paths]
    .map((route) => `  <url><loc>${escapeXml(new URL(route, `${origin}/`).href)}</loc></url>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
};

const getPublicCatalog = async (backendUrl) => {
  const products = [];
  const categories = new Set();
  const collectionSlugs = [];
  let page = 1;
  let totalPages = 1;

  do {
    const endpoint = new URL("/api/product/list", backendUrl);
    endpoint.searchParams.set("page", String(page));
    endpoint.searchParams.set("limit", "50");

    const response = await fetch(endpoint);
    if (!response.ok) {
      throw new Error(`Catalog request returned HTTP ${response.status}.`);
    }

    const result = await response.json();
    if (result.success !== true || !Array.isArray(result.products)) {
      throw new Error("Catalog response did not contain a public product list.");
    }

    products.push(...result.products);
    totalPages = Number(result.pagination?.totalPages) || 1;
    for (const product of result.products) {
      const productCategories = Array.isArray(product.categories)
        ? product.categories
        : String(product.category || "").split(",");
      productCategories
        .filter((category) => typeof category === "string" && category.trim())
        .forEach((category) => categories.add(category.trim()));
    }
    page += 1;
  } while (page <= totalPages);

  try {
    const response = await fetch(new URL("/api/storefront-collections", backendUrl));
    if (!response.ok) throw new Error(`Collection request returned HTTP ${response.status}.`);
    const result = await response.json();
    if (result.success !== true || !Array.isArray(result.collections)) {
      throw new Error("Collection response did not contain a public collection list.");
    }
    collectionSlugs.push(...result.collections.map((collection) => collection.slug).filter(Boolean));
  } catch (error) {
    console.warn(`SEO sitemap will omit collection detail URLs: ${error.message}`);
  }

  return {
    categories: [...categories],
    productIds: products.map((product) => product._id || product.id).filter(Boolean),
    collectionSlugs,
  };
};

export const generateSitemap = async ({
  siteUrl,
  backendUrl,
  outputDirectory = path.join(frontendDirectory, "dist"),
}) => {
  if (!siteUrl) {
    console.warn("SEO sitemap skipped: set VITE_SITE_URL or use the Netlify site URL.");
    return false;
  }

  let catalog = { categories: [], productIds: [] };
  if (backendUrl) {
    try {
      catalog = await getPublicCatalog(backendUrl);
    } catch (error) {
      console.warn(
        `SEO sitemap will contain public landing pages only because the public catalog could not be loaded: ${error.message}`
      );
    }
  } else {
    console.warn("SEO sitemap will omit product URLs because VITE_BACKEND_URL is not set.");
  }

  const origin = new URL(siteUrl).origin;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    path.join(outputDirectory, "sitemap.xml"),
    buildSitemapXml(origin, catalog),
    "utf8"
  );
  await writeFile(
    path.join(outputDirectory, "robots.txt"),
    `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`,
    "utf8"
  );
  return true;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = loadEnv("production", frontendDirectory, "VITE_");
  await generateSitemap({
    siteUrl: env.VITE_SITE_URL || process.env.URL || "",
    backendUrl: env.VITE_BACKEND_URL || "",
  });
}
