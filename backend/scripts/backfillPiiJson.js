import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { assertMaintenanceDatabaseSafety } from "../utils/integrationDatabaseSafety.js";
import {
  assertPiiEncryptionRuntimePolicy,
  getPiiJsonFieldNames,
  getPiiScalarFields,
  hasPiiJsonBackfillWork,
  hasPiiScalarsBackfillWork,
  transformPiiJsonForBackfill,
  transformPiiScalarsForBackfill,
} from "../utils/piiPrismaMiddleware.js";

const BATCH_SIZE = 200;
const verifyOnly = process.argv.includes("--verify");
const confirmation = verifyOnly ? "VERIFY_STAGING_PII_JSON" : "ENCRYPT_STAGING_PII_JSON";

if (process.env.APP_ENV !== "staging") {
  throw new Error("PII JSON backfill is restricted to an explicitly configured staging environment.");
}
if (process.env.PII_JSON_BACKFILL_CONFIRM !== confirmation) {
  throw new Error(`Set PII_JSON_BACKFILL_CONFIRM=${confirmation} to confirm the staging backfill.`);
}
if (!verifyOnly && process.env.PII_JSON_BACKFILL_MAINTENANCE_WINDOW !== "1") {
  throw new Error("Set PII_JSON_BACKFILL_MAINTENANCE_WINDOW=1 after customer writes are paused.");
}
if (process.env.PII_ENCRYPTION_ENABLED !== "true") {
  throw new Error("PII_ENCRYPTION_ENABLED=true is required for the PII JSON backfill.");
}
const stagingProfile = {
  url: String(process.env.PII_STAGING_DATABASE_URL || ""),
  host: String(process.env.PII_STAGING_DATABASE_HOST || "").trim().toLowerCase(),
  port: String(process.env.PII_STAGING_DATABASE_PORT || "").trim(),
  name: String(process.env.PII_STAGING_DATABASE_NAME || "").trim(),
  serverHost: String(process.env.PII_STAGING_DATABASE_SERVER_HOST || "").trim().toLowerCase(),
  serverPort: String(process.env.PII_STAGING_DATABASE_SERVER_PORT || "").trim(),
  serverUuid: String(process.env.PII_STAGING_DATABASE_SERVER_UUID || "").trim().toLowerCase(),
};
if (
  process.env.PII_STAGING_DATABASE_VERIFIED !== "1" ||
  !stagingProfile.url ||
  stagingProfile.url !== process.env.DATABASE_URL ||
  !stagingProfile.host ||
  !/^\d+$/.test(stagingProfile.port) ||
  !stagingProfile.name ||
  !stagingProfile.serverHost ||
  !/^\d+$/.test(stagingProfile.serverPort) ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(stagingProfile.serverUuid)
) {
  throw new Error("PII backfill requires an independently verified staging database identity profile.");
}

assertMaintenanceDatabaseSafety();
assertPiiEncryptionRuntimePolicy();

const prisma = new PrismaClient({ log: ["error"] });

const getWhereUnique = (model, row) => {
  if (model.primaryKey?.fields?.length) {
    const fields = model.primaryKey.fields;
    if (fields.length === 1) return { [fields[0]]: row[fields[0]] };
    const selector = model.primaryKey.name || fields.join("_");
    return {
      [selector]: Object.fromEntries(fields.map((field) => [field, row[field]])),
    };
  }
  const unique = model.fields.find((field) => field.isId || field.isUnique);
  if (!unique) throw new Error(`Model ${model.name} has no unique key for resumable backfill.`);
  return { [unique.name]: row[unique.name] };
};

const piiModels = Prisma.dmmf.datamodel.models
  .map((model) => ({
    ...model,
    jsonFields: getPiiJsonFieldNames(model.name),
    scalarFields: Object.keys(getPiiScalarFields(model.name)),
  }))
  .filter((model) => model.jsonFields.length > 0 || model.scalarFields.length > 0);

