export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertCookieSecurity } = await import("./lib/session.ts");
  assertCookieSecurity();
  const { consoleLoginSettings, consoleSwitcherUrl } = await import("./lib/console-login.ts");
  consoleLoginSettings();
  consoleSwitcherUrl();
}
