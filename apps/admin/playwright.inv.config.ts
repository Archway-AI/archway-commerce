import { defineConfig } from "@playwright/test";

// The INV lane's e2e: only inv-*.spec.ts, against the servers inv-dev.sh starts (admin 4884, engine 4784). Leave CHROMIUM_PATH unset to use the
// revision Playwright installed under ~/Library/Caches/ms-playwright; set it to point at another Chromium.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /inv-.*\.spec\.ts$/,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:4884",
    headless: true,
    launchOptions: {
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
    trace: "retain-on-failure",
  },
});
