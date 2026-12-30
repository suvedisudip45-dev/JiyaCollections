import { Prisma } from "@prisma/client";
import {
  createPiiBlindIndex,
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
  "ProfitDistribution.partnerBreakdown",
  "ReturnExchangeNcmAttempt.requestJson",
  "ReturnExchangeNcmAttempt.responseJson",
  "SystemAuditLog.afterState",
  "SystemAuditLog.beforeState",
  "SystemAuditOutbox.event",
  "User.inactiveProfileData",
  "User.addresses",
]);
const SELECTIVE_JSON_FIELDS = new Set(["Order.address", "User.addresses"]);
const SENSITIVE_JSON_KEYS = new Set([
  "address",
  "address1",
  "address2",
  "addressline1",
  "addressline2",
  "addressline",
  "billingaddress",
  "customer",
  "customername",
  "customerphone",
  "customeremail",
  "contactnumber",
  "contactperson",
  "contactphone",
  "customercontact",
  "contactemail",
  "deliveryemail",
  "deliveryphone",
  "deliveryinstructions",
  "email",
  "emailaddress",
  "recipientemail",
  "firstname",
  "fullname",
  "givenname",
  "lastname",
  "familyname",
  "landmark",
  "mailingaddress",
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
  "shippingaddress",
  "telephone",
  "useremail",
  "billingemail",
  "billingphone",
  "shippingemail",
  "shippingphone",
  "line1",
  "line2",
  "postcode",
  "zip",
  "zipcode",
]);
const JSON_FIELD_CONTEXT = (modelName, fieldName) => `${modelName}.${fieldName}`;
const SCALAR_PII_FIELDS = {
  AuthAccount: {
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
  },
  OtpChallenge: {
    destination: { index: "destinationBlindIndex", normalize: normalizeText },
  },
  AuthAuditLog: {
    identifier: { index: "identifierBlindIndex", normalize: normalizeText },
  },
  Notification: {
    recipientName: { normalize: normalizeText },
    recipientAddress: { normalize: normalizeText },
  },
  StorefrontContentConfig: {
    contactPhone: { normalize: normalizePhone },
    contactEmail: { normalize: normalizeEmail },
  },
  Review: {
    userName: { index: "userNameBlindIndex", normalize: normalizeText },
    userEmail: { index: "userEmailBlindIndex", normalize: normalizeEmail },
  },
  CustomerLetterImage: {
    userEmail: { index: "userEmailBlindIndex", normalize: normalizeEmail },
  },
  User: {
    firstName: { index: "firstNameBlindIndex", normalize: normalizeText },
    lastName: { index: "lastNameBlindIndex", normalize: normalizeText },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
    name: { index: "nameBlindIndex", normalize: normalizeText },
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    socialCustomerPhone: { index: "socialCustomerPhoneBlindIndex", normalize: normalizePhone },
  },
  Admin: {
    displayName: { index: "displayNameBlindIndex", normalize: normalizeText },
    firstName: { index: "firstNameBlindIndex", normalize: normalizeText },
    lastName: { index: "lastNameBlindIndex", normalize: normalizeText },
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
  },
  Manufacturer: {
    name: { index: "nameBlindIndex", normalize: normalizeText },
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
    pickupAddress: { normalize: normalizeText },
    pickupContactName: { index: "pickupContactNameBlindIndex", normalize: normalizeText },
    pickupContactPhone: { index: "pickupContactPhoneBlindIndex", normalize: normalizePhone },
    address: { normalize: normalizeText },
    returnInstructions: { normalize: normalizeText },
  },
  Distributor: {
    name: { index: "nameBlindIndex", normalize: normalizeText },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
    address: { normalize: normalizeText },
    street: { normalize: normalizeText },
    landmark: { normalize: normalizeText },
    pickupAddress: { normalize: normalizeText },
    pickupContactName: { index: "pickupContactNameBlindIndex", normalize: normalizeText },
    pickupContactPhone: { index: "pickupContactPhoneBlindIndex", normalize: normalizePhone },
    returnInstructions: { normalize: normalizeText },
  },
  DeliveryDriver: {
    name: { index: "nameBlindIndex", normalize: normalizeText },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
    licenseNumber: { normalize: normalizeText },
    vehicleRegistration: { normalize: normalizeText },
  },
  MarketingPartner: {
    name: { index: "nameBlindIndex", normalize: normalizeText },
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    contactPhone: { index: "contactPhoneBlindIndex", normalize: normalizePhone },
    address: { normalize: normalizeText },
  },
  PartnerEquity: {
    partnerName: { index: "partnerNameBlindIndex", normalize: normalizeText },
    email: { index: "emailBlindIndex", normalize: normalizeEmail },
    phone: { index: "phoneBlindIndex", normalize: normalizePhone },
  },
  InvestorLiability: {
    investorName: { index: "investorNameBlindIndex", normalize: normalizeText },
    contactPhone: { index: "contactPhoneBlindIndex", normalize: normalizePhone },
    contactEmail: { index: "contactEmailBlindIndex", normalize: normalizeEmail },
  },
  CompanyValuation: {
    leadInvestor: { index: "leadInvestorBlindIndex", normalize: normalizeText },
  },
  ShareTransaction: {
    fromPartnerName: { index: "fromPartnerNameBlindIndex", normalize: normalizeText },
    toPartnerName: { index: "toPartnerNameBlindIndex", normalize: normalizeText },
  },
  StockTransferShipment: {
    deliveryContactPhone: { index: "deliveryContactPhoneBlindIndex", normalize: normalizePhone },
  },
  SettlementReversion: {
    revertedByEmail: { index: "revertedByEmailBlindIndex", normalize: normalizeEmail },
  },
  CustomerReturn: {
    customerName: { index: "customerNameBlindIndex", normalize: normalizeText },
    customerPhone: { index: "customerPhoneBlindIndex", normalize: normalizePhone },
  },
  OrderExchangeRequest: {
    customerName: { index: "customerNameBlindIndex", normalize: normalizeText },
    customerPhone: { index: "customerPhoneBlindIndex", normalize: normalizePhone },
  },
  JournalLine: {
    customerName: { index: "customerNameBlindIndex", normalize: normalizeText },
    supplierName: { index: "supplierNameBlindIndex", normalize: normalizeText },
  },
  DeliveryManifestStop: {
    recipientNameSnapshot: { index: "recipientNameSnapshotBlindIndex", normalize: normalizeText },
  },
  DeliveryProofOfDelivery: {
    recipientName: { index: "recipientNameBlindIndex", normalize: normalizeText },
  },
  DeliveryAttempt: {
    recipientName: { index: "recipientNameBlindIndex", normalize: normalizeText },
  },
};

