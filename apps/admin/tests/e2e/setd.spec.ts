// Capture every Settings screen at 1440 and 390 px. SETD_SHOTS names the output folder (default apps/admin/test-results/shots/setd/after).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const SHOTS = process.env.SETD_SHOTS ?? path.resolve(process.cwd(), "test-results/shots/setd/after");

export const SETTINGS_SCREENS: readonly [name: string, url: string, heading: string][] = [
  ["general", "/settings/general", "General"],
  ["brand", "/settings/general/branding", "Brand"],
  ["organization", "/settings/organization", "Organization"],
  ["users", "/keys", "Users and permissions"],
  ["plan", "/settings/plan", "Plan"],
  ["billing", "/settings/billing", "Billing"],
  ["payouts", "/settings/payouts", "Payouts"],
  ["partner-billing", "/settings/partner-billing", "Partner billing"],
  ["payments", "/settings/payments", "Payments"],
  ["checkout", "/settings/checkout", "Checkout"],
  ["customer-accounts", "/settings/customer-accounts", "Customer accounts"],
  ["shipping", "/settings?section=shipping", "Shipping and delivery"],
  ["shipping-profile", "/settings/shipping/profiles/general", "General profile"],
  ["shipping-pickup", "/settings/shipping/pickup", "Pickup in store"],
  ["taxes", "/settings?section=taxes", "Taxes and duties"],
  ["locations", "/settings/locations", "Locations"],
  ["apps", "/settings/apps", "Apps"],
  ["sales-channels", "/settings/sales-channels", "Sales channels"],
  ["domains", "/settings/domains", "Domains"],
  ["customer-events", "/settings/customer-events", "Customer events"],
  ["notifications", "/settings/notifications", "Notifications"],
  ["notifications-customer", "/settings/notifications/customer", "Customer notifications"],
  ["notifications-staff", "/settings/notifications/staff", "Staff notifications"],
  ["webhooks", "/settings/notifications/webhooks", "Webhooks"],
  ["custom-data", "/settings/custom-data", "Metafields and metaobjects"],
  ["languages", "/settings/languages", "Languages"],
  ["customer-privacy", "/settings/customer-privacy", "Customer privacy"],
  ["policies", "/settings/policies", "Policies"],
  ["approvals", "/approvals", "Approvals"],
  ["filters", "/settings?section=filters", "Storefront filters"],
  ["markets", "/markets", "Markets"],
  ["archway", "/settings/archway", "Archway Commerce"],
  ["archway-email", "/settings/archway/email", "Email delivery"],
];

async function shootFull(page: Page, name: string, url: string) {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true });
  }
}

test("every settings screen at 1440 and 390 px", async ({ page }) => {
  test.setTimeout(600_000);
  mkdirSync(SHOTS, { recursive: true });
  // The dev overlay is not part of the page.
  await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "nextjs-portal { display: none !important; }";
    document.head.append(style);
  }));
  await signIn(page, loadFixture().keys.owner);
  // SETD_ONLY=general,payments shoots only those screens, while a page is being built.
  const only = process.env.SETD_ONLY?.split(",");
  for (const [name, url] of SETTINGS_SCREENS) if (!only || only.includes(name)) await shootFull(page, name, url);
});
