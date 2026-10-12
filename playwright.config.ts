import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL: "http://localhost:5174", trace: "retain-on-failure" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"] } },
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
  ],
  // Its own server and local state (see vite.config.ts), recreated and migrated on every run; the dev server on 5173 is untouched.
  webServer: {
    command:
      "rm -rf .wrangler/e2e && npx wrangler d1 migrations apply tracchino --local --persist-to .wrangler/e2e && E2E_STATE=.wrangler/e2e npx vite",
    url: "http://localhost:5174",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
