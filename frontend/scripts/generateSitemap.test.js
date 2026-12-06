import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSitemapXml, generateSitemap } from "./generateSitemap.js";

test("sitemap contains absolute public pages and catalog routes", () => {
  const sitemap = buildSitemapXml("https://store.example/", {
    categories: ["Men", "Women"],
    productIds: ["product-123"],
    collectionSlugs: ["handmade-edit"],
  });

  assert.match(sitemap, /<loc>https:\/\/store\.example\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/store\.example\/shop\?category=Men<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/store\.example\/product\/product-123<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/store\.example\/collections\/handmade-edit<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/store\.example\/collections<\/loc>/);
  assert.doesNotMatch(sitemap, /localhost|YOUR_DOMAIN/);
});

test("sitemap encodes category query values and product path segments", () => {
  const sitemap = buildSitemapXml("https://store.example", {
    categories: ["Men & Women"],
    productIds: ["product/123"],
    collectionSlugs: ["limited/drop"],
  });

  assert.match(sitemap, /category=Men%20%26%20Women/);
  assert.match(sitemap, /product\/product%2F123/);
  assert.match(sitemap, /collections\/limited%2Fdrop/);
});

test("sitemap generation writes crawl instructions for the configured canonical origin", async () => {
  const outputDirectory = await mkdtemp(path.join(os.tmpdir(), "aashrit-seo-"));
  try {
    const generated = await generateSitemap({
      siteUrl: "https://store.example",
      outputDirectory,
    });

    assert.equal(generated, true);
    assert.match(
      await readFile(path.join(outputDirectory, "sitemap.xml"), "utf8"),
      /https:\/\/store\.example\/shop/
    );
    assert.equal(
      await readFile(path.join(outputDirectory, "robots.txt"), "utf8"),
      "User-agent: *\nAllow: /\nSitemap: https://store.example/sitemap.xml\n"
    );
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