function normalizeText(value) {
  return String(value).trim().toLowerCase();
}

function normalizeEmail(value) {
  return String(value).trim().toLowerCase();
}

function normalizePhone(value) {
  return String(value).trim().replace(/\s+/g, "");
}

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

export const getPiiScalarFields = (modelName) => ({
  ...(SCALAR_PII_FIELDS[modelName] || {}),
});

export const transformPiiScalarsForBackfill = (modelName, data, env = process.env) =>
  transformScalarWrites(modelName, data, env);

export const hasPiiScalarsBackfillWork = (modelName, row, env = process.env) =>
  Object.entries(SCALAR_PII_FIELDS[modelName] || {}).some(([fieldName, config]) => {
    const value = row[fieldName];
    if (value === null || value === undefined) {
      return config.index && row[config.index] !== null && row[config.index] !== undefined;
    }
    if (typeof value !== "string" || !isPiiCiphertext(value)) return true;
    const plaintext = decryptPii(value, { context: `${modelName}.${fieldName}`, env });
    const expectedIndex = config.index
      ? createPiiBlindIndex(plaintext, {
          context: `${modelName}.${fieldName}`,
          env,
          normalize: config.normalize,
        })
      : null;
    return config.index && row[config.index] !== expectedIndex;
  });

const normalizeJsonKey = (key) => String(key).replace(/[-_]/g, "").toLowerCase();

const hasSelectiveJsonBackfillWork = (value, path, env) => {
  if (Array.isArray(value)) {
    return value.some((entry) => hasSelectiveJsonBackfillWork(entry, path, env));
  }
  if (!value || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (SENSITIVE_JSON_KEYS.has(normalizeJsonKey(key))) {
      if (child === null || child === undefined) continue;
      if (!isPiiCiphertext(child)) return true;
      decryptPii(child, { context: childPath, env });
      continue;
    }
    if (hasSelectiveJsonBackfillWork(child, childPath, env)) return true;
  }
  return false;
};

export const hasPiiJsonBackfillWork = (modelName, row, env = process.env) =>
  getPiiJsonFieldNames(modelName).some((fieldName) => {
    const value = row[fieldName];
    if (value === null || value === undefined) return false;
    const context = `${modelName}.${fieldName}`;
    if (SELECTIVE_JSON_FIELDS.has(context)) {
      if (typeof value === "string" && isPiiCiphertext(value)) {
        return hasSelectiveJsonBackfillWork(
          decryptPii(value, { context, env }),
          context,
          env,
        );
      }
      let parsed = value;
      if (typeof value === "string") {
        try {
          parsed = JSON.parse(value);
        } catch {
          return true;
        }
      }
      return hasSelectiveJsonBackfillWork(parsed, context, env);
    }
    if (!isPiiCiphertext(value)) return true;
    decryptPii(value, { context, env });
    return false;
  });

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

