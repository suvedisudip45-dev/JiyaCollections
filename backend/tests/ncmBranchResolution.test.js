import test from "node:test";
import assert from "node:assert/strict";

const loadBranching = async () => {
  const { resolveNcmBranches } = await import("../config/ncmBranching.js");
  return { resolveNcmBranches };
};

test("prefers the admin-assigned manufacturer pickup branch and keeps destination mapping", async () => {
  const { resolveNcmBranches } = await loadBranching();

  const branches = resolveNcmBranches({
    manufacturer: { city: "Kathmandu", ncmPickupBranch: "BIRATNAGAR" },
    address: { city: "Pokhara" },
    cityMap: { kathmandu: "TINKUNE", pokhara: "POKHARA" },
  });

  assert.equal(branches.origin, "BIRATNAGAR");
  assert.equal(branches.destination, "POKHARA");
});

test("requires manufacturer pickup branch before a create-order request is allowed", async () => {
  const { resolveNcmBranches } = await loadBranching();

  const branches = resolveNcmBranches({
    manufacturer: { city: "Kathmandu" },
    address: { city: "Pokhara" },
    cityMap: { kathmandu: "TINKUNE", pokhara: "POKHARA" },
  });

  assert.equal(branches.origin, "");
  assert.equal(branches.destination, "POKHARA");
});

test("prefers the first mapped branch in an array when city lookup returns prioritized branches", async () => {
  const { resolveNcmBranches } = await loadBranching();

  const branches = resolveNcmBranches({
    manufacturer: { ncmPickupBranch: "LALITPUR" },
    address: { city: "kathmandu" },
    cityMap: {
      kathmandu: ["TINKUNE", "LALITPUR", "KATHMANDU"],
      pokhara: ["POKHARA", "BHAKTAPUR"],
    },
  });

  assert.equal(branches.origin, "LALITPUR");
  assert.equal(branches.destination, "TINKUNE");
});
