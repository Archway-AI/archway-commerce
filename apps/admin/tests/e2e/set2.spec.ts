import { chooseOption, openDisclosure } from "./helpers.ts";
// Test Custom data, Payments, Domains and Customer events with scripts/e2e-set2-engine.mjs.
// Writes through the screens, refusals shown in plain words, no secret in the page, and screenshots at 1440 and 390 px.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

type Fixture = { orgId: string; keys: { owner: string; staff: string; agent: string } };
const fixture = (): Fixture => JSON.parse(readFileSync(process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-set2-e2e-fixture.json", "utf8")) as Fixture;
const SHOTS = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "shots");

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForLoadState("networkidle");
    const badge = page.getByRole("button", { name: "Collapse issues badge" });
    if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
    await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true });
    // The page must not scroll sideways at either width.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${name} at ${width}px scrolls sideways`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe.configure({ mode: "serial" });

test.describe("Custom data, Payments, Domains and Customer events", () => {
  test("Settings links to the four areas", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings");
    const nav = page.getByRole("navigation", { name: "Settings", exact: true });
    for (const name of ["Payments", "Domains", "Events and pixels", "Custom fields"]) {
      await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
    }
    await shoot(page, "settings-index");
  });

  test("Custom data: the index counts definitions per resource", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/custom-data");
    await expect(page.getByRole("heading", { name: "Custom fields" })).toBeVisible();
    const owners = page.getByRole("list", { name: "Metafield definitions" });
    await expect(owners.getByRole("link", { name: /^Products/ })).toContainText("4");
    await expect(owners.getByRole("link", { name: /^Collections/ })).toContainText("1");
    await shoot(page, "custom-data-index");
  });

  test("Metafield definitions: list shows pinned first, then add, refuse, pin and delete through the screen", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/custom-data/metafields/products");
    await expect(page.getByRole("heading", { name: "Product fields" })).toBeVisible();
    const names = await page.locator("tbody tr td:first-child").allInnerTexts();
    expect(names[0]).toContain("SKU code");
    expect(names[1]).toContain("Fabric");
    await shoot(page, "metafield-definitions-list");
    // The namespace and key are on the definition's own page (as fields), not in the list.
    await page.getByRole("link", { name: "SKU code" }).click();
    await openDisclosure(page, "For developers");
    await expect(page.getByLabel("Namespace")).toHaveValue("specs");
    await expect(page.getByLabel("Key")).toHaveValue("sku_code");
    await page.goto("/settings/custom-data/metafields/products");

    // Add: a refusal is shown in plain words under the field it belongs to.
    await page.getByRole("link", { name: "Add definition" }).click();
    await expect(page.getByRole("heading", { name: "Add definition" })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill("Origin country");
    await openDisclosure(page, "For developers");
    await expect(page.getByLabel("Key")).toHaveValue("origin_country");
    await page.getByLabel("Namespace").fill("specs");
    await page.getByLabel("Key").fill("sku_code");
    await page.getByRole("button", { name: "Add definition" }).click();
    await expect(page.getByRole("alert").first()).toContainText("already exists");
    await shoot(page, "metafield-definition-new-refused");

    // The rule on a value is refused by the engine too: a pattern that could run for very long is turned down.
    await page.getByLabel("Key").fill("origin_country");
    await openDisclosure(page.getByRole("main"), "More");
    await page.getByLabel("Regular expression").fill("(a+)+$");
    await page.getByRole("button", { name: "Add definition" }).click();
    await expect(page.getByText(/cannot be repeated/).first()).toBeVisible();
    await page.getByLabel("Regular expression").fill("^[A-Z]{2}$");
    await page.getByLabel("Add this field to the end of the pinned list").check();
    await page.getByRole("button", { name: "Add definition" }).click();
    await expect(page).toHaveURL(/\/settings\/custom-data\/metafields\/products$/);
    const row = page.getByRole("row", { name: /Origin country/ });
    await expect(row).toContainText("Pinned");

    // Unpin then pin again from the list.
    await page.getByRole("button", { name: "Unpin Origin country" }).click();
    await expect(page.getByRole("button", { name: "Pin Origin country" })).toBeVisible();
    await expect(row).not.toContainText("Pinned");
    await page.getByRole("button", { name: "Pin Origin country" }).click();
    await expect(page.getByRole("button", { name: "Unpin Origin country" })).toBeVisible();

    // Edit: namespace, key and type are fixed; a name change is saved.
    await row.getByRole("link", { name: "Origin country" }).click();
    await openDisclosure(page, "For developers");
    await expect(page.getByLabel("Namespace")).toHaveValue("specs");
    await expect(page.getByLabel("Key")).toHaveValue("origin_country");
    await expect(page.getByLabel("Namespace")).toBeDisabled();
    await expect(page.getByRole("combobox", { name: "Type" })).toBeDisabled();
    await page.getByLabel("Name", { exact: true }).fill("Country of origin");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Definition saved." })).toBeVisible();
    await shoot(page, "metafield-definition-edit");

    // Delete asks first.
    await page.getByRole("button", { name: "Delete definition", exact: true }).click();
    await expect(page.getByRole("alertdialog")).toContainText("No values are saved for it yet.");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete definition", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/custom-data\/metafields\/products$/);
    await expect(page.getByText("Country of origin")).toHaveCount(0);
  });

  test("Metaobject definitions: list, add with fields, and edit", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/custom-data/metaobjects");
    // The metaobject definitions are a table on the Metafields and metaobjects page (name and entries); the old address redirects there.
    await expect(page).toHaveURL(/\/settings\/custom-data$/);
    await page.getByRole("tab", { name: "Content types" }).click();
    await expect(page.getByRole("row", { name: /Size chart/ }).getByRole("cell").last()).toHaveText("2");
    await shoot(page, "metaobject-definitions-list");

    // A metaobject definition cannot be deleted while it has entries and the database outlives a run, so each run adds its own.
    const designer = `Designer ${Date.now().toString(36)}`;
    await page.getByRole("link", { name: "Add definition" }).click();
    await page.getByLabel("Name", { exact: true }).fill(designer);
    await expect(page.getByLabel("Type", { exact: true }).first()).toHaveValue(designer.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
    await page.getByLabel("Field name").first().fill("Full name");
    await page.getByRole("button", { name: "Add field" }).click();
    await page.getByLabel("Field name").nth(1).fill("Born");
    await chooseOption(page, page.getByRole("combobox", { name: "Type", exact: true }).nth(1), "Date and time · Date");
    await chooseOption(page, page.getByLabel("Display name", { exact: true }), "Full name");
    await shoot(page, "metaobject-definition-new");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/custom-data$/);
    await page.getByRole("tab", { name: "Content types" }).click();
    await expect(page.getByRole("row", { name: new RegExp(designer) }).getByRole("cell").last()).toHaveText("0");

    await page.getByRole("link", { name: "Size chart" }).click();
    await page.getByRole("button", { name: "Label * Single line text", exact: true }).click();
    await expect(page.getByLabel("Key").first()).toBeDisabled();
    await expect(page.getByLabel("Description").nth(1)).toHaveValue("Shown in the picker");
    await shoot(page, "metaobject-definition-edit");
    // Turning off drafts goes live with the drafts that exist: the screen names how many and asks for a second Save.
    await page.getByLabel("Allow draft entries").uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "1 draft entry goes live on your store when you save." })).toBeVisible();
    await page.getByLabel("Allow draft entries").check();
    await expect(page.getByRole("alert").filter({ hasText: "goes live" })).toHaveCount(0);
    // A definition with entries cannot be deleted; the screen says why before asking.
    await page.getByRole("button", { name: "Delete definition" }).click();
    await expect(page.getByRole("alertdialog")).toContainText("2 entries");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete definition", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Delete the entries/ })).toBeVisible();
  });

  test("Payments: status, mode, methods and capture; keys are never in the page", async ({ page }) => {
    const fx = fixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/settings/payments");
    await expect(page.getByRole("heading", { name: "Payments" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Payment providers" }).getByText("Connected", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Test mode", { exact: true })).toBeVisible();
    await openDisclosure(page.getByRole("main"), "More");
    await expect(page.getByRole("button", { name: /^Payment capture/ })).toContainText("Automatically at checkout");
    const html = await page.content();
    expect(html).not.toMatch(/sk_test_[0-9a-f]{8}/);
    expect(html).not.toMatch(/whsec_[0-9a-f]{8}/);
    // Payments links to Payment provider credentials, where staff enter keys.
    await expect(page.getByRole("link", { name: "Manage payment provider credentials" })).toHaveAttribute("href", "/settings/archway/payment-provider");
    await shoot(page, "payments");
  });

  test("Domains: primary domain, status and the DNS records still to add", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/domains");
    await expect(page.getByRole("row", { name: /shop\.archwaygoods\.example/ }).first()).toContainText("Primary");
    const verified = page.getByRole("row", { name: /www\.archwaygoods\.example/ });
    await expect(verified).toContainText("Connected");
    await expect(verified).toContainText("Check time not known");
    await expect(page.getByRole("row", { name: /old\.archwaygoods\.example/ }).first()).toContainText("Waiting for DNS");
    await page.getByRole("link", { name: "old.archwaygoods.example", exact: true }).click();
    await expect(page.getByRole("cell", { name: "commerce.archwaygoods.example" }).first()).toBeVisible();
    await expect(page.getByText("CNAME").first()).toBeVisible();
    await shoot(page, "domains");
  });

  test("Customer events: the pixel and the consent it needs; server destinations are Archway Commerce's", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/customer-events");
    await expect(page.getByText("Archway pixel").first()).toBeVisible();
    await expect(page.getByRole("cell", { name: "Needs analytics consent" })).toBeVisible();
    await expect(page.getByText("G-ARCHWAY01")).toHaveCount(0);
    await expect(page.getByText("6 events in the last 7 days")).toBeVisible();
    await shoot(page, "customer-events");
  });

  test("Staff changes that need an owner say so in plain words; agent keys are turned away", async ({ page }) => {
    const fx = fixture();
    await signIn(page, fx.keys.staff);
    // A staff key sending a secret is a change that needs an owner: the screen says so in plain words, shows no policy code, and keeps the key out of the page.
    await page.goto("/settings/archway/payment-provider");
    const secret = "sk_test_staff" + "q".repeat(16);
    await page.getByRole("button", { name: "Replace secret key" }).click();
    await page.getByLabel("Secret key").fill(secret);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Needs approval from an owner. Nothing has changed yet." })).toBeVisible();
    expect(await page.content()).not.toContain(secret);
    expect(await page.locator("body").innerText()).not.toMatch(/\bcm\.|Level \d|governed/i);

    // The same screens answer a staff pin in plain words, with no code.
    await page.goto("/settings/custom-data/metafields/products");
    await page.getByRole("button", { name: "Unpin SKU code" }).click();
    await expect(page.getByRole("button", { name: "Pin SKU code" }).or(page.getByRole("status")).first()).toBeVisible();
    expect(await page.locator("body").innerText()).not.toMatch(/\bcm\.|Level \d|governed/i);

    await signIn(page, fx.keys.agent);
    await page.goto("/settings/payments");
    await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot open store settings" })).toBeVisible();
    const blocked = await page.request.get("/api/admin/payments");
    expect(blocked.status()).toBe(403);
  });
});
