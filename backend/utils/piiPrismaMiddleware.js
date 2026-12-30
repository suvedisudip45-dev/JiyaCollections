import { Prisma } from "@prisma/client";
import {
  decryptPii,
  encryptPii,
  isPiiCiphertext,
  validatePiiEncryptionConfig,
} from "./piiEncryption.js";

const PII_JSON_FIELDS = new Set([
  "AccessManagementAuditLog.metadata",
  "AuthAuditLog.metadata",
  "CustomerReturnEvent.metadata",
  "DeliveryComment.payloadJson",
  "DeliveryEvent.payloadJson",
  "DeliveryManifestStop.addressSnapshot",
  "NcmRequestAttempt.requestJson",
  "NcmRequestAttempt.responseJson",
  "NcmStatusHistory.rawJson",
  "NcmWebhookEvent.payloadJson",
  "Notification.payload",
  "NotificationOutbox.payload",
  "OfflineDeliverySyncDraft.conflictDetails",
  "OfflineDeliverySyncDraft.payloadSnapshot",
  "Order.address",
  "OrderExchangeEvent.metadata",
  "ReturnExchangeNcmAttempt.requestJson",
  "ReturnExchangeNcmAttempt.responseJson",
  "SystemAuditLog.afterState",
  "SystemAuditLog.beforeState",
  "SystemAuditOutbox.event",
  "User.inactiveProfileData",
]);
const SELECTIVE_JSON_FIELDS = new Set(["Order.address"]);
const SENSITIVE_JSON_KEYS = new Set([
  "address",
  "address1",
  "address2",
  "addressline1",
  "addressline2",
  "addressline",
  "customer",
  "customername",
  "customerphone",
  "customeremail",
  "contactphone",
  "contactemail",
  "deliveryinstructions",
  "email",
  "emailaddress",
  "firstname",
  "fullname",
  "givenname",
  "lastname",
  "familyname",
  "landmark",
  "mobile",
  "mobilenumber",
  "name",
  "phone",
  "phonenumber",
  "postalcode",
  "recipientname",
  "recipientphone",
  "street",
  "streetaddress",
  "telephone",
  "line1",
  "line2",
  "postcode",
  "zip",
  "zipcode",
]);
const JSON_FIELD_CONTEXT = (modelName, fieldName) => `${modelName}.${fieldName}`;

const models = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    {
      fields: new Map(model.fields.map((field) => [field.name, field])),
    },
  ]),
);

const isJsonField = (modelName, fieldName, field) =>
  field?.kind === "scalar" &&
  field.type === "Json" &&
  PII_JSON_FIELDS.has(`${modelName}.${fieldName}`);

export const getPiiJsonFieldNames = (modelName) => {
  const model = models.get(modelName);
  if (!model) return [];
  return [...model.fields.entries()]
    .filter(([fieldName, field]) => isJsonField(modelName, fieldName, field))
    .map(([fieldName]) => fieldName);
};

const normalizeJsonKey = (key) => String(key).replace(/[-_]/g, "").toLowerCase();

const transformSelectiveValue = (value, context, direction, env) => {
  if (value === null || value === undefined) return value;
  if (direction === "encrypt") {
    if (isPiiCiphertext(value)) {
      decryptPii(value, { context, env });
      return value;
    }
    return encryptPii(JSON.stringify(value), { context, env });
  }
  if (!isPiiCiphertext(value)) return value;
  const plaintext = decryptPii(value, { context, env });
  try {
    return JSON.parse(plaintext);
  } catch {
    throw Object.assign(new Error(`Decrypted PII JSON value ${context} is invalid JSON.`), {
      code: "PII_JSON_CIPHERTEXT_INVALID",
    });
  }
};

const transformSelectiveJson = (value, modelName, fieldName, direction, env) => {
  const rootContext = JSON_FIELD_CONTEXT(modelName, fieldName);
  const transform = (entry, path) => {
    if (Array.isArray(entry)) return entry.map((child) => transform(child, path));
    if (!entry || typeof entry !== "object") return entry;
    const output = { ...entry };
    for (const [key, child] of Object.entries(output)) {
      const keyContext = `${path}.${key}`;
      if (SENSITIVE_JSON_KEYS.has(normalizeJsonKey(key))) {
        output[key] = transformSelectiveValue(child, keyContext, direction, env);
      } else {
        output[key] = transform(child, keyContext);
      }
    }
    return output;
  };

  if (typeof value === "string" && !isPiiCiphertext(value)) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        return transform(parsed, rootContext);
      }
    } catch {
      return transformSelectiveValue(value, rootContext, direction, env);
    }
    if (direction === "encrypt") {
      return transformSelectiveValue(value, rootContext, direction, env);
    }
  }
  if (isPiiCiphertext(value)) {
    return transformSelectiveValue(value, rootContext, direction, env);
  }
  return transform(value, rootContext);
};