let totalUpdated = 0;
let totalPending = 0;
try {
  await prisma.$connect();
  const [identity] = await prisma.$queryRaw`
    SELECT
      DATABASE() AS databaseName,
      CURRENT_USER() AS currentUser,
      @@hostname AS serverHost,
      @@port AS serverPort,
      @@server_uuid AS serverUuid
  `;
  const configuredUrl = new URL(stagingProfile.url);
  const urlDatabase = decodeURIComponent(configuredUrl.pathname.replace(/^\/+/, ""));
  const urlPort = configuredUrl.port || "3306";
  const currentUser = String(identity?.currentUser || "").split("@", 1)[0];
  if (
    configuredUrl.protocol !== "mysql:" ||
    configuredUrl.hostname.toLowerCase() !== stagingProfile.host ||
    urlPort !== stagingProfile.port ||
    urlDatabase !== stagingProfile.name ||
    identity?.databaseName !== stagingProfile.name ||
    currentUser !== decodeURIComponent(configuredUrl.username) ||
    String(identity?.serverHost || "").toLowerCase() !== stagingProfile.serverHost ||
    String(identity?.serverPort || "") !== stagingProfile.serverPort ||
    String(identity?.serverUuid || "").toLowerCase() !== stagingProfile.serverUuid
  ) {
    throw new Error("Connected database identity does not match the independently verified PII staging profile.");
  }
  for (const model of piiModels) {
    const delegateName = `${model.name[0].toLowerCase()}${model.name.slice(1)}`;
    const delegate = prisma[delegateName];
    if (!delegate) throw new Error(`Prisma delegate ${delegateName} is unavailable.`);

    const keyFields = model.primaryKey?.fields?.length
      ? model.primaryKey.fields
      : [model.fields.find((field) => field.isId || field.isUnique)?.name].filter(Boolean);
    if (!keyFields.length) {
      throw new Error(`Model ${model.name} has no stable key for resumable backfill.`);
    }

    let modelUpdated = 0;
    let modelPending = 0;
    for (let skip = 0; ; skip += BATCH_SIZE) {
      const select = Object.fromEntries([
        ...keyFields,
        ...model.jsonFields,
        ...model.scalarFields,
        ...Object.values(getPiiScalarFields(model.name))
          .map(({ index }) => index)
          .filter(Boolean),
        ...(model.fields.some((field) => field.name === "updatedAt") ? ["updatedAt"] : []),
      ].map((field) => [field, true]));
      const rows = await delegate.findMany({
        select,
        orderBy: keyFields.map((field) => ({ [field]: "asc" })),
        skip,
        take: BATCH_SIZE,
      });
      if (!rows.length) break;

      const updates = [];
      let pendingInBatch = 0;
      for (const row of rows) {
        const data = {
          ...transformPiiJsonForBackfill(
          model.name,
          Object.fromEntries(model.jsonFields.map((field) => [field, row[field]])),
          ),
          ...transformPiiScalarsForBackfill(
            model.name,
            Object.fromEntries([
              ...model.scalarFields,
              ...Object.values(getPiiScalarFields(model.name))
                .map(({ index }) => index)
                .filter(Boolean),
            ].map((field) => [field, row[field]])),
          ),
        };
        const hasJsonChanges = hasPiiJsonBackfillWork(model.name, row);
        const hasScalarChanges = hasPiiScalarsBackfillWork(model.name, row);
        if (!hasJsonChanges && !hasScalarChanges) continue;
        if (verifyOnly) {
          pendingInBatch += 1;
          continue;
        }
        const keyWhere = model.primaryKey?.fields?.length
          ? Object.fromEntries(model.primaryKey.fields.map((field) => [field, row[field]]))
          : getWhereUnique(model, row);
        const where = {
          ...keyWhere,
          ...(Object.prototype.hasOwnProperty.call(row, "updatedAt")
            ? { updatedAt: row.updatedAt }
            : {}),
        };
        updates.push(delegate.updateMany({ where, data }));
      }

      totalPending += pendingInBatch;
      modelPending += pendingInBatch;
      if (updates.length) {
        const results = await prisma.$transaction(updates);
        const affected = results.reduce((sum, result) => sum + Number(result.count || 0), 0);
        if (affected !== updates.length) {
          throw new Error(
            `Concurrent changes prevented encryption of ${updates.length - affected} ${model.name} records; rerun verification and backfill.`,
          );
        }
        modelUpdated += affected;
        totalUpdated += affected;
      }
    }
    console.log(`${verifyOnly ? "Unencrypted PII records" : "Encrypted PII records"} for ${model.name}: ${verifyOnly ? modelPending : modelUpdated}`);
  }
  if (verifyOnly && totalPending > 0) {
    throw new Error(`PII JSON verification found ${totalPending} records that still need encryption.`);
  }
  console.log(
    verifyOnly
      ? "PII verification passed; no unencrypted records were found."
      : `PII backfill complete. Updated ${totalUpdated} records.`,
  );
} finally {
  await prisma.$disconnect();
}
