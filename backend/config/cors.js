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
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return "";
    }
    return url.origin;
  } catch {
    return "";
  }
};

const parseOrigins = (value) =>
  String(value || "")
    .split(",")
    .map((item) => normalizeOrigin(item))
    .filter(Boolean);

export const getAllowedOrigins = () => {
  const configuredOrigins = [
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.ACCEPTED_URL,
    process.env.ADMIN_URL,
    process.env.FRONTEND_URL,
    process.env.MANUFACTURER_URL,
    process.env.MARKETING_URL,
  ];
  return [...new Set(configuredOrigins.flatMap(parseOrigins))];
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
  exposedHeaders: ["X-Correlation-ID"],
  credentials: true,
  maxAge: 600,
  optionsSuccessStatus: 204,
});
