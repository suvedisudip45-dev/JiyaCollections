import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const validateBackendUrl = (value, mode) => {
  const backendUrl = String(value || "").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(backendUrl);
  } catch {
    throw new Error("VITE_BACKEND_URL must be an absolute backend URL.");
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("VITE_BACKEND_URL must use HTTP or HTTPS.");
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.pathname !== "/" || parsedUrl.search || parsedUrl.hash) {
    throw new Error("VITE_BACKEND_URL must be an origin without credentials, path, query, or fragment.");
  }
  if (mode === "production" && parsedUrl.protocol !== "https:") {
    throw new Error("VITE_BACKEND_URL must use HTTPS for production builds.");
  }
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  validateBackendUrl(env.VITE_BACKEND_URL, mode);
  const canonicalSiteUrl = env.VITE_SITE_URL || process.env.URL || "";

  return {
    plugins: [react()],
    define: {
      "import.meta.env.VITE_SITE_URL": JSON.stringify(canonicalSiteUrl),
    },
    server: { port: 5173 },
  };
});
