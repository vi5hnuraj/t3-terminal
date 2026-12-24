import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.VITE_T3_TERMINAL_API_PROXY_TARGET ?? "http://127.0.0.1:8788";
const proxyPrefixes = ["/auth", "/me", "/agent", "/runs", "/proof", "/metrics", "/health"];

export default defineConfig({
  envDir: "..",
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    // Same-origin API routes in development so auth cookies stay first-party.
    proxy: Object.fromEntries(
      proxyPrefixes.map((prefix) => [prefix, { target: apiTarget, changeOrigin: false }])
    )
  }
});
