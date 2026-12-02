import assert from "node:assert/strict";
import test from "node:test";
import { isEmailUsedAcrossPortals } from "../services/customerEmailAvailabilityService.js";

const portalModels = ["authAccount", "user", "admin", "manufacturer", "marketingPartner"];

const createClient = (conflictingModel = null) => Object.fromEntries(
  portalModels.map((model) => [
    model,
    {
      findUnique: async ({ where }) => {
        assert.equal(where.email, "customer@example.test");
        return model === conflictingModel ? { id: `${model}-1` } : null;
      },
    },
  ])
);

test("customer email availability checks every portal identity model", async () => {
  for (const model of portalModels) {
    assert.equal(
      await isEmailUsedAcrossPortals(" Customer@Example.Test ", createClient(model)),
      true,
      `${model} email should be considered in use`,
    );
  }
});

test("customer email availability returns false when no portal uses the email", async () => {
  assert.equal(
    await isEmailUsedAcrossPortals("customer@example.test", createClient()),
    false,
  );
});
