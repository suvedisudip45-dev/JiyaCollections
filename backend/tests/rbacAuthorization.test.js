import test from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_ROUTE_PERMISSIONS,
  ADMIN_SECTION_PERMISSIONS,
  canAccessAdminRoute,
} from "../../admin/src/auth/adminRoutePermissions.js";
import { createAuthorize } from "../middleware/authorize.js";
import { requireRole } from "../middleware/unifiedAuth.js";
import { deactivateAccountRole, hasPermission, resolveAccountPermissions } from "../services/rbacService.js";
import { accountHasWorkspaceRole, getAccountWorkspaceRoles } from "../services/authService.js";

const invoke = (middleware, req) => new Promise((resolve) => {
  const response = {
    status: (code) => ({
      json: (body) => resolve({ code, body }),
    }),
  };
  middleware(req, response, () => resolve({ code: 200 }));
});
const ignoreAudit = async () => {};

test("resolveAccountPermissions returns only active mapped permissions", async () => {
  const calls = [];
  const client = {
    rolePermissionMapping: {
      findMany: async (query) => {
        calls.push(query);
        return [
          { permission: { code: "product:create" } },
          { permission: { code: "ALL:FUNCTION" } },
        ];
      },
    },
  };
  const permissions = await resolveAccountPermissions("account-1", { client, principalRole: "ADMIN" });

  assert.deepEqual([...permissions].sort(), ["all:function", "product:create"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].where.role.accounts.some.accountId, "account-1");
  assert.equal(calls[0].where.role.portalScope, "ADMIN");
  const customerPermissions = await resolveAccountPermissions("account-1", { client, principalRole: "CUSTOMER" });
  assert.deepEqual([...customerPermissions].sort(), ["all:function", "product:create"]);
  assert.equal(calls[1].where.role.code.not, "ADMIN");
  assert.equal(calls[1].where.role.portalScope, "CUSTOMER");
  assert.equal(hasPermission(permissions, "product:create"), true);
  assert.equal(hasPermission(permissions, "finance:read"), true);
});

test("permission cache is isolated by active workspace role", async () => {
  const cache = new Map();
  const client = {
    rolePermissionMapping: {
      findMany: async ({ where }) => [{ permission: { code: `${where.role.portalScope.toLowerCase()}:read` } }],
    },
  };

  const manufacturer = await resolveAccountPermissions("shared-account", {
    client,
    cache,
    principalRole: "MANUFACTURER",
  });
  const distributor = await resolveAccountPermissions("shared-account", {
    client,
    cache,
    principalRole: "DISTRIBUTOR",
  });

  test("custom roles grant their configured workspace scope", () => {
    const account = {
      role: "ADMIN",
      roleMappings: [{
        isActive: true,
        role: { code: "FINANCE_ADMIN", portalScope: "ADMIN", isActive: true },
      }],
    };

    assert.deepEqual(getAccountWorkspaceRoles(account), ["ADMIN"]);
    assert.equal(accountHasWorkspaceRole(account, "ADMIN"), true);
  });

  assert.deepEqual([...manufacturer], ["manufacturer:read"]);
  assert.deepEqual([...distributor], ["distributor:read"]);
  assert.equal(cache.size, 2);
});

test("deactivateAccountRole centralizes role-mapping changes", async () => {
  let updateQuery;
  const result = await deactivateAccountRole("account-1", "distributor", {
    client: {
      role: {
        findUnique: async (query) => {
          assert.deepEqual(query, { where: { code: "DISTRIBUTOR" }, select: { id: true } });
          return { id: "role-1" };
        },
      },
      authAccountRoleMapping: {
        updateMany: async (query) => {
          updateQuery = query;
          return { count: 1 };
        },
      },
    },
  });

  assert.deepEqual(updateQuery, {
    where: { accountId: "account-1", roleId: "role-1" },
    data: { isActive: false },
  });
  assert.deepEqual(result, { count: 1 });
});

