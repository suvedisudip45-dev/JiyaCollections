const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:5176",
];

export const ALLOWED_CORS_HEADERS = [
  "Content-Type",
  "Authorization",
  "token",
  "adminToken",
  "manufacturerToken",
  "distributorToken",
  "x-requested-with",
  "x-correlation-id",
  "idempotency-key",
  "Request-Signature",
  "request-signature",
  "x-request-signature",
];

const normalizeOrigin = (value) => {
  if (!value) return "";
  return String(value).trim().replace(/\/+$/, "");
};

const parseOrigins = (value) =>
  String(value || "")
    .split(",")
    .map((item) => normalizeOrigin(item))
    .filter(Boolean);

export const getAllowedOrigins = () => {
  const origins = [
    ...DEFAULT_ALLOWED_ORIGINS,
    ...parseOrigins(process.env.CORS_ALLOWED_ORIGINS),
  ];

  return [...new Set(origins.filter(Boolean))];
};

const LOCALHOST_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/i;

export const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const normalizedOrigin = normalizeOrigin(origin);
  if (LOCALHOST_ORIGIN_REGEX.test(normalizedOrigin)) {
    return true;
  }
  return getAllowedOrigins().includes(normalizedOrigin);
};

export const createCorsOptions = () => ({
  origin: (origin, callback) => {
    if (!origin || isOriginAllowed(origin)) return callback(null, true);

    const error = new Error("Origin is not allowed by CORS.");
    error.code = "CORS_ORIGIN_DENIED";
    error.statusCode = 403;
    return callback(error);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ALLOWED_CORS_HEADERS,
  credentials: true,
});
