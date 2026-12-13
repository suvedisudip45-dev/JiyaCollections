import test from "node:test";
import assert from "node:assert/strict";
import {
  exchangeGoogleAuthorizationCode,
  fetchGoogleProfileDetails,
  verifyGoogleIdToken,
} from "../services/googleIdentityService.js";

test("Google authorization codes are exchanged server-side using the client secret and origin", async () => {
  let tokenRequest;
  const oauthClient = {
    getToken: async (request) => {
      tokenRequest = request;
      return {
        tokens: {
          id_token: "verified-id-token",
          access_token: "people-api-token",
        },
      };
    },
    verifyIdToken: async ({ idToken, audience }) => {
      assert.equal(idToken, "verified-id-token");
      assert.equal(audience, "customer-client-id");
      return {
        getPayload: () => ({
          aud: "customer-client-id",
          iss: "https://accounts.google.com",
          sub: "google-subject",
          email: "customer@example.com",
          email_verified: true,
          given_name: "Customer",
          family_name: "Example",
        }),
      };
    },
  };

  const result = await exchangeGoogleAuthorizationCode("one-time-code", {
    clientId: "customer-client-id",
    clientSecret: "server-only-secret",
    redirectUri: "http://localhost:5173/",
    oauthClient,
  });

  assert.deepEqual(tokenRequest, {
    code: "one-time-code",
    redirect_uri: "http://localhost:5173",
  });
  assert.equal(result.identity.email, "customer@example.com");
  assert.equal(result.idToken, "verified-id-token");
  assert.equal(result.accessToken, "people-api-token");
});

test("Google authorization code exchange rejects missing secrets and non-origin redirects", async () => {
  await assert.rejects(
    exchangeGoogleAuthorizationCode("one-time-code", {
      clientId: "customer-client-id",
      clientSecret: "",
      redirectUri: "http://localhost:5173",
    }),
    { code: "GOOGLE_AUTH_NOT_CONFIGURED", statusCode: 503 },
  );
  await assert.rejects(
    exchangeGoogleAuthorizationCode("one-time-code", {
      clientId: "customer-client-id",
      clientSecret: "server-only-secret",
      redirectUri: "http://localhost:5173/path",
      oauthClient: {},
    }),
    { code: "GOOGLE_REDIRECT_ORIGIN_INVALID", statusCode: 400 },
  );
});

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
    subject: "google-subject",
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

test("Google People profile details are accepted only for the verified ID-token subject", async () => {
  const requests = [];
  const response = (payload) => ({
    ok: true,
    status: 200,
    json: async () => payload,
  });
  const profile = await fetchGoogleProfileDetails({
    accessToken: "mock-access-token",
    identity: { subject: "google-subject", email: "customer@example.com" },
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), authorization: options.headers.Authorization });
      if (String(url).includes("openidconnect.googleapis.com")) {
        return response({ sub: "google-subject" });
      }
      return response({
        phoneNumbers: [
          { value: "+977 9800000000", metadata: { primary: true } },
          { value: "+977 9811111111" },
        ],
        genders: [{ value: "female", metadata: { primary: true } }],
      });
    },
  });

  assert.deepEqual(profile, { phone: "+977 9800000000", gender: "FEMALE" });
  assert.equal(requests.length, 2);
  assert.ok(requests[1].url.includes("personFields=phoneNumbers%2Cgenders"));
  assert.ok(requests.every(({ authorization }) => authorization === "Bearer mock-access-token"));
});

test("Google People profile lookup stops when access token belongs to another account", async () => {
  let requests = 0;
  await assert.rejects(
    fetchGoogleProfileDetails({
      accessToken: "mock-access-token",
      identity: { subject: "verified-subject", email: "customer@example.com" },
      fetchImpl: async () => {
        requests += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ sub: "different-subject" }),
        };
      },
    }),
    { code: "GOOGLE_PROFILE_IDENTITY_MISMATCH", statusCode: 401 },
  );
  assert.equal(requests, 1);
});

test("missing Google People fields remain optional for manual signup", async () => {
  const profile = await fetchGoogleProfileDetails({
    accessToken: "mock-access-token",
    identity: { subject: "google-subject", email: "customer@example.com" },
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      json: async () => String(url).includes("openidconnect.googleapis.com")
        ? { sub: "google-subject" }
        : {},
    }),
  });

  assert.deepEqual(profile, { phone: null, gender: null });
});
