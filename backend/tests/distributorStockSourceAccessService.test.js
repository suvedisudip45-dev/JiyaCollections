import assert from "node:assert/strict";
import test from "node:test";
import {
  ADMIN_HUB_STOCK_SOURCE_ID,
  assertDistributorStockSourceAccess,
  getDistributorStockSourceAccess,
} from "../services/distributorStockSourceAccessService.js";

const makeClient = ({ allowAdminHubStockRequests = false, manufacturerIds = [] } = {}) => ({
  distributor: {
    findUnique: async () => ({ allowAdminHubStockRequests }),
  },
  distributorManufacturerStockAccess: {
    findMany: async () => manufacturerIds.map((manufacturerId) => ({ manufacturerId })),
  },
});

test("stock source access denies unassigned manufacturers and Admin Hub by default", async () => {
  const client = makeClient({ manufacturerIds: ["manufacturer-1"] });

  await assert.rejects(
    assertDistributorStockSourceAccess(client, "distributor-1", "manufacturer-2"),
    { code: "STOCK_SOURCE_NOT_AUTHORIZED", statusCode: 403 },
  );
  await assert.rejects(
    assertDistributorStockSourceAccess(client, "distributor-1", ADMIN_HUB_STOCK_SOURCE_ID),
    { code: "STOCK_SOURCE_NOT_AUTHORIZED", statusCode: 403 },
  );
});

test("stock source access permits only explicitly assigned manufacturers and Admin Hub", async () => {
  const client = makeClient({
    allowAdminHubStockRequests: true,
    manufacturerIds: ["manufacturer-1"],
  });

  assert.deepEqual(await getDistributorStockSourceAccess(client, "distributor-1"), {
    manufacturerIds: ["manufacturer-1"],
    allowAdminHubStockRequests: true,
  });
  await assertDistributorStockSourceAccess(client, "distributor-1", "manufacturer-1");
  await assertDistributorStockSourceAccess(client, "distributor-1", ADMIN_HUB_STOCK_SOURCE_ID);
});
