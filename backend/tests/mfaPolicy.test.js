import assert from "node:assert/strict";
import test from "node:test";
import { isMfaEnforced, requiresMfa } from "../security/mfaPolicy.js";

test("customer login does not require OTP-based MFA", () => {
  assert.equal(requiresMfa("CUSTOMER"), false);
  assert.equal(isMfaEnforced("CUSTOMER", { MFA_ENABLED: "true" }), false);
});

test("privileged portal login still requires OTP-based MFA by default", () => {
  for (const portal of ["ADMIN", "MARKETING_PARTNER", "MANUFACTURER", "DISTRIBUTOR", "DRIVER"]) {
    assert.equal(requiresMfa(portal), true);
    assert.equal(isMfaEnforced(portal, { MFA_ENABLED: "true" }), true);
  }
});
