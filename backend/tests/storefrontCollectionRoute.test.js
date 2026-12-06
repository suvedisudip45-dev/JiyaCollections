import assert from "node:assert/strict";
import test from "node:test";
import storefrontCollectionRouter from "../routes/storefrontCollectionRoute.js";

test("Admin collection image uploads use the secure image validator", () => {
  const route = storefrontCollectionRouter.stack
    .map((layer) => layer.route)
    .find((entry) => entry?.path === "/admin/upload-image" && entry.methods.post);

  assert.ok(route);
  assert.equal(route.stack.some(({ handle }) => handle.name === "verifyMagicBytes"), true);
  assert.equal(
    route.stack.some(({ handle }) => handle.name === "uploadStorefrontCollectionImage"),
    true,
  );
});
