import test from "node:test";
import assert from "node:assert/strict";
import {
  bookDistributorNcmOrders,
  canReapplyNcmSubmission,
  distributorNcmDeliveryWhere,
  holdDistributorOrderForDelivery,
  listDistributorNcmOrders,
  normalizeDistributorNcmStatusFilter,
} from "../services/distributorNcmService.js";

const makeHoldClient = ({
  assignmentStatus = "package_details_complete",
  deliveryType = "SELF_DELIVERY",
  notes = JSON.stringify({ packageWeight: 1 }),
  district = "Kaski",
  customerCity = "",
  customerProvince = "Gandaki Province",
  distributorCity = "Pokhara",
  distributorProvince = "Gandaki Province",
  distributorDistrict = "Kaski",
  hasDelivery = false,
  latestAttempt = null,
  dispatchedAt = null,
} = {}) => {
  const calls = [];
  const assignment = {
    id: "assignment-1",
    orderId: "order-1",
    distributorId: "distributor-1",
    status: assignmentStatus,
    deliveryType,
    notes,
    dispatchedAt,
  };
  const client = {
    orderAssignment: {
      findFirst: async () => assignment,
      updateMany: async (query) => {
        calls.push({ type: "assignment.updateMany", query });
        return { count: 1 };
      },
    },
    order: {
      findUnique: async () => ({
        id: "order-1",
        status: "Confirmed",
        address: { district, city: customerCity, province: customerProvince, deliveryType: "Door2Door" },
      }),
      update: async (query) => {
        calls.push({ type: "order.update", query });
        return query.data;
      },
    },
    distributor: {
      findUnique: async () => ({
        city: distributorCity,
        province: distributorProvince,
        district: distributorDistrict,
        locations: [],
      }),
    },
    deliveryOrder: {
      findUnique: async () => hasDelivery
        ? { id: "delivery-1", state: "SUBMISSION_FAILED", ncmOrderId: null }
        : null,
    },
    ncmRequestAttempt: {
      findFirst: async () => latestAttempt,
    },
    deliveryManifestStop: {
      updateMany: async (query) => {
        calls.push({ type: "manifestStop.updateMany", query });
        return { count: 1 };
      },
    },
    deliveryOtpChallenge: {
      updateMany: async (query) => {
        calls.push({ type: "deliveryOtpChallenge.updateMany", query });
        return { count: 1 };
      },
    },
    systemAuditOutbox: {
      create: async ({ data }) => {
        calls.push({ type: "audit.create", data });
        return { id: "audit-1" };
      },
    },
    $transaction: async (callback) => callback(client),
  };
  return { client, calls };
};

