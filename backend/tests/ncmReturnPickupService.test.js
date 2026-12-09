import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNcmDistributorPickupRedirectPayload,
  ensureNcmExchangeReplacementCod,
  ensureNcmExchangeReplacementHasZeroCod,
  ensureNcmOrderCodAmount,
  redirectNcmReturnPickup,
  verifyNcmCodReceiptWindow,
} from "../services/ncmReturnPickupService.js";

const distributor = {
  name: "Distributor Business",
  phone: "9800000000",
  address: "Business office address",
  pickupAddress: "Warehouse Road, Ward 4",
  pickupContactName: "Warehouse Contact",
  pickupContactPhone: "9811111111",
  city: "Lalitpur",
  district: "Lalitpur",
  province: "Bagmati Province",
};

test("NCM exchange return-leg redirect uses the original distributor's registered address", () => {
  const payload = buildNcmDistributorPickupRedirectPayload({
    ncmOrderId: 1234,
    vendorReference: "JIYA-ORDER-1234",
    distributor,
  });

  assert.deepEqual(payload, {
    pk: 1234,
    name: "Warehouse Contact",
    phone: "9811111111",
    address: "Business office address, Lalitpur, Bagmati Province",
    vendorOrderid: "JIYA-ORDER-1234",
  });
  assert.doesNotMatch(payload.address, /Customer/);
  assert.doesNotMatch(payload.address, /Warehouse Road/);
});

test("exchange RTV redirect uses the distributor business name and phone", () => {
  const payload = buildNcmDistributorPickupRedirectPayload({
    ncmOrderId: 1234,
    vendorReference: "JIYA-ORDER-1234",
    distributor,
    useBusinessContact: true,
  });

  assert.equal(payload.name, "Distributor Business");
  assert.equal(payload.phone, "9800000000");
  assert.equal(payload.address, "Business office address, Lalitpur, Bagmati Province");
});

test("exchange RTV recipient requires the distributor's registered phone", () => {
  assert.throws(
    () => buildNcmDistributorPickupRedirectPayload({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor: { ...distributor, phone: "" },
      useBusinessContact: true,
    }),
    { code: "NCM_DISTRIBUTOR_PICKUP_PROFILE_INCOMPLETE" },
  );
});

test("NCM exchange return-leg redirect rejects an incomplete distributor pickup profile", () => {
  assert.throws(
    () => buildNcmDistributorPickupRedirectPayload({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor: { name: "Distributor", phone: "9800000000" },
    }),
    { code: "NCM_DISTRIBUTOR_PICKUP_PROFILE_INCOMPLETE", statusCode: 409 },
  );
});

test("NCM exchange return-leg redirect reports provider rejection instead of treating it as success", async () => {
  const calls = [];

  await assert.rejects(
    redirectNcmReturnPickup({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor,
      fetchLabel: async () => ({
        data: {
          orderid: 1234,
          cod_charge: 100,
          receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
        },
      }),
      redirect: async (payload) => {
        calls.push(payload);
        return {
          httpStatus: 200,
          data: { success: false, message: "Invalid pickup address" },
        };
      },
    }),
    { code: "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED", statusCode: 422 },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].address, "Business office address, Lalitpur, Bagmati Province");
});

test("NCM redirect HTTP 4xx is reported as a rejected request, not a bad gateway", async () => {
  await assert.rejects(
    redirectNcmReturnPickup({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor,
      codCharge: 0,
      fetchLabel: async () => ({
        data: {
          orderid: 1234,
          cod_charge: 100,
          receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
        },
      }),
      redirect: async () => {
        throw Object.assign(new Error("NCM request failed with HTTP 400"), { httpStatus: 400 });
      },
    }),
    {
      code: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
      statusCode: 422,
      redirectOutcome: "REJECTED",
    },
  );
});

