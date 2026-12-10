import assert from "node:assert/strict";
import cors from "cors";
import express from "express";
import test from "node:test";
import { createCorsOptions } from "../config/cors.js";
import { createApiErrorHandler } from "../middleware/apiErrorHandler.js";

test("CORS preflight completes before route authentication and rejects unknown origins as 403", async () => {
  const previousOrigins = process.env.CORS_ALLOWED_ORIGINS;
  process.env.CORS_ALLOWED_ORIGINS = "https://portal.example.com";

  const app = express();
  app.use(cors(createCorsOptions()));
  app.use((_req, res) => res.status(401).json({ success: false }));
  app.use(createApiErrorHandler({ warn() {}, error() {} }));

  const server = app.listen(0);
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/product/list`;
    const preflightHeaders = {
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,token",
    };

    const allowed = await fetch(url, {
      method: "OPTIONS",
      headers: { ...preflightHeaders, Origin: "https://portal.example.com" },
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://portal.example.com");
    assert.match(allowed.headers.get("access-control-allow-headers"), /authorization/i);
    assert.doesNotMatch(allowed.headers.get("access-control-allow-headers"), /request-signature/i);
    assert.equal(allowed.headers.get("access-control-max-age"), "600");
    assert.equal(allowed.headers.get("access-control-expose-headers"), "X-Correlation-ID");

    const rejected = await fetch(url, {
      method: "OPTIONS",
      headers: { ...preflightHeaders, Origin: "https://blocked.example.com" },
    });
    assert.equal(rejected.status, 403);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.code, "CORS_ORIGIN_DENIED");
  } finally {
    server.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.once("close", resolve));
    if (previousOrigins === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = previousOrigins;
  }
});