const transformScalarValue = (value, modelName, fieldName, direction, env) => {
  if (value === null || value === undefined) return value;
  const context = `${modelName}.${fieldName}`;
  if (direction === "encrypt") {
    if (typeof value !== "string") {
      throw Object.assign(new Error(`PII field ${context} must be a string.`), {
        code: "PII_ENCRYPTION_VALUE_INVALID",
      });
    }
    if (isPiiCiphertext(value)) {
      decryptPii(value, { context, env });
      return value;
    }
    return encryptPii(value, { context, env });
  }
  return decryptPii(value, { context, env });
};

const transformFilterScalar = (value, modelName, fieldName, config, env) => {
  const index = (item) => item === null
    ? null
    : createPiiBlindIndex(String(item), {
        context: `${modelName}.${fieldName}`,
        env,
        normalize: config.normalize,
      });
  if (value === null || typeof value === "string") return index(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error(`PII filter ${modelName}.${fieldName} is invalid.`), {
      code: "PII_FILTER_UNSUPPORTED",
    });
  }

  const transformed = {};
  for (const [operator, operand] of Object.entries(value)) {
    if (["equals", "not"].includes(operator)) {
      transformed[operator] = operand === null ? null : index(operand);
    } else if (["in", "notIn"].includes(operator)) {
      transformed[operator] = Array.isArray(operand) ? operand.map(index) : operand;
    } else {
      throw Object.assign(new Error(
        `Filter operator "${operator}" is not supported on encrypted field ${modelName}.${fieldName}.`,
      ), { code: "PII_FILTER_UNSUPPORTED" });
    }
  }
  return transformed;
};

const transformWhere = (modelName, where, direction, env) => {
  if (Array.isArray(where)) return where.map((item) => transformWhere(modelName, item, direction, env));
  if (!where || typeof where !== "object") return where;
  const model = models.get(modelName);
  if (!model) return where;
  const transformed = { ...where };
  for (const [fieldName, value] of Object.entries(transformed)) {
    if (["AND", "OR", "NOT"].includes(fieldName)) {
      transformed[fieldName] = transformWhere(modelName, value, direction, env);
      continue;
    }
    const scalarConfig = SCALAR_PII_FIELDS[modelName]?.[fieldName];
    if (scalarConfig) {
      if (!scalarConfig.index) {
        throw Object.assign(new Error(
          `Filtering encrypted field ${modelName}.${fieldName} is not supported.`,
        ), { code: "PII_FILTER_UNSUPPORTED" });
      }
      delete transformed[fieldName];
      transformed[scalarConfig.index] = transformFilterScalar(
        value,
        modelName,
        fieldName,
        scalarConfig,
        env,
      );
      continue;
    }
    const field = model.fields.get(fieldName);
    if (field?.kind === "object" && value && typeof value === "object") {
      const relationOps = field.isList ? ["some", "every", "none"] : ["is", "isNot"];
      const relation = { ...value };
      for (const operation of relationOps) {
        if (Object.prototype.hasOwnProperty.call(relation, operation)) {
          relation[operation] = transformWhere(field.type, relation[operation], direction, env);
        }
      }
      transformed[fieldName] = relation;
    }
  }
  return transformed;
};

const transformScalarWrites = (modelName, data, env) => {
  if (Array.isArray(data)) return data.map((item) => transformScalarWrites(modelName, item, env));
  if (!data || typeof data !== "object" || data instanceof Date) return data;
  const transformed = { ...data };
  for (const [fieldName, config] of Object.entries(SCALAR_PII_FIELDS[modelName] || {})) {
    if (!Object.prototype.hasOwnProperty.call(transformed, fieldName)) continue;
    const value = transformed[fieldName];
    const scalarValue = value && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).length === 1 && Object.prototype.hasOwnProperty.call(value, "set")
      ? value.set
      : value;
    transformed[fieldName] = value && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).length === 1 && Object.prototype.hasOwnProperty.call(value, "set")
      ? { set: transformScalarValue(scalarValue, modelName, fieldName, "encrypt", env) }
      : transformScalarValue(scalarValue, modelName, fieldName, "encrypt", env);
    if (config.index) {
      const plaintext = typeof scalarValue === "string" && isPiiCiphertext(scalarValue)
        ? decryptPii(scalarValue, { context: `${modelName}.${fieldName}`, env })
        : scalarValue;
      transformed[config.index] = plaintext == null
        ? null
        : createPiiBlindIndex(String(plaintext), {
            context: `${modelName}.${fieldName}`,
            env,
            normalize: config.normalize,
          });
    }
  }
  return transformed;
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
  let transformed = direction === "encrypt"
    ? transformScalarWrites(modelName, data, env)
    : { ...data };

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
  for (const [fieldName] of Object.entries(SCALAR_PII_FIELDS[modelName] || {})) {
    if (Object.prototype.hasOwnProperty.call(transformed, fieldName)) {
      transformed[fieldName] = transformScalarValue(
        transformed[fieldName],
        modelName,
        fieldName,
        "decrypt",
        env,
      );
    }
  }
  for (const config of Object.values(SCALAR_PII_FIELDS[modelName] || {})) {
    if (config.index) delete transformed[config.index];
  }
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

