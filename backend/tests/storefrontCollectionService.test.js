import test from "node:test";
import assert from "node:assert/strict";

import {
  buildActiveStorefrontCollectionWhere,
  parseProductCollectionIds,
  parseStorefrontCollectionPayload,
} from "../services/storefrontCollectionService.js";

test("collection payload normalizes a slug and validates required collaboration rights before publishing", () => {
  const now = new Date("2026-12-06T09:30:00.000Z");
  const draft = parseStorefrontCollectionPayload({
    name: "Studio × Anime Drop",
    type: "collaboration",
    isPublished: true,
    rightsHolderName: "Studio",
    rightsReference: "LICENSE-01",
    rightsApprovedAt: "2026-12-01T00:00:00.000Z",
    rightsValidUntil: "2027-01-01T00:00:00.000Z",
  }, null, now);

  assert.equal(draft.error, undefined);
  assert.equal(draft.data.slug, "studio-anime-drop");
  assert.equal(draft.data.type, "COLLABORATION");
  assert.equal(draft.data.isPublished, true);

  const missingRights = parseStorefrontCollectionPayload({
    name: "Unlicensed drop",
    type: "COLLABORATION",
    isPublished: true,
  }, null, now);
  assert.match(missingRights.error, /rights holder/i);
});

test("collection publication rejects a schedule that outlives its license", () => {
  const result = parseStorefrontCollectionPayload({
    name: "Licensed drop",
    type: "COLLABORATION",
    isPublished: true,
    rightsHolderName: "Studio",
    rightsReference: "LICENSE-02",
    rightsApprovedAt: "2026-12-01T00:00:00.000Z",
    rightsValidUntil: "2026-12-20T00:00:00.000Z",
    endsAt: "2026-12-21T00:00:00.000Z",
  }, null, new Date("2026-12-06T09:30:00.000Z"));

  assert.match(result.error, /valid through/i);

  const startsAfterRightsExpire = parseStorefrontCollectionPayload({
    name: "Future licensed drop",
    type: "COLLABORATION",
    isPublished: true,
    rightsHolderName: "Studio",
    rightsReference: "LICENSE-03",
    rightsApprovedAt: "2026-12-01T00:00:00.000Z",
    rightsValidUntil: "2026-12-20T00:00:00.000Z",
    startsAt: "2026-12-21T00:00:00.000Z",
  }, null, new Date("2026-12-06T09:30:00.000Z"));

  assert.match(startsAfterRightsExpire.error, /when the collection starts/i);
});

test("active collection query includes publication windows and rights validity", () => {
  const now = new Date("2026-12-06T09:30:00.000Z");
  const where = buildActiveStorefrontCollectionWhere(now);

  assert.equal(where.isPublished, true);
  assert.deepEqual(where.AND[0].OR[1].startsAt.lte, now);
  assert.deepEqual(where.AND[1].OR[1].endsAt.gte, now);
  assert.deepEqual(where.AND[2].OR[1].AND[3].rightsValidUntil.gte, now);
});

test("product collection assignments accept serialized IDs, deduplicate them, and reject malformed input", () => {
  assert.deepEqual(parseProductCollectionIds('["a","b","a"]'), { value: ["a", "b"] });
  assert.deepEqual(parseProductCollectionIds(undefined), { value: undefined });
  assert.match(parseProductCollectionIds("not-json").error, /valid list/i);
  assert.match(parseProductCollectionIds([""]).error, /list of collection IDs/i);
});