test("authorize allows, denies, caches, and fails closed", async () => {
  let resolverCalls = 0;
  let resolvedRole;
  const resolver = async (accountId, { cache, principalRole }) => {
    resolverCalls += 1;
    resolvedRole = principalRole;
    if (!cache.has(accountId)) cache.set(accountId, new Set(["product:create"]));
    return cache.get(accountId);
  };
  const middleware = createAuthorize(resolver)("product:create");
  const request = { auth: { accountId: "account-1", role: "CUSTOMER" } };

  assert.equal((await invoke(middleware, request)).code, 200);
  assert.equal(resolvedRole, "CUSTOMER");
  assert.equal((await invoke(middleware, request)).code, 200);
  assert.equal(resolverCalls, 2);

  const denied = await invoke(createAuthorize(async () => new Set(), ignoreAudit)("product:create"), {
    auth: { accountId: "account-2" },
  });
  assert.equal(denied.code, 403);

  let deniedEvent;
  const auditedDenied = await invoke(createAuthorize(async () => new Set(), async (actor, event) => {
    deniedEvent = { actor, event };
  })("product:delete"), {
    auth: { accountId: "account-4", role: "MANUFACTURER" },
    method: "DELETE",
    originalUrl: "/api/products/123?include=private",
    ip: "203.0.113.7",
    correlationId: "request-1",
    headers: { "user-agent": "test-agent" },
  });
  assert.equal(auditedDenied.code, 403);
  assert.equal(deniedEvent.actor.actorId, "account-4");
  assert.equal(deniedEvent.actor.correlationId, "request-1");
  assert.deepEqual(deniedEvent.event.afterState, {
    requiredPermissions: ["product:delete"],
    method: "DELETE",
    path: "/api/products/123",
  });

  const missingAuth = await invoke(middleware, {});
  assert.equal(missingAuth.code, 401);

  const unavailable = await invoke(createAuthorize(async () => {
    throw new Error("database unavailable");
  })("product:create"), { auth: { accountId: "account-3" } });
  assert.equal(unavailable.code, 500);
});

test("dual-role manufacturer authorization includes distributor permissions", async () => {
  const resolvedRoles = [];
  const middleware = createAuthorize(async (_accountId, { principalRole }) => {
    resolvedRoles.push(principalRole);
    return new Set(principalRole === "DISTRIBUTOR" ? ["transfer:distributor_request"] : ["manufacturer:profile_read"]);
  }, ignoreAudit)("transfer:distributor_request");

  const result = await invoke(middleware, {
    auth: {
      accountId: "shared-account",
      role: "MANUFACTURER",
      roles: ["MANUFACTURER", "DISTRIBUTOR"],
    },
  });

  assert.equal(result.code, 200);
  assert.deepEqual(resolvedRoles.sort(), ["DISTRIBUTOR", "MANUFACTURER"]);
});

test("requireRole uses the centralized mapped role context", async () => {
  assert.equal(
    (await invoke(requireRole("MANUFACTURER"), {
      auth: { role: "CUSTOMER", roles: ["CUSTOMER", "MANUFACTURER"] },
    })).code,
    200
  );

  const denied = await invoke(requireRole("ADMIN"), {
    auth: { role: "CUSTOMER", roles: ["CUSTOMER", "MANUFACTURER"] },
  });
  assert.equal(denied.code, 403);
});

test("required password rotation permits only the Admin password-change permission", async () => {
  let resolverCalls = 0;
  const permissionResolver = async () => {
    resolverCalls += 1;
    return new Set();
  };
  const request = {
    auth: { accountId: "admin-1", role: "ADMIN", mustChangePassword: true },
  };

  assert.equal((await invoke(createAuthorize(permissionResolver)("admin:change_password"), request)).code, 200);
  assert.equal(resolverCalls, 0);

  const denied = await invoke(createAuthorize(permissionResolver, ignoreAudit)("access:admin_users_read"), request);
  assert.equal(denied.code, 403);
  assert.equal(resolverCalls, 1);
});

test("combo bundle management permissions are exposed to the admin route map", () => {
  assert.deepEqual(ADMIN_ROUTE_PERMISSIONS["/combo-bundles"], ["combo_bundle:create", "combo_bundle:update", "combo_bundle:delete"]);
});

test("Admin expenses route and finance section include direct-income read permission", () => {
  assert.equal(ADMIN_ROUTE_PERMISSIONS["/expenses"].includes("finance:income_read"), true);
  assert.equal(ADMIN_SECTION_PERMISSIONS.finance.includes("finance:income_read"), true);
});

test("Admin route access fails closed when permission mapping is missing", () => {
  assert.equal(canAccessAdminRoute(undefined, () => true), false);
  assert.equal(canAccessAdminRoute([], () => true), false);
  assert.equal(canAccessAdminRoute(["finance:dashboard_read"], (permissions) =>
    permissions.includes("finance:dashboard_read")
  ), true);
});