import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { listStorefrontCollections } from "../controllers/storefrontCollectionController.js";
import storefrontCollectionRouter from "../routes/storefrontCollectionRoute.js";
import returnsRouter from "../routes/returnsRoute.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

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

test("public collection listing does not hide published collections without product assignments", async (t) => {
  let queryWhere;
  stubMethod(t, prisma.storefrontCollection, "findMany", async ({ where }) => {
    queryWhere = where;
    return [{ id: "collection-1", name: "Empty published collection", isPublished: true }];
  });

  let responseBody;
  const response = {
    json(body) {
      responseBody = body;
      return body;
    },
  };
  await listStorefrontCollections({}, response);

  assert.equal(queryWhere.isPublished, true);
  assert.equal(queryWhere.products, undefined);
  assert.equal(responseBody.collections.length, 1);
});

test("Admin return/exchange route exposes bounded active NCM reconciliation", () => {
  const route = returnsRouter.stack
    .map((layer) => layer.route)
    .find((entry) => entry?.path === "/admin/ncm/reconcile-active" && entry.methods.post);

  assert.ok(route);
  assert.equal(route.stack.some(({ handle }) => handle.name === "adminReconcileActiveNcmReturnExchange"), true);
});
