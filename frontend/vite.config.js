import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const canonicalSiteUrl = env.VITE_SITE_URL || process.env.URL || "";

  return {
    plugins: [react()],
    define: {
      "import.meta.env.VITE_SITE_URL": JSON.stringify(canonicalSiteUrl),
    },
    server: { port: 5173 },
  };
});
