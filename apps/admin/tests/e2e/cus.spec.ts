import { customerTool } from "./helpers.ts";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

// The customer screens, walked as an owner and captured at 1440 and 390 px. Run with apps/admin/scripts/run-e2e-cus.sh.
type Fixture = { keys: { owner: string }; customerId: string };

const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-cus-e2e-fixture.json";
const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? "/tmp/commerce-cus-shots";
const fx = (): Fixture => JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as Fixture;

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  const badge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
}

/** Captures the whole page at both widths, and fails when the page scrolls sideways at 390 px. */
async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await settle(page);
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${w}.png`), fullPage: true });
    if (w === 390) {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) {
        const wide = await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.closest(".overflow-x-auto")).slice(0, 8)
          .map((e) => `${e.tagName}.${String(e.className).slice(0, 80)} right=${Math.round(e.getBoundingClientRect().right)}`));
        console.log(`WIDE ${name}: ${JSON.stringify(wide)}`);
      }
      expect.soft(overflow, `${name} scrolls sideways at 390 px`).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** No identifiers, versions or internal action codes in what a merchant reads. */
async function expectNoInternals(page: Page) {
  const text = await page.locator("body").innerText();
  expect.soft(text, "a UUID is visible").not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  expect.soft(text, "a cm.* code is visible").not.toMatch(/\bcm\.[a-z_]+\.[a-z_]+/);
}

test.describe("customers: depth", () => {
  test("create, read, edit, address, consent, invite, comment, credit, merge", async ({ page }) => {
    test.setTimeout(240_000);
    const f = fx();
    await signIn(page, f.keys.owner);

    // The list has the two new entry points.
    await page.goto("/customers");
    await expect(page.getByRole("link", { name: "Add customer" })).toBeVisible();
    await shoot(page, "01-customers-list");

    // Create.
    await page.goto("/customers/new");
    await settle(page);
    await shoot(page, "02-customer-new");
    const email = `cus-e2e-${Date.now()}@example.com`;
    await page.getByLabel("First name").first().fill("Ada");
    await page.getByLabel("Last name").first().fill("Lovelace");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/, { timeout: 20_000 });
    const created = page.url().split("/").pop()!;
    await expect(page.getByRole("heading", { name: "Ada Lovelace" })).toBeVisible();
    await settle(page);
    await expectNoInternals(page);
    await shoot(page, "03-customer-detail");

    // Edit: Discard stays available. Save requires a change.
    await page.goto(`/customers/${created}/edit`);
    await settle(page);
    await expect(page.getByRole("button", { name: "Discard" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByLabel("Last name").first().fill("Byron");
    await expect(page.getByRole("button", { name: "Discard" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await shoot(page, "04-customer-edit");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page).toHaveURL(new RegExp(`/customers/${created}$`), { timeout: 20_000 });
    await expect(page.getByRole("heading", { name: "Ada Byron" })).toBeVisible();

    // Timeline comment.
    await page.getByLabel("Leave a comment").fill("Called about the wholesale price list.");
    await page.getByRole("button", { name: "Post" }).click();
    await expect(page.getByText("Called about the wholesale price list.")).toBeVisible();

    // Address book: add an address in the dialog.
    const actionsMenu = page.getByRole("button", { name: "Address actions" });
    if (await actionsMenu.isVisible()) {
      await actionsMenu.click();
      await page.getByRole("menuitem", { name: "Add address" }).click();
    } else {
      await page.getByRole("button", { name: "Add address" }).click();
    }
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Country").selectOption({ label: "Canada" });
    await dialog.getByLabel("Address", { exact: true }).fill("1 Sparks Street");
    await dialog.getByLabel("City").fill("Ottawa");
    await dialog.getByLabel("Province or state").selectOption({ index: 1 });
    await dialog.getByLabel("Postal code").fill("K1P 5A6");
    await shoot(page, "05a-address-dialog");
    await dialog.getByRole("button", { name: "Add address" }).click();
    await expect(page.getByText("1 Sparks Street")).toBeVisible();

    // Account invite: engine has no mail provider here, so the invite is recorded and the card says so.
    await customerTool(page, "Account");
    await page.getByRole("button", { name: "Send account invite" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Send invite" }).last().click();
    await expect(page.getByText(/Invited|Invite sent|Invite recorded/i).first()).toBeVisible({ timeout: 15_000 });

    // Store credit: add 25.00, then the balance shows it.
    await expect(page.getByRole("heading", { name: /Account/i }).first()).toBeVisible();
    await customerTool(page, "Store credit");
    await page.getByRole("button", { name: "Add credit" }).click();
    await page.getByRole("dialog").getByLabel(/Amount/).fill("25");
    await page.getByRole("dialog").getByRole("button", { name: "Continue" }).click();
    await shoot(page, "05b-credit-confirm");
    await page.getByRole("dialog").getByRole("button", { name: /Add credit|Confirm/ }).last().click();
    await expect(page.getByText("$25.00").first()).toBeVisible({ timeout: 15_000 });

    // Cards from the engine record are all on the page.
    for (const name of [/^Address$/, /Notes and history/i, /Store credit/i]) await expect(page.getByRole("heading", { name }).first()).toBeVisible();
    await shoot(page, "05-customer-detail-after");
    await expectNoInternals(page);

    // The merge page, started from this customer.
    await page.goto(`/customers/merge?one=${f.customerId}`);
    await settle(page);
    await expectNoInternals(page);
    await shoot(page, "06-customer-merge");

    // Preview and complete a merge: the customer made above into a seeded one.
    await page.goto(`/customers/merge?one=${created}`);
    await settle(page);
    await page.getByRole("combobox", { name: "Second customer" }).click();
    await page.getByRole("option", { name: /leo\.subscriber/ }).click();
    await expect(page.getByText("What will happen")).toBeVisible({ timeout: 15_000 });
    await expectNoInternals(page);
    await shoot(page, "07-customer-merge-preview");
    await page.getByRole("button", { name: "Merge customers" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Merge customers" }).click();
    await expect(page.getByRole("status").filter({ hasText: /merged|kept/i }).first()).toBeVisible({ timeout: 20_000 });
    await shoot(page, "08-customer-merge-done");
  });
});