test("exchange return pickup redirect normalizes COD while keeping the distributor pickup recipient", async () => {
  let label = {
    orderid: 1234,
    cod_charge: 100,
    receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
  };
  let payload;
  const result = await redirectNcmReturnPickup({
    ncmOrderId: 1234,
    vendorReference: "JIYA-ORDER-1234",
    distributor,
    codCharge: 0,
    fetchLabel: async () => ({ data: label }),
    redirect: async (request) => {
      payload = request;
      label = {
        orderid: 1234,
        cod_charge: 0,
        receiver: { name: request.name, phone: request.phone, address: request.address },
      };
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(payload.cod_charge, 0);
  assert.equal(payload.name, "Warehouse Contact");
  assert.equal(result.verifiedLabel.cod_charge, 0);
  assert.equal(result.skipped, false);
});

test("exchange return pickup redirect verifies the distributor business recipient", async () => {
  let label = {
    orderid: 1234,
    cod_charge: 100,
    receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
  };
  let payload;
  const result = await redirectNcmReturnPickup({
    ncmOrderId: 1234,
    vendorReference: "JIYA-ORDER-1234",
    distributor,
    codCharge: 0,
    useBusinessContact: true,
    fetchLabel: async () => ({ data: label }),
    redirect: async (request) => {
      payload = request;
      label = {
        orderid: 1234,
        cod_charge: 0,
        receiver: { name: request.name, phone: request.phone, address: request.address },
      };
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(payload.name, "Distributor Business");
  assert.equal(payload.phone, "9800000000");
  assert.equal(result.verifiedLabel.receiver.name, "Distributor Business");
});

test("exchange waybill retry does not repeat an unresolved carrier redirect", async () => {
  let redirects = 0;
  await assert.rejects(
    redirectNcmReturnPickup({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor,
      codCharge: 0,
      allowRedirect: false,
      fetchLabel: async () => ({
        data: {
          orderid: 1234,
          cod_charge: 100,
          receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
        },
      }),
      redirect: async () => {
        redirects += 1;
        return { httpStatus: 200, data: { message: "Redirected" } };
      },
    }),
    { code: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED", redirectOutcome: "UNRESOLVED" },
  );
  assert.equal(redirects, 0);
});

test("exchange replacement waybill already at zero COD is not redirected again", async () => {
  let redirects = 0;
  const result = await ensureNcmExchangeReplacementHasZeroCod({
    ncmOrderId: 5678,
    vendorReference: "JIYA-ORDER-1234",
    fetchLabel: async () => ({
      data: {
        orderid: 5678,
        cod_charge: 0,
        receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
      },
    }),
    redirect: async () => {
      redirects += 1;
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(result.skipped, true);
  assert.equal(redirects, 0);
});

test("exchange replacement COD is set to the approved price difference and verified", async () => {
  let label = {
    orderid: 5679,
    cod_charge: 0,
    receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
  };
  let payload;
  const result = await ensureNcmExchangeReplacementCod({
    ncmOrderId: 5679,
    expectedCod: 200,
    fetchLabel: async () => ({ data: label }),
    redirect: async (request) => {
      payload = request;
      label = { ...label, cod_charge: request.cod_charge };
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(payload.cod_charge, 200);
  assert.equal(result.verifiedLabel.cod_charge, 200);
  assert.equal(result.skipped, false);
});

test("exchange replacement COD already at the approved amount is not redirected again", async () => {
  let redirects = 0;
  const result = await ensureNcmExchangeReplacementCod({
    ncmOrderId: 5680,
    expectedCod: 200,
    fetchLabel: async () => ({
      data: {
        orderid: 5680,
        cod_charge: 200,
        receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
      },
    }),
    redirect: async () => {
      redirects += 1;
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(result.skipped, true);
  assert.equal(redirects, 0);
});

test("exchange replacement can use the recorded creation recipient when the NCM label omits it", async () => {
  let redirects = 0;
  const result = await ensureNcmExchangeReplacementCod({
    ncmOrderId: 5681,
    expectedCod: 50,
    expectedRecipient: {
      name: "Customer One",
      phone: "9800000001",
      address: "Kathmandu, Thamel Street",
    },
    allowMissingRecipientWhenCodMatches: true,
    fetchLabel: async () => ({
      data: { orderid: 5681, cod_charge: "50.00" },
    }),
    redirect: async () => {
      redirects += 1;
      return { httpStatus: 200, data: { message: "Redirected" } };
    },
  });

  assert.equal(result.skipped, true);
  assert.equal(result.recipientVerificationSource, "NCM_CREATE_REQUEST");
  assert.equal(redirects, 0);
});

test("exchange replacement still rejects an incomplete recipient when creation did not establish it", async () => {
  await assert.rejects(
    ensureNcmExchangeReplacementCod({
      ncmOrderId: 5682,
      expectedCod: 50,
      expectedRecipient: {
        name: "Customer One",
        phone: "9800000001",
        address: "Kathmandu, Thamel Street",
      },
      fetchLabel: async () => ({
        data: { orderid: 5682, cod_charge: "50.00" },
      }),
    }),
    { code: "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE" },
  );
});

test("customer NCM waybill COD update preserves recipient and verifies the new amount", async () => {
  let label = {
    orderid: 9012,
    cod_charge: 100,
    receiver: { name: "Customer", phone: "9800000000", address: "Customer address" },
    description: { vendor_orderid: "JIYA-ORDER-9012" },
  };
  let payload;
  const result = await ensureNcmOrderCodAmount({
    ncmOrderId: 9012,
    expectedCod: 0,
    fetchLabel: async () => ({ data: label }),
    redirect: async (request) => {
      payload = request;
      label = { ...label, cod_charge: request.cod_charge };
      return { httpStatus: 200, data: { message: "Updated" } };
    },
  });

  assert.deepEqual(payload, {
    pk: 9012,
    name: "Customer",
    phone: "9800000000",
    address: "Customer address",
    vendorOrderid: "JIYA-ORDER-9012",
    cod_charge: 0,
  });
  assert.equal(result.verifiedLabel.cod_charge, 0);
  assert.equal(result.skipped, false);
});

test("NCM COD receipt window allows arrival but blocks out-for-delivery status", async () => {
  const allowed = await verifyNcmCodReceiptWindow({
    ncmOrderId: 9012,
    fetchStatus: async () => ({
      data: [
        { status: "Pickup Order Created", added_time: "2026-12-01T10:00:00Z" },
        { status: "Arrived", added_time: "2026-12-01T12:00:00Z" },
      ],
    }),
  });
  assert.equal(allowed.dispatched, false);
  assert.equal(allowed.status, "arrived");

  await assert.rejects(verifyNcmCodReceiptWindow({
    ncmOrderId: 9012,
    fetchStatus: async () => ({
      data: [{ status: "Sent for Delivery", added_time: "2026-12-01T13:00:00Z" }],
    }),
  }), { code: "NCM_COD_RECEIPT_LOCKED", statusCode: 409 });
});

test("exchange replacement label must match the original customer before COD normalization", async () => {
  let redirects = 0;
  await assert.rejects(
    ensureNcmExchangeReplacementHasZeroCod({
      ncmOrderId: 5678,
      expectedRecipient: {
        name: "Customer",
        phone: "9800000000",
        address: "Original customer address",
      },
      fetchLabel: async () => ({
        data: {
          orderid: 5678,
          cod_charge: 100,
          receiver: { name: "Customer", phone: "9800000000", address: "Unexpected address" },
        },
      }),
      redirect: async () => {
        redirects += 1;
        return { httpStatus: 200, data: { message: "Redirected" } };
      },
    }),
    { code: "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH", statusCode: 502 },
  );
  assert.equal(redirects, 0);
});
