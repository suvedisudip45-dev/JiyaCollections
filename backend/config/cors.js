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
  return [...new Set(parseOrigins(process.env.CORS_ALLOWED_ORIGINS))];
};

export const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const normalizedOrigin = normalizeOrigin(origin);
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
