import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Everything server-side is proxied to the unified dev server (dev:local),
// so cookies stay same-origin and no CORS is needed in development.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://localhost:8788",
      "/v1": "http://localhost:8788",
      "/dev": "http://localhost:8788",
      "/admin": "http://localhost:8788",
    },
  },
});
