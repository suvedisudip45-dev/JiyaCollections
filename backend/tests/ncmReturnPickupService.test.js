import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNcmDistributorPickupRedirectPayload,
  redirectNcmReturnPickup,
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

test("NCM return redirect uses distributor pickup details, not the customer or business address", () => {
  const payload = buildNcmDistributorPickupRedirectPayload({
    ncmOrderId: 1234,
    vendorReference: "JIYA-ORDER-1234",
    distributor,
  });

  assert.deepEqual(payload, {
    pk: 1234,
    name: "Warehouse Contact",
    phone: "9811111111",
    address: "Warehouse Road, Ward 4, Lalitpur, Bagmati Province",
    vendorOrderid: "JIYA-ORDER-1234",
  });
  assert.doesNotMatch(payload.address, /Business office address|Customer/);
});

test("NCM return redirect rejects an incomplete distributor pickup profile", () => {
  assert.throws(
    () => buildNcmDistributorPickupRedirectPayload({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor: { name: "Distributor", phone: "9800000000" },
    }),
    { code: "NCM_DISTRIBUTOR_PICKUP_PROFILE_INCOMPLETE", statusCode: 409 },
  );
});

test("NCM return redirect reports provider rejection instead of treating it as success", async () => {
  const calls = [];

  await assert.rejects(
    redirectNcmReturnPickup({
      ncmOrderId: 1234,
      vendorReference: "JIYA-ORDER-1234",
      distributor,
      redirect: async (payload) => {
        calls.push(payload);
        return {
          httpStatus: 200,
          data: { success: false, message: "Invalid pickup address" },
        };
      },
    }),
    { code: "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED", statusCode: 502 },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].address, "Warehouse Road, Ward 4, Lalitpur, Bagmati Province");
});
