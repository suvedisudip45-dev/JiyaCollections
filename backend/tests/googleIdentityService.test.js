import test from "node:test";
import assert from "node:assert/strict";
import { verifyGoogleIdToken } from "../services/googleIdentityService.js";

test("Google ID tokens must match the configured client and verified issuer/email", async () => {
  const identity = await verifyGoogleIdToken("provider-id-token", {
    clientId: "customer-client-id",
    oauthClient: {
      verifyIdToken: async ({ idToken, audience }) => {
        assert.equal(idToken, "provider-id-token");
        assert.equal(audience, "customer-client-id");
        return {
          getPayload: () => ({
            aud: "customer-client-id",
            iss: "https://accounts.google.com",
            sub: "google-subject",
            email: "Customer@Example.com",
            email_verified: "true",
            name: "Customer Example",
            given_name: "Customer",
            family_name: "Example",
          }),
        };
      },
    },
  });

  assert.deepEqual(identity, {
    email: "customer@example.com",
    name: "Customer Example",
    firstName: "Customer",
    lastName: "Example",
  });
});

test("Google ID tokens with an untrusted audience or unverified email are rejected", async () => {
  await assert.rejects(
    verifyGoogleIdToken("provider-id-token", {
      clientId: "customer-client-id",
      oauthClient: {
        verifyIdToken: async () => ({
          getPayload: () => ({
            aud: "different-client-id",
            iss: "accounts.google.com",
            sub: "google-subject",
            email: "customer@example.com",
            email_verified: false,
          }),
        }),
      },
    }),
    { code: "GOOGLE_CREDENTIAL_INVALID", statusCode: 401 },
  );
});

test("Google ID token verification fails closed when the provider is unavailable", async () => {
  await assert.rejects(
    verifyGoogleIdToken("provider-id-token", {
      clientId: "customer-client-id",
      oauthClient: {
        verifyIdToken: async () => {
          const error = new Error("network unavailable");
          error.code = "ECONNRESET";
          throw error;
        },
      },
    }),
    { code: "GOOGLE_IDENTITY_PROVIDER_UNAVAILABLE", statusCode: 503 },
  );
});
