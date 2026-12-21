import { defineConfig } from "@playwright/test";

// The webhooks screen's own Playwright run (run.sh starts the engine and the admin it needs). It uses the browser Playwright installed unless CHROMIUM_PATH names one.
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:4879",
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } } : {}),
    trace: "retain-on-failure",
  },
});
