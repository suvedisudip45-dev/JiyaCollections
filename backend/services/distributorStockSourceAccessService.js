export const ADMIN_HUB_STOCK_SOURCE_ID = "ADMIN_HUB";

const accessDenied = () => Object.assign(
  new Error("Admin has not authorized this distributor to request stock from the selected source."),
  { statusCode: 403, code: "STOCK_SOURCE_NOT_AUTHORIZED" },
);

export const getDistributorStockSourceAccess = async (client, distributorId) => {
  const [distributor, manufacturerAccesses] = await Promise.all([
    client.distributor.findUnique({
      where: { id: distributorId },
      select: { allowAdminHubStockRequests: true },
    }),
    client.distributorManufacturerStockAccess.findMany({
      where: { distributorId },
      select: { manufacturerId: true },
    }),
  ]);

  return {
    manufacturerIds: manufacturerAccesses.map(({ manufacturerId }) => manufacturerId),
    allowAdminHubStockRequests: distributor?.allowAdminHubStockRequests === true,
  };
};

export const assertDistributorStockSourceAccess = async (client, distributorId, sourceId) => {
  const access = await getDistributorStockSourceAccess(client, distributorId);
  const allowed = sourceId === ADMIN_HUB_STOCK_SOURCE_ID
    ? access.allowAdminHubStockRequests
    : access.manufacturerIds.includes(sourceId);
  if (!allowed) throw accessDenied();
};
