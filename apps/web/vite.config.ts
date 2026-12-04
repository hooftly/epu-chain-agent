import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the daemon runs on its own port and Vite proxies the API to it. Start the daemon
// with EPU_CHAIN_DEV_ORIGIN=http://127.0.0.1:5173 so it accepts the dev origin.
const daemon = process.env.EPU_CHAIN_URL ?? "http://127.0.0.1:4870";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: daemon,
        changeOrigin: true,
        configure: (proxy) => {
          // The daemon checks Origin against the dev origin; keep the browser's header.
          proxy.on("proxyReq", (req) => req.setHeader("host", new URL(daemon).host));
        },
      },
    },
  },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
