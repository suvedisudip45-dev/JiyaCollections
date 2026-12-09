import {
  getNcmErrorMessage,
  getNcmResponseRejection,
  getOrderLabel,
  getOrderStatus,
  redirectOrder,
} from "./ncmClient.js";

const fail = (message, code, statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

export const NCM_DISTRIBUTOR_PICKUP_SELECT = {
  name: true,
  phone: true,
  address: true,
  street: true,
  landmark: true,
  city: true,
  province: true,
  district: true,
  pickupAddress: true,
  pickupContactName: true,
  pickupContactPhone: true,
  ncmPickupBranch: true,
};

const responseData = (response) => (
  response?.data?.data && typeof response.data.data === "object"
    ? response.data.data
    : response?.data
);

const normalizedText = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();

const readLabel = async (ncmOrderId, fetchLabel) => {
  let response;
  try {
    response = await fetchLabel(ncmOrderId);
  } catch (error) {
    throw fail(
      `Could not verify NCM waybill ${ncmOrderId}: ${getNcmErrorMessage(error)}`,
      "NCM_WAYBILL_LABEL_LOOKUP_FAILED",
      502,
    );
  }
  const label = responseData(response);
  if (!label || Number(label.orderid ?? label.order_id ?? label.id) !== Number(ncmOrderId)) {
    throw fail(
      `NCM returned no valid label for waybill ${ncmOrderId}.`,
      "NCM_WAYBILL_LABEL_INVALID",
      502,
    );
  }
  return { response, label };
};

const codAmount = (label) => {
  if (label?.cod_charge === undefined || label.cod_charge === null || label.cod_charge === "") return null;
  const amount = Number(label.cod_charge);
  return Number.isFinite(amount) && amount >= 0 ? Number(amount.toFixed(2)) : null;
};

const recipientMatches = (label, recipient) => (
  normalizedText(label?.receiver?.name) === normalizedText(recipient.name) &&
  normalizedText(label?.receiver?.phone) === normalizedText(recipient.phone) &&
  normalizedText(label?.receiver?.address) === normalizedText(recipient.address)
);

const redirectAndVerify = async ({
  ncmOrderId,
  payload,
  recipient,
  expectedCod,
  redirect,
  fetchLabel,
  failureCode,
  allowRedirect = true,
  waybillRole,
}) => {
  const { label: currentLabel } = await readLabel(ncmOrderId, fetchLabel);
  const currentCod = codAmount(currentLabel);
  if (
    recipientMatches(currentLabel, recipient) &&
    (expectedCod === undefined || currentCod === expectedCod)
  ) {
    return {
      data: { message: "Waybill already has the requested recipient and COD amount." },
      httpStatus: 200,
      verifiedLabel: currentLabel,
      skipped: true,
    };
  }
  if (!allowRedirect) {
    throw Object.assign(
      fail(
        `NCM waybill ${ncmOrderId} does not match the required recipient or COD, and automatic redirection is disabled. Verify or correct it in NCM before retrying.`,
        failureCode,
        502,
      ),
      { redirectAttempted: false, redirectOutcome: "UNRESOLVED", waybillRole },
    );
  }

  let response;
  try {
    response = await redirect(payload);
  } catch (error) {
    const ncmStatus = Number(error.httpStatus);
    const statusCode = ncmStatus >= 400 && ncmStatus < 500 ? 422 : 502;
    throw Object.assign(
      new Error(`Could not update NCM waybill ${ncmOrderId}: ${getNcmErrorMessage(error)}`),
      {
        code: failureCode,
        statusCode,
        httpStatus: error.httpStatus || null,
        response: error.response || null,
        attemptHistory: error.attemptHistory || [],
        redirectAttempted: true,
        redirectOutcome: Number(error.httpStatus) >= 400 && Number(error.httpStatus) < 500 ? "REJECTED" : "UNKNOWN",
        waybillRole,
      },
    );
  }

  const data = responseData(response);
  const rejection = getNcmResponseRejection(data);
  if (!response || !Object.hasOwn(response, "data") || rejection) {
    throw Object.assign(
      new Error(`Could not update NCM waybill ${ncmOrderId}: ${rejection || "NCM returned no result."}`),
      {
        code: failureCode,
        statusCode: rejection ? 422 : 502,
        httpStatus: response?.httpStatus || null,
        response: data || null,
        attemptHistory: response?.attemptHistory || [],
        redirectAttempted: true,
        redirectOutcome: rejection ? "REJECTED" : "UNKNOWN",
        waybillRole,
      },
    );
  }

  let verified;
  try {
    verified = await readLabel(ncmOrderId, fetchLabel);
  } catch (error) {
    throw Object.assign(
      new Error(`NCM accepted the waybill update, but its result could not be verified: ${error.message}`),
      {
        code: failureCode,
        statusCode: 502,
        httpStatus: response.httpStatus || null,
        response: data,
        attemptHistory: response.attemptHistory || [],
        redirectAttempted: true,
        redirectOutcome: "ACCEPTED",
        waybillRole,
      },
    );
  }
  if (!recipientMatches(verified.label, recipient)) {
    throw Object.assign(
      new Error(`NCM did not apply the requested recipient to waybill ${ncmOrderId}.`),
      {
        code: failureCode,
        statusCode: 502,
        httpStatus: response.httpStatus || null,
        response: { redirect: data, verifiedLabel: verified.label },
        attemptHistory: response.attemptHistory || [],
        redirectAttempted: true,
        redirectOutcome: "ACCEPTED",
        waybillRole,
      },
    );
  }
  if (expectedCod !== undefined && codAmount(verified.label) !== expectedCod) {
    throw Object.assign(
      new Error(`NCM did not confirm COD ${expectedCod.toFixed(2)} on waybill ${ncmOrderId}.`),
      {
        code: failureCode,
        statusCode: 502,
        httpStatus: response.httpStatus || null,
        response: { redirect: data, verifiedLabel: verified.label },
        attemptHistory: response.attemptHistory || [],
        redirectAttempted: true,
        redirectOutcome: "ACCEPTED",
        waybillRole,
      },
    );
  }

  return {
    ...response,
    data,
    verifiedLabel: verified.label,
    skipped: false,
  };
};

export const getDistributorNcmPickupRecipient = (distributor, { useBusinessContact = false } = {}) => {
  const name = String(useBusinessContact ? distributor?.name : distributor?.pickupContactName || distributor?.name || "").trim();
  const phone = String(useBusinessContact ? distributor?.phone : distributor?.pickupContactPhone || distributor?.phone || "").trim();
  const addressParts = [];
  const seenAddressParts = new Set();
  const addressValues = [
    ...(String(distributor?.address || "").trim()
      ? [distributor.address, distributor?.street, distributor?.landmark]
      : [distributor?.pickupAddress, distributor?.street, distributor?.landmark]),
    distributor?.city,
    distributor?.district,
    distributor?.province,
  ];
  for (const value of addressValues) {
    for (const part of String(value || "").split(",")) {
      const normalizedPart = part.trim().replace(/\s+/g, " ");
      const key = normalizedText(normalizedPart);
      if (normalizedPart && !seenAddressParts.has(key)) {
        seenAddressParts.add(key);
        addressParts.push(normalizedPart);
      }
    }
  }
  const address = addressParts.join(", ");
  if (!name || !phone || !address) {
    throw fail(
      useBusinessContact
        ? "Configure the assigned distributor's name, registered phone, and full address before submitting this NCM exchange."
        : "Configure the assigned distributor's full address, pickup contact, and phone before submitting this NCM return.",
      "NCM_DISTRIBUTOR_PICKUP_PROFILE_INCOMPLETE",
    );
  }

  return { name, phone, address };
};

export const buildNcmDistributorPickupRedirectPayload = ({
  ncmOrderId,
  vendorReference,
  distributor,
  codCharge,
  useBusinessContact = false,
} = {}) => {
  const pk = Number(ncmOrderId);
  const normalizedVendorReference = String(vendorReference || "").trim();
  if (!Number.isSafeInteger(pk) || pk <= 0 || !normalizedVendorReference) {
    throw fail(
      "A valid NCM order ID and vendor reference are required to redirect the return pickup.",
      "NCM_RETURN_PICKUP_REFERENCE_MISSING",
    );
  }

  return {
    pk,
    ...getDistributorNcmPickupRecipient(distributor, { useBusinessContact }),
    vendorOrderid: normalizedVendorReference,
    ...(codCharge === undefined ? {} : { cod_charge: codCharge }),
  };
};

export const redirectNcmReturnPickup = async ({
  ncmOrderId,
  vendorReference,
  distributor,
  codCharge,
  useBusinessContact = false,
  redirect = redirectOrder,
  fetchLabel = getOrderLabel,
  allowRedirect = true,
} = {}) => {
  const recipient = getDistributorNcmPickupRecipient(distributor, { useBusinessContact });
  const payload = buildNcmDistributorPickupRedirectPayload({
    ncmOrderId,
    vendorReference,
    distributor,
    codCharge,
    useBusinessContact,
  });
  return redirectAndVerify({
    ncmOrderId,
    payload,
    recipient,
    expectedCod: codCharge === undefined ? undefined : Number(codCharge),
    redirect,
    fetchLabel,
    failureCode: codCharge === 0
      ? "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED"
      : "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED",
    allowRedirect,
    waybillRole: codCharge === 0 ? "RETURN" : "RETURN_PICKUP",
  });
};

export const ensureNcmExchangeReplacementCod = async ({
  ncmOrderId,
  expectedCod = 0,
  expectedRecipient,
  allowMissingRecipientWhenCodMatches = false,
  redirect = redirectOrder,
  fetchLabel = getOrderLabel,
  allowRedirect = true,
} = {}) => {
  const expectedCodAmount = Number(expectedCod);
  if (!Number.isFinite(expectedCodAmount) || expectedCodAmount < 0) {
    throw fail("The exchange replacement COD amount must be a valid non-negative amount.", "NCM_EXCHANGE_COD_AMOUNT_INVALID");
  }
  const normalizedExpectedCod = Number(expectedCodAmount.toFixed(2));
  const { label } = await readLabel(ncmOrderId, fetchLabel);
  const cod = codAmount(label);
  if (cod === null) {
    throw fail(
      `NCM did not provide a valid COD amount for replacement waybill ${ncmOrderId}.`,
      "NCM_EXCHANGE_COD_AMOUNT_UNAVAILABLE",
      502,
    );
  }
  const receiver = label.receiver || {};
  const recipient = {
    name: String(receiver.name || "").trim(),
    phone: String(receiver.phone || "").trim(),
    address: String(receiver.address || "").trim(),
  };
  const hasCompleteRecipient = Boolean(recipient.name && recipient.phone && recipient.address);
  if (
    !hasCompleteRecipient &&
    !(allowMissingRecipientWhenCodMatches && expectedRecipient && cod === normalizedExpectedCod)
  ) {
    throw fail(
      `NCM did not provide complete customer delivery details for replacement waybill ${ncmOrderId}.`,
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE",
      502,
    );
  }
  if (hasCompleteRecipient && expectedRecipient && !recipientMatches(label, expectedRecipient)) {
    throw fail(
      `NCM replacement waybill ${ncmOrderId} does not match the customer's original delivery recipient.`,
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH",
      502,
    );
  }
  if (cod === normalizedExpectedCod) {
    return {
      data: null,
      verifiedLabel: label,
      skipped: true,
      recipientVerificationSource: hasCompleteRecipient ? "NCM_LABEL" : "NCM_CREATE_REQUEST",
    };
  }

  const vendorReference = String(label.description?.vendor_orderid || "").trim();
  const payload = {
    pk: Number(ncmOrderId),
    ...recipient,
    ...(vendorReference ? { vendorOrderid: vendorReference } : {}),
    cod_charge: normalizedExpectedCod,
  };
  return redirectAndVerify({
    ncmOrderId,
    payload,
    recipient,
    expectedCod: normalizedExpectedCod,
    redirect,
    fetchLabel,
    failureCode: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
    allowRedirect,
    waybillRole: "REPLACEMENT",
  });
};

export const readNcmExchangeReplacementCod = async ({
  ncmOrderId,
  expectedRecipient,
  fetchLabel = getOrderLabel,
} = {}) => {
  const { label } = await readLabel(ncmOrderId, fetchLabel);
  const cod = codAmount(label);
  if (cod === null) {
    throw fail(
      `NCM did not provide a valid COD amount for replacement waybill ${ncmOrderId}.`,
      "NCM_EXCHANGE_COD_AMOUNT_UNAVAILABLE",
      502,
    );
  }
  if (expectedRecipient && !recipientMatches(label, expectedRecipient)) {
    throw fail(
      `NCM replacement waybill ${ncmOrderId} does not match the customer's original delivery recipient.`,
      "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH",
      502,
    );
  }
  return { cod, label };
};

export const ensureNcmExchangeReplacementHasZeroCod = (options = {}) =>
  ensureNcmExchangeReplacementCod({ ...options, expectedCod: 0 });

export const ensureNcmOrderCodAmount = async ({
  ncmOrderId,
  expectedCod = 0,
  redirect = redirectOrder,
  fetchLabel = getOrderLabel,
} = {}) => {
  const parsedOrderId = Number(ncmOrderId);
  const normalizedExpectedCod = Number(Number(expectedCod).toFixed(2));
  if (!Number.isSafeInteger(parsedOrderId) || parsedOrderId <= 0 ||
      !Number.isFinite(normalizedExpectedCod) || normalizedExpectedCod < 0) {
    throw fail("A valid NCM order ID and non-negative COD amount are required.", "NCM_ORDER_COD_INPUT_INVALID");
  }

  const { label } = await readLabel(parsedOrderId, fetchLabel);
  const currentCod = codAmount(label);
  if (currentCod === null) {
    throw fail(`NCM did not provide a valid COD amount for waybill ${parsedOrderId}.`, "NCM_ORDER_COD_UNAVAILABLE", 502);
  }
  const receiver = label.receiver || {};
  const recipient = {
    name: String(receiver.name || "").trim(),
    phone: String(receiver.phone || "").trim(),
    address: String(receiver.address || "").trim(),
  };
  if (!recipient.name || !recipient.phone || !recipient.address) {
    throw fail(`NCM did not provide complete customer details for waybill ${parsedOrderId}.`, "NCM_ORDER_RECIPIENT_INCOMPLETE", 502);
  }
  if (currentCod === normalizedExpectedCod) {
    return { data: null, verifiedLabel: label, skipped: true };
  }

  const vendorReference = String(label.description?.vendor_orderid || "").trim();
  return redirectAndVerify({
    ncmOrderId: parsedOrderId,
    payload: {
      pk: parsedOrderId,
      ...recipient,
      ...(vendorReference ? { vendorOrderid: vendorReference } : {}),
      cod_charge: normalizedExpectedCod,
    },
    recipient,
    expectedCod: normalizedExpectedCod,
    redirect,
    fetchLabel,
    failureCode: "NCM_ORDER_COD_UPDATE_FAILED",
    waybillRole: "CUSTOMER_DELIVERY",
  });
};

export const verifyNcmCodReceiptWindow = async ({
  ncmOrderId,
  fetchStatus = getOrderStatus,
} = {}) => {
  const parsedOrderId = Number(ncmOrderId);
  if (!Number.isSafeInteger(parsedOrderId) || parsedOrderId <= 0) {
    throw fail("A valid NCM order ID is required to verify the delivery state.", "NCM_ORDER_STATUS_INPUT_INVALID");
  }

  let response;
  try {
    response = await fetchStatus(parsedOrderId);
  } catch (error) {
    throw fail(
      `Could not verify whether NCM waybill ${parsedOrderId} has been sent for delivery: ${getNcmErrorMessage(error)}`,
      "NCM_COD_STATUS_LOOKUP_FAILED",
      502,
    );
  }
  const outerBody = response?.data ?? response;
  const responseBody = outerBody?.data ?? outerBody;
  const history = Array.isArray(responseBody)
    ? responseBody
    : Array.isArray(responseBody?.results)
      ? responseBody.results
      : Array.isArray(responseBody?.statuses)
        ? responseBody.statuses
        : responseBody && typeof responseBody === "object"
          ? [responseBody]
          : [];
  const latest = [...history].sort((left, right) => {
    const leftTime = new Date(left?.timestamp || left?.added_time || 0).getTime();
    const rightTime = new Date(right?.timestamp || right?.added_time || 0).getTime();
    return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime);
  })[0];
  const normalizeStatus = (value) => String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  const rawStatus = normalizeStatus(latest?.status);
  const rawEvent = normalizeStatus(latest?.event);
  const status = ["", "update received", "status changed", "order status changed"].includes(rawStatus)
    ? rawEvent
    : rawStatus || rawEvent;
  if (!status) {
    throw fail(
      `NCM returned no current status for waybill ${parsedOrderId}; reconcile the delivery before recording COD.`,
      "NCM_COD_STATUS_UNVERIFIED",
      502,
    );
  }

  const dispatchedStatuses = [
    "sent for delivery",
    "out for delivery",
    "customer not found",
    "delivery attempt failed",
    "undelivered",
    "delivered",
    "returned",
    "return requested",
  ];
  const alreadyDispatched = dispatchedStatuses.includes(status) ||
    dispatchedStatuses.includes(rawStatus) ||
    dispatchedStatuses.includes(rawEvent);
  if (alreadyDispatched) {
    throw fail(
      "COD can be recorded for an NCM order only before it is sent out for delivery.",
      "NCM_COD_RECEIPT_LOCKED",
      409,
    );
  }
  const stillInTransit = [
    "pickup order created",
    "drop off order created",
    "sent for pickup",
    "pickup complete",
    "pickup completed",
    "picked up",
    "order pickup",
    "dispatched",
    "order dispatched",
    "in transit",
    "arrived",
    "order arrived",
    "arrived at destination",
  ].includes(status) || status.startsWith("arrived at ");
  if (!stillInTransit) {
    throw fail(
      `NCM status "${status}" is not recognized as a pre-delivery state; reconcile the delivery before recording COD.`,
      "NCM_COD_STATUS_UNVERIFIED",
      502,
    );
  }
  return { status, dispatched: false };
};
