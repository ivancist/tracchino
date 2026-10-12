import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The e2e server (playwright.config.ts) runs on its own port and local state, wiped before every run: tests never
// pile data up in the dev database, nor depend on what is in it.
const e2eState = process.env.E2E_STATE;

export default defineConfig({
  plugins: [react(), cloudflare(e2eState ? { persistState: { path: e2eState } } : {})],
  server: { port: e2eState ? 5174 : 5173, strictPort: true },
});
