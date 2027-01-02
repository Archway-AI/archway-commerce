import { defineConfig } from "@playwright/test";
import { findSystemBrowser } from "./browser.mjs";

const executablePath = findSystemBrowser();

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