const transformJson = (value, modelName, fieldName, direction, env) => {
  if (value === null || value === undefined) return value;
  if (typeof value?._getName === "function") return value;
  if (
    direction === "encrypt" &&
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, "set")
  ) {
    return { set: transformJson(value.set, modelName, fieldName, direction, env) };
  }
  if (SELECTIVE_JSON_FIELDS.has(`${modelName}.${fieldName}`)) {
    return transformSelectiveJson(value, modelName, fieldName, direction, env);
  }
  const context = JSON_FIELD_CONTEXT(modelName, fieldName);
  if (direction === "encrypt") {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw Object.assign(new Error(`PII JSON field ${context} is not serializable.`), {
        code: "PII_JSON_VALUE_INVALID",
      });
    }
    if (isPiiCiphertext(value)) {
      decryptPii(value, { context, env });
      return value;
    }
    return encryptPii(serialized, { context, env });
  }

  if (!isPiiCiphertext(value)) return value;
  const plaintext = decryptPii(value, { context, env });
  try {
    return JSON.parse(plaintext);
  } catch {
    throw Object.assign(new Error(`Decrypted PII JSON field ${context} is invalid JSON.`), {
      code: "PII_JSON_CIPHERTEXT_INVALID",
    });
  }
};

const assertNoEncryptedJsonFilters = (modelName, where) => {
  if (!where || typeof where !== "object") return;
  const model = models.get(modelName);
  if (!model) return;
  for (const [fieldName, value] of Object.entries(where)) {
    if (fieldName === "AND" || fieldName === "OR" || fieldName === "NOT") {
      for (const condition of Array.isArray(value) ? value : [value]) {
        assertNoEncryptedJsonFilters(modelName, condition);
      }
      continue;
    }
    const field = model.fields.get(fieldName);
    if (isJsonField(modelName, fieldName, field)) {
      throw Object.assign(new Error(
        `Filtering encrypted JSON field ${modelName}.${fieldName} is not supported.`,
      ), { code: "PII_JSON_FILTER_UNSUPPORTED" });
    }
    if (field?.kind === "object" && value && typeof value === "object") {
      const relationOperators = field.isList
        ? ["some", "every", "none"]
        : ["is", "isNot"];
      const nestedFilters = relationOperators
        .filter((operator) => Object.prototype.hasOwnProperty.call(value, operator))
        .map((operator) => value[operator])
        .filter(Boolean);
      for (const nestedFilter of nestedFilters.length ? nestedFilters : [value]) {
        assertNoEncryptedJsonFilters(field.type, nestedFilter);
      }
    }
  }
};

const transformNestedWrite = (modelName, data, direction, env) => {
  if (Array.isArray(data)) {
    return data.map((entry) => transformNestedWrite(modelName, entry, direction, env));
  }
  if (!data || typeof data !== "object" || data instanceof Date) return data;

  const model = models.get(modelName);
  if (!model) return data;
  const transformed = { ...data };

  for (const [fieldName, field] of model.fields) {
    if (!Object.prototype.hasOwnProperty.call(transformed, fieldName)) continue;
    const value = transformed[fieldName];
    if (isJsonField(modelName, fieldName, field)) {
      transformed[fieldName] = transformJson(value, modelName, fieldName, direction, env);
      continue;
    }
    if (field.kind !== "object" || !value || typeof value !== "object") continue;
    transformed[fieldName] = transformRelationWrite(field.type, value, direction, env);
  }

  return transformed;
};