test("holding a packed distributor order stores selected delivery and on-hold status", async () => {
  const { client, calls } = makeHoldClient();
  const result = await holdDistributorOrderForDelivery({
    distributorId: "distributor-1",
    assignmentId: "assignment-1",
    deliveryType: "SELF_DELIVERY",
    client,
  });

  test("NCM order list shows outstanding COD after Admin-recorded partial payments", async () => {
    const assignment = {
      id: "assignment-1",
      orderId: "order-1",
      status: "on_hold",
      deliveryType: "NCM",
      notes: JSON.stringify({ deliveryOnHold: true }),
      assignedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const client = {
      orderAssignment: {
        findMany: async () => [assignment],
        count: async () => 1,
      },
      deliveryOrder: {
        findMany: async () => [],
        count: async () => 0,
      },
      order: {
        findMany: async () => [{
          id: "order-1",
          amount: 3230,
          deliveryFee: 50,
          locationPricingSnapshot: null,
          paymentMethod: "COD",
          payment: false,
          address: { district: "Kathmandu", city: "Kathmandu", province: "Bagmati" },
          items: [],
        }],
      },
      orderAdminPaymentReceipt: {
        groupBy: async () => [{ orderId: "order-1", _sum: { amount: "300.00" } }],
      },
      distributorCashEvent: { groupBy: async () => [] },
      distributor: {
        findUnique: async () => ({ city: "Kathmandu", province: "Bagmati", district: "Kathmandu", locations: [] }),
      },
    };

    const result = await listDistributorNcmOrders({
      distributorId: "distributor-1",
      type: "ON_HOLD",
      client,
    });

    assert.equal(result.orders.length, 1);
    assert.equal(result.orders[0].order.amount, 3230);
    assert.equal(result.orders[0].order.codAmountDue, "2980.00");
  });

  test("booked NCM order list shows the carrier's current COD amount", async () => {
    const assignment = {
      id: "assignment-1",
      orderId: "order-1",
      status: "on_hold",
      deliveryType: "NCM",
      notes: JSON.stringify({ deliveryOnHold: true }),
      assignedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const client = {
      orderAssignment: {
        findMany: async () => [assignment],
        count: async () => 1,
      },
      deliveryOrder: {
        findMany: async () => [{
          orderId: "order-1",
          ncmOrderId: "NCM-100",
          codAmount: "2980.00",
          state: "NCM_CREATED",
        }],
        count: async () => 1,
      },
      order: {
        findMany: async () => [{
          id: "order-1",
          amount: 3230,
          deliveryFee: 50,
          locationPricingSnapshot: null,
          paymentMethod: "COD",
          payment: false,
          address: { district: "Kathmandu", city: "Kathmandu", province: "Bagmati" },
          items: [],
        }],
      },
      orderAdminPaymentReceipt: {
        groupBy: async () => [{ orderId: "order-1", _sum: { amount: "300.00" } }],
      },
      distributorCashEvent: { groupBy: async () => [] },
      distributor: {
        findUnique: async () => ({ city: "Kathmandu", province: "Bagmati", district: "Kathmandu", locations: [] }),
      },
    };

    const result = await listDistributorNcmOrders({
      distributorId: "distributor-1",
      type: "ALL",
      client,
    });

    assert.equal(result.orders[0].order.codAmountDue, "2980.00");
  });

  test("switching a dispatched self-delivery order to NCM requires hub-return confirmation", async () => {
    const { client } = makeHoldClient({
      assignmentStatus: "on_the_way",
      deliveryType: "SELF_DELIVERY",
      dispatchedAt: new Date("2026-10-01T10:00:00Z"),
    });

    await assert.rejects(
      holdDistributorOrderForDelivery({
        distributorId: "distributor-1",
        assignmentId: "assignment-1",
        deliveryType: "NCM",
        client,
      }),
      { code: "SELF_DELIVERY_RETURN_CONFIRMATION_REQUIRED", statusCode: 409 },
    );
  });

  test("dispatch timestamp requires confirmation even if assignment status is unexpectedly reset", async () => {
    const { client } = makeHoldClient({
      assignmentStatus: "ready_for_pickup",
      deliveryType: "SELF_DELIVERY",
      dispatchedAt: new Date("2026-10-01T10:00:00Z"),
    });
    await assert.rejects(
      holdDistributorOrderForDelivery({
        distributorId: "distributor-1",
        assignmentId: "assignment-1",
        deliveryType: "NCM",
        client,
      }),
      { code: "SELF_DELIVERY_RETURN_CONFIRMATION_REQUIRED", statusCode: 409 },
    );
  });

  test("confirmed hub return allows a dispatched self-delivery order to switch to NCM", async () => {
    const { client, calls } = makeHoldClient({
      assignmentStatus: "on_the_way",
      deliveryType: "SELF_DELIVERY",
      dispatchedAt: new Date("2026-10-01T10:00:00Z"),
    });
    const result = await holdDistributorOrderForDelivery({
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      deliveryType: "NCM",
      confirmReturnedToHub: true,
      returnReason: "Customer requested delivery through the NCM network.",
      client,
    });

    assert.equal(result.success, true);
    assert.equal(result.deliveryType, "NCM");
    assert.equal(result.status, "on_hold");
    const assignmentUpdate = calls.find((call) => call.type === "assignment.updateMany");
    const nextNotes = JSON.parse(assignmentUpdate.query.data.notes);
    assert.equal(nextNotes.selfDeliveryReturnedToHubAt != null, true);
    assert.equal(nextNotes.selfDeliveryReturnReason, "Customer requested delivery through the NCM network.");
    assert.equal(calls.find((call) => call.type === "order.update").query.data.status, "Packing");
    assert.equal(calls.find((call) => call.type === "audit.create").data.event.action, "DISTRIBUTOR_SELF_DELIVERY_RETURNED_TO_HUB_SWITCHED_TO_NCM");
    assert.deepEqual(calls.find((call) => call.type === "manifestStop.updateMany").query.data, { status: "RESCHEDULED" });
    assert.deepEqual(calls.find((call) => call.type === "deliveryOtpChallenge.updateMany").query.data, {
      status: "SUPERSEDED",
      activeOrderKey: null,
    });
  });

  assert.equal(result.status, "on_hold");
  const assignmentUpdate = calls.find((call) => call.type === "assignment.updateMany");
  assert.equal(assignmentUpdate.query.data.status, "on_hold");
  assert.equal(assignmentUpdate.query.data.deliveryType, "SELF_DELIVERY");
  assert.equal(JSON.parse(assignmentUpdate.query.data.notes).deliveryOnHold, true);
  assert.equal(calls.find((call) => call.type === "order.update").query.data.fulfillmentStatus, "on_hold");
  assert.equal(calls.find((call) => call.type === "audit.create").data.event.action, "DISTRIBUTOR_ORDER_HELD_FOR_DELIVERY");
});

test("holding a self-delivery order rejects a customer outside the distributor district", async () => {
  const { client } = makeHoldClient({ district: "Dharan", customerCity: "Dharan" });
  await assert.rejects(
    holdDistributorOrderForDelivery({
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      deliveryType: "SELF_DELIVERY",
      client,
    }),
    { code: "SELF_DELIVERY_DISTRICT_MISMATCH", statusCode: 409 },
  );
});

test("holding a self-delivery order accepts the same city when the district fields differ", async () => {
  const { client, calls } = makeHoldClient({
    district: "Bhaktapur",
    customerCity: "Kathmandu",
    distributorCity: "kathmandu",
  });
  const result = await holdDistributorOrderForDelivery({
    distributorId: "distributor-1",
    assignmentId: "assignment-1",
    deliveryType: "SELF_DELIVERY",
    client,
  });
  assert.equal(result.status, "on_hold");
  assert.equal(calls.find((call) => call.type === "assignment.updateMany").query.data.deliveryType, "SELF_DELIVERY");
});

test("holding a self-delivery order rejects a same-city match across provinces", async () => {
  const { client } = makeHoldClient({
    district: "Sunsari",
    customerCity: "Pokhara",
    customerProvince: "Koshi Province",
    distributorCity: "Pokhara",
    distributorProvince: "Gandaki Province",
  });
  await assert.rejects(
    holdDistributorOrderForDelivery({
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      deliveryType: "SELF_DELIVERY",
      client,
    }),
    { code: "SELF_DELIVERY_DISTRICT_MISMATCH", statusCode: 409 },
  );
});

test("bulk NCM booking only accepts orders explicitly held for NCM", async () => {
  const { client } = makeHoldClient({
    assignmentStatus: "package_details_complete",
    deliveryType: "NCM",
  });
  const result = await bookDistributorNcmOrders({
    distributorId: "distributor-1",
    assignmentIds: ["assignment-1"],
    client,
  });
  assert.equal(result.success, false);
  assert.equal(result.results[0].code, "NCM_ORDER_NOT_ON_HOLD");
});

test("bulk NCM booking saves and submits the selected door-to-hub method", async () => {
  const { client, calls } = makeHoldClient({
    assignmentStatus: "on_hold",
    deliveryType: "NCM",
    notes: JSON.stringify({ deliveryOnHold: true, packageWeight: 1 }),
    district: "Parbat",
    customerCity: "Kusma",
  });
  let preparedOptions;
  const result = await bookDistributorNcmOrders({
    distributorId: "distributor-1",
    assignmentIds: ["assignment-1"],
    deliveryTypes: { "assignment-1": "Door2Branch" },
    client,
    prepareDelivery: async (options) => {
      preparedOptions = options;
      return { delivery: { id: "delivery-1" } };
    },
    submitDelivery: async (deliveryId) => ({ id: deliveryId, deliveryType: "Door2Branch" }),
  });

  assert.equal(result.success, true);
  assert.equal(preparedOptions.orderId, "order-1");
  assert.deepEqual(calls.find((call) => call.type === "order.update").query.data.address, {
    district: "Parbat",
    city: "Kusma",
    province: "Gandaki Province",
    deliveryType: "Door2Branch",
  });
  assert.equal(result.results[0].delivery.deliveryType, "Door2Branch");
});

test("bulk NCM booking rejects door-to-hub for a local distributor destination", async () => {
  const { client, calls } = makeHoldClient({
    assignmentStatus: "on_hold",
    deliveryType: "NCM",
    notes: JSON.stringify({ deliveryOnHold: true }),
    district: "Kaski",
    customerCity: "Pokhara",
  });
  const result = await bookDistributorNcmOrders({
    distributorId: "distributor-1",
    assignmentIds: ["assignment-1"],
    deliveryTypes: { "assignment-1": "Door2Branch" },
    client,
  });

  assert.equal(result.success, false);
  assert.equal(result.results[0].code, "LOCAL_DELIVERY_TYPE_UNAVAILABLE");
  assert.equal(calls.some((call) => call.type === "order.update"), false);
});

test("bulk NCM booking treats Kathmandu Valley districts as local", async () => {
  const { client } = makeHoldClient({
    assignmentStatus: "on_hold",
    deliveryType: "NCM",
    notes: JSON.stringify({ deliveryOnHold: true }),
    district: "Bhaktapur",
    customerCity: "Bhaktapur",
    distributorCity: "Kathmandu",
    distributorDistrict: "Kathmandu",
    customerProvince: "Bagmati Province",
    distributorProvince: "Bagmati Province",
  });
  const result = await bookDistributorNcmOrders({
    distributorId: "distributor-1",
    assignmentIds: ["assignment-1"],
    deliveryTypes: { "assignment-1": "Door2Branch" },
    client,
  });

  assert.equal(result.results[0].code, "LOCAL_DELIVERY_TYPE_UNAVAILABLE");
});

test("NCM reapplication is available for failed submissions without admin review", () => {
  const failedDelivery = { state: "SUBMISSION_FAILED", ncmOrderId: null };
  assert.equal(canReapplyNcmSubmission(failedDelivery), true);
  assert.equal(canReapplyNcmSubmission({ ...failedDelivery, ncmOrderId: 123 }), false);
  assert.equal(canReapplyNcmSubmission({ ...failedDelivery, state: "NCM_CREATED" }), false);
});

test("failed NCM booking with unknown handoff is not rejected for requiring admin review", async () => {
  const { client } = makeHoldClient({
    assignmentStatus: "package_details_complete",
    deliveryType: "NCM",
    hasDelivery: true,
    latestAttempt: { result: "UNKNOWN" },
  });
  const result = await bookDistributorNcmOrders({
    distributorId: "distributor-1",
    assignmentIds: ["assignment-1"],
    client,
  });
  assert.equal(result.success, false);
  assert.notEqual(result.results[0].code, "NCM_ORDER_NOT_ON_HOLD");
});

test("NCM carrier status filter options map to the normalized persisted states", () => {
  assert.deepEqual(normalizeDistributorNcmStatusFilter("Sent for Pickup"), ["Pickup Order Created"]);
  assert.deepEqual(normalizeDistributorNcmStatusFilter("Drop off Order Created"), ["Pickup Order Created"]);
  assert.deepEqual(normalizeDistributorNcmStatusFilter("In Transit"), ["Dispatched"]);
  assert.deepEqual(normalizeDistributorNcmStatusFilter("Out for Delivery"), ["Sent for Delivery"]);
  assert.equal(normalizeDistributorNcmStatusFilter("Unknown"), null);
});

test("NCM delivery views separate failed, active booked, and delivered orders", () => {
  assert.deepEqual(distributorNcmDeliveryWhere("FAILED"), {
    state: "SUBMISSION_FAILED",
    ncmOrderId: null,
  });
  assert.deepEqual(distributorNcmDeliveryWhere("BOOKED"), {
    state: { not: "DELIVERED" },
    ncmOrderId: { not: null },
  });
  assert.deepEqual(distributorNcmDeliveryWhere("DELIVERED"), {
    state: "DELIVERED",
    ncmOrderId: { not: null },
  });
});
