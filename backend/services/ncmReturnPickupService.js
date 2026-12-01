import {
  getNcmErrorMessage,
  getNcmResponseRejection,
  redirectOrder,
} from "./ncmClient.js";

const fail = (message, code, statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

export const NCM_DISTRIBUTOR_PICKUP_SELECT = {
  name: true,
  phone: true,
  address: true,
  street: true,
  city: true,
  province: true,
  district: true,
  pickupAddress: true,
  pickupContactName: true,
  pickupContactPhone: true,
};

export const getDistributorNcmPickupRecipient = (distributor) => {
  const name = String(distributor?.pickupContactName || distributor?.name || "").trim();
  const phone = String(distributor?.pickupContactPhone || distributor?.phone || "").trim();
  const pickupAddress = String(
    distributor?.pickupAddress || distributor?.street || distributor?.address || "",
  ).trim();
  const addressParts = pickupAddress
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  for (const part of [distributor?.city, distributor?.district, distributor?.province]) {
    const normalizedPart = String(part || "").trim();
    if (
      normalizedPart &&
      !addressParts.some((existing) => existing.toLowerCase() === normalizedPart.toLowerCase())
    ) {
      addressParts.push(normalizedPart);
    }
  }

  const address = addressParts.join(", ");
  if (!name || !phone || !address) {
    throw fail(
      "Configure the assigned distributor's pickup contact, phone, and address before submitting this NCM return.",
      "NCM_DISTRIBUTOR_PICKUP_PROFILE_INCOMPLETE",
    );
  }

  return { name, phone, address };
};

export const buildNcmDistributorPickupRedirectPayload = ({
  ncmOrderId,
  vendorReference,
  distributor,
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
    ...getDistributorNcmPickupRecipient(distributor),
    vendorOrderid: normalizedVendorReference,
  };
};

export const redirectNcmReturnPickup = async ({
  ncmOrderId,
  vendorReference,
  distributor,
  redirect = redirectOrder,
} = {}) => {
  const payload = buildNcmDistributorPickupRedirectPayload({
    ncmOrderId,
    vendorReference,
    distributor,
  });

  let response;
  try {
    response = await redirect(payload);
  } catch (error) {
    throw Object.assign(
      new Error(`Could not update the NCM return pickup address: ${getNcmErrorMessage(error)}`),
      {
        code: "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED",
        statusCode: 502,
        httpStatus: error.httpStatus || null,
        response: error.response || null,
        attemptHistory: error.attemptHistory || [],
      },
    );
  }

  if (!response || !Object.hasOwn(response, "data")) {
    throw Object.assign(
      new Error("NCM returned no result for the return pickup address update."),
      {
        code: "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED",
        statusCode: 502,
      },
    );
  }

  const rejection = getNcmResponseRejection(response?.data);
  if (rejection) {
    throw Object.assign(
      new Error(`Could not update the NCM return pickup address: ${rejection}`),
      {
        code: "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED",
        statusCode: 502,
        httpStatus: response.httpStatus || null,
        response: response.data,
        attemptHistory: response.attemptHistory || [],
      },
    );
  }

  return response;
};