const transformRelationWrite = (modelName, relation, direction, env) => {
  if (Array.isArray(relation)) {
    return relation.map((entry) => transformNestedWrite(modelName, entry, direction, env));
  }
  if (!relation || typeof relation !== "object") return relation;

  const transformed = { ...relation };
  for (const operation of ["create", "update", "upsert", "connectOrCreate"]) {
    if (!Object.prototype.hasOwnProperty.call(transformed, operation)) continue;
    const payload = transformed[operation];
    if (Array.isArray(payload)) {
      transformed[operation] = payload.map((entry) => {
        if (operation === "upsert") {
          return {
            ...entry,
            create: transformNestedWrite(modelName, entry.create, direction, env),
            update: transformNestedWrite(modelName, entry.update, direction, env),
          };
        }
        if (operation === "connectOrCreate") {
          return {
            ...entry,
            create: transformNestedWrite(modelName, entry.create, direction, env),
          };
        }
        return operation === "update"
          ? { ...entry, data: transformNestedWrite(modelName, entry.data, direction, env) }
          : transformNestedWrite(modelName, entry, direction, env);
      });
      continue;
    }
    if (operation === "upsert") {
      transformed[operation] = {
        ...payload,
        create: transformNestedWrite(modelName, payload.create, direction, env),
        update: transformNestedWrite(modelName, payload.update, direction, env),
      };
    } else if (operation === "connectOrCreate") {
      transformed[operation] = {
        ...payload,
        create: transformNestedWrite(modelName, payload.create, direction, env),
      };
    } else if (operation === "update") {
      transformed[operation] = Array.isArray(payload)
        ? payload.map((entry) => ({
            ...entry,
            data: transformNestedWrite(modelName, entry.data, direction, env),
          }))
        : {
            ...payload,
            data: transformNestedWrite(modelName, payload.data, direction, env),
          };
    } else {
      transformed[operation] = transformNestedWrite(modelName, payload, direction, env);
    }
  }

  if (Object.prototype.hasOwnProperty.call(transformed, "createMany")) {
    const payload = transformed.createMany;
    transformed.createMany = {
      ...payload,
      data: transformNestedWrite(modelName, payload.data, direction, env),
    };
  }
  if (Object.prototype.hasOwnProperty.call(transformed, "updateMany")) {
    const payload = transformed.updateMany;
    transformed.updateMany = Array.isArray(payload)
      ? payload.map((entry) => ({
          ...entry,
          data: transformNestedWrite(modelName, entry.data, direction, env),
        }))
      : {
          ...payload,
          data: transformNestedWrite(modelName, payload.data, direction, env),
        };
  }
  return transformed;
};

const transformResult = (modelName, result, env) => {
  if (Array.isArray(result)) return result.map((entry) => transformResult(modelName, entry, env));
  if (!result || typeof result !== "object" || result instanceof Date) return result;

  const model = models.get(modelName);
  if (!model) return result;
  const transformed = { ...result };
  for (const [fieldName, field] of model.fields) {
    if (!Object.prototype.hasOwnProperty.call(transformed, fieldName)) continue;
    const value = transformed[fieldName];
    if (isJsonField(modelName, fieldName, field)) {
      transformed[fieldName] = transformJson(value, modelName, fieldName, "decrypt", env);
    } else if (field.kind === "object") {
      transformed[fieldName] = transformResult(field.type, value, env);
    }
  }
  return transformed;
};

const writeActions = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
]);

export const createPiiPrismaMiddleware = ({ env = process.env } = {}) =>
  async (params, next) => {
    if (env.PII_ENCRYPTION_ENABLED !== "true" || !params.model || !models.has(params.model)) {
      return next(params);
    }

    assertNoEncryptedJsonFilters(params.model, params.args?.where);
    if (writeActions.has(params.action) && params.args?.data !== undefined) {
      params.args.data = transformNestedWrite(params.model, params.args.data, "encrypt", env);
    }
    if (params.action === "upsert") {
      params.args.create = transformNestedWrite(params.model, params.args.create, "encrypt", env);
      params.args.update = transformNestedWrite(params.model, params.args.update, "encrypt", env);
    }

    const result = await next(params);
    return transformResult(params.model, result, env);
  };

export const piiPrismaMiddleware = createPiiPrismaMiddleware();

export const assertPiiEncryptionRuntimePolicy = (env = process.env) => {
  const enabled = env.PII_ENCRYPTION_ENABLED === "true";
  const appEnvironment = String(env.APP_ENV || "").trim().toLowerCase();
  const nodeEnvironment = String(env.NODE_ENV || "").trim().toLowerCase();
  const production = ["production", "prod"].includes(appEnvironment)
    || (["production", "prod"].includes(nodeEnvironment) && appEnvironment !== "staging");
  if (production && enabled) {
    throw Object.assign(new Error(
      "Partial PII JSON encryption cannot be enabled in production until scalar PII, query paths, and raw database access are fully migrated.",
    ), {
      code: "PII_ENCRYPTION_ROLLOUT_INCOMPLETE",
    });
  }
  if (enabled) validatePiiEncryptionConfig(env);
};

export const transformPiiJsonForBackfill = (modelName, data, env = process.env) =>
  transformNestedWrite(modelName, data, "encrypt", env);

export const decryptPiiJsonForBackfill = (modelName, data, env = process.env) =>
  transformResult(modelName, data, env);
