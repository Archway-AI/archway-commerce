import { existsSync } from "node:fs";

// Use CHROMIUM_PATH or a system browser when present; otherwise Playwright launches its installed Chromium.
const SYSTEM_BROWSERS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export function findSystemBrowser(env = process.env) {
  return env.CHROMIUM_PATH || SYSTEM_BROWSERS.find((path) => existsSync(path));
}