const prepareEncryptedOrderBy = (modelName, orderBy) => {
  const modelFields = SCALAR_PII_FIELDS[modelName] || {};
  const items = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  const piiOrder = [];
  const databaseOrder = [];
  for (const item of items) {
    if (!item || typeof item !== "object") {
      databaseOrder.push(item);
      continue;
    }
    const remaining = {};
    for (const [fieldName, direction] of Object.entries(item)) {
      if (modelFields[fieldName]) piiOrder.push([fieldName, direction]);
      else remaining[fieldName] = direction;
    }
    if (Object.keys(remaining).length) databaseOrder.push(remaining);
  }
  return {
    databaseOrder: Array.isArray(orderBy) ? databaseOrder : databaseOrder[0],
    piiOrder,
  };
};

const compareValues = (left, right) => {
  if (left === right) return 0;
  if (left === null || left === undefined) return -1;
  if (right === null || right === undefined) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
};

export const createPiiPrismaMiddleware = ({ env = process.env } = {}) =>
  async (params, next) => {
    if (env.PII_ENCRYPTION_ENABLED !== "true" || !params.model || !models.has(params.model)) {
      return next(params);
    }

    if (params.args?.where) {
      params.args.where = transformWhere(params.model, params.args.where, "encrypt", env);
      assertNoEncryptedJsonFilters(params.model, params.args.where);
    }
    let encryptedOrdering = [];
    let originalSkip;
    let originalTake;
    if (params.action === "findMany" && params.args?.orderBy) {
      const prepared = prepareEncryptedOrderBy(params.model, params.args.orderBy);
      encryptedOrdering = prepared.piiOrder;
      if (encryptedOrdering.length) {
        originalSkip = params.args.skip;
        originalTake = params.args.take;
        params.args.orderBy = prepared.databaseOrder;
        delete params.args.skip;
        delete params.args.take;
      }
    }
    if (writeActions.has(params.action) && params.args?.data !== undefined) {
      params.args.data = transformNestedWrite(params.model, params.args.data, "encrypt", env);
    }
    if (params.action === "upsert") {
      params.args.create = transformNestedWrite(params.model, params.args.create, "encrypt", env);
      params.args.update = transformNestedWrite(params.model, params.args.update, "encrypt", env);
    }

    const result = transformResult(params.model, await next(params), env);
    if (!encryptedOrdering.length || !Array.isArray(result)) return result;
    const ordered = [...result].sort((left, right) => {
      for (const [fieldName, direction] of encryptedOrdering) {
        if (!Object.prototype.hasOwnProperty.call(left, fieldName)) {
          throw Object.assign(new Error(
            `Cannot sort encrypted field ${params.model}.${fieldName} when it is not selected.`,
          ), { code: "PII_ORDER_FIELD_NOT_SELECTED" });
        }
        const comparison = compareValues(left[fieldName], right[fieldName]);
        if (comparison) return direction === "desc" ? -comparison : comparison;
      }
      return 0;
    });
    const start = Number.isInteger(originalSkip) ? originalSkip : 0;
    const end = originalTake === undefined ? undefined : start + originalTake;
    return ordered.slice(start, end);
  };

export const piiPrismaMiddleware = createPiiPrismaMiddleware();

export const assertPiiEncryptionRuntimePolicy = (env = process.env) => {
  const enabled = env.PII_ENCRYPTION_ENABLED === "true";
  const appEnvironment = String(env.APP_ENV || "").trim().toLowerCase();
  const nodeEnvironment = String(env.NODE_ENV || "").trim().toLowerCase();
  const production = ["production", "prod"].includes(appEnvironment)
    || (["production", "prod"].includes(nodeEnvironment) && appEnvironment !== "staging");
  if (production && !enabled) {
    throw Object.assign(new Error(
      "PII_ENCRYPTION_ENABLED=true is required in production.",
    ), {
      code: "PII_ENCRYPTION_REQUIRED",
    });
  }
  if (enabled) validatePiiEncryptionConfig(env);
};

export const transformPiiJsonForBackfill = (modelName, data, env = process.env) =>
  transformNestedWrite(modelName, data, "encrypt", env);

export const decryptPiiJsonForBackfill = (modelName, data, env = process.env) =>
  transformResult(modelName, data, env);
