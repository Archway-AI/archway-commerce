import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

export type InvFixture = {
  orgId: string;
  keys: { owner: string; staff: string };
  locations: { brooklyn: string; downtown: string };
  products: { tee: string; tote: string; mug: string };
  variants: { teeSmall: string; teeLarge: string; toteNatural: string; toteBlack: string; mug8: string; mug12: string; mug16: string };
  draftTransferId: string;
};

export const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-inv-fixture.json";
export const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? path.resolve(import.meta.dirname, "../../shots");
export const ENGINE_URL = process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4784";

export function loadFixture(): InvFixture {
  return JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as InvFixture;
}

export async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

async function dismissNextDevOverlay(page: Page) {
  const badge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
}

/** Screenshots the page as it is now at 1440 and at 390 px wide, into SHOTS_DIR/<name>-<width>.png, then restores the desktop size. */
export async function shoot(page: Page, name: string, options: { fullPage?: boolean } = {}) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForLoadState("networkidle");
    await dismissNextDevOverlay(page);
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${width}.png`), fullPage: options.fullPage ?? true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** A direct engine call as the owner, for setup and for checking what a screen did (never for what a screen should show). */
export async function engine<T = Record<string, unknown>>(method: string, route: string, body?: unknown, key?: string): Promise<{ status: number; body: T }> {
  const fx = loadFixture();
  const res = await fetch(`${ENGINE_URL}/admin/v1/orgs/${fx.orgId}${route}`, {
    method,
    headers: { authorization: `Bearer ${key ?? fx.keys.owner}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as T };
}
