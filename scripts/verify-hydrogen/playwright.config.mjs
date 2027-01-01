import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

// Use CHROMIUM_PATH or a system browser when one exists. Otherwise Playwright launches the Chromium it installed.
const SYSTEM_BROWSERS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const executablePath = process.env.CHROMIUM_PATH || SYSTEM_BROWSERS.find((path) => existsSync(path));

export default defineConfig({
  testDir: ".",
  testMatch: ["hydrogen.spec.mjs"],
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR ?? "/tmp/verify-hydrogen-pw-results",
  reporter: [
    ["list"],
    [
      "json",
      {
        outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ?? "playwright-report.json",
      },
    ],
  ],
  use: {
    baseURL: process.env.HYDROGEN_BASE_URL ?? "http://127.0.0.1:15173",
    headless: true,
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
  },
});
