import "dotenv/config";
import { prisma } from "../config/db.js";
import { reconcileActiveNcmReturnExchange } from "../services/ncmReturnExchangeReconciliationService.js";

const enabled = String(process.env.NCM_RETURN_EXCHANGE_AUTO_RECONCILIATION_ENABLED || "").toLowerCase() === "true";
if (!enabled) {
  console.error("NCM return/exchange reconciliation is disabled. Set NCM_RETURN_EXCHANGE_AUTO_RECONCILIATION_ENABLED=true to run it.");
  process.exit(2);
}

try {
  const result = await reconcileActiveNcmReturnExchange({
    limit: process.env.NCM_RETURN_EXCHANGE_RECONCILIATION_LIMIT,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.failed || result.partial) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
