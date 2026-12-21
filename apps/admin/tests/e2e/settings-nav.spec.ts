import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

const pages = [
  ["Organization", "Organization"],
  ["Users and permissions", "Users and permissions"],
  ["Payouts", "Payouts"],
  ["Partner billing", "Partner billing"],
  ["Billing", "Billing"],
  ["Approvals", "Approvals"],
  ["General", "General"],
  ["Plan", "Plan"],
  ["Payments", "Payments"],
  ["Checkout", "Checkout"],
  ["Customer accounts", "Customer accounts"],
  ["Shipping and delivery", "Shipping and delivery"],
  ["Taxes and duties", "Taxes and duties"],
  ["Locations", "Locations"],
  ["Apps", "Apps"],
  ["Sales channels", "Sales channels"],
  ["Domains", "Domains"],
  ["Customer events", "Customer events"],
  ["Notifications", "Notifications"],
  ["Metafields and metaobjects", "Metafields and metaobjects"],
  ["Languages", "Languages"],
  ["Customer privacy", "Customer privacy"],
  // 824725d2: the settings registry lists Return rules.
  ["Return rules", "Return rules"],
  ["Policies", "Policies"],
  ["Media", "Media"],
  ["Email delivery", "Email delivery"],
  ["Payment provider credentials", "Payment provider credentials"],
  ["Hosting and URLs", "Hosting and URLs"],
  ["Server-side events", "Server-side events"],
  ["Agentic commerce", "Agentic commerce"],
  ["API and MCP access", "API and MCP access"],
  ["Data", "Data"],
  ["Storefront filters", "Storefront filters"],
] as const;

const pageContent: Partial<Record<string, string>> = {
  Organization: "Organization details",
  Payouts: "Next payout",
  "Partner billing": "Partner expenses",
  Plan: "Plan details",
  Billing: "Current billing cycle",
  Locations: "Warehouse",
  "Sales channels": "Online Store",
  Languages: "French",
  "Customer privacy": "Privacy policy",
};

/** The organization name the engine's /me answers for the owner key (the orgs table), which is not the store name. */
async function orgNameOf(page: Page) {
  const engine = process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751";
  const res = await page.request.get(`${engine}/admin/v1/me`, { headers: { authorization: `Bearer ${loadFixture().keys.owner}` } });
  expect(res.ok()).toBe(true);
  const org = ((await res.json()) as { org: { name: string; shopName: string } }).org;
  expect(org.shopName).toBe("Archway Goods");
  expect(org.name).not.toBe("ArchwayAI");
  expect(org.name).not.toBe(org.shopName);
  return org.name;
}

const menu = (page: Page) => page.getByRole("navigation", { name: "Settings", exact: true });
const link = (page: Page, name: string) => menu(page).getByRole("link", { name, exact: true });

async function settingsScreenshot(page: Page, filename: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, filename), animations: "disabled" });
}

test.use({ trace: "off" });

for (const width of [1440, 390]) {
  test.describe(`Settings navigation at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } });
    test.beforeEach(async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
    });

    test("opens each available page in menu order", async ({ page }) => {
      test.setTimeout(180_000);
      await page.goto("/settings");
      const nav = menu(page);
      await expect(nav).toBeVisible();
      // The Organization section is headed by the signed-in org's own name and shows no store count the admin has not loaded.
      const orgName = await orgNameOf(page);
      const organization = nav.getByRole("region", { name: orgName, exact: true }).filter({ has: page.getByRole("link", { name: "Users and permissions", exact: true }) });
      await expect(organization.getByRole("heading", { level: 2, name: orgName, exact: true })).toBeVisible();
      await expect(nav.getByText("ArchwayAI", { exact: true })).toHaveCount(0);
      await expect(nav.getByText(/\bstores?\b/i)).toHaveCount(0);
      await expect(nav.getByText("Archway Commerce", { exact: true })).toBeVisible();
      const store = nav.getByRole("region", { name: "Archway Goods", exact: true }).filter({ has: page.getByRole("link", { name: "General", exact: true }) });
      await expect(store.getByRole("heading", { level: 2, name: "Archway Goods", exact: true })).toBeVisible();
      await expect(nav.getByText(/^(shop\.archwaygoods\.example|archway-goods\.myshopify\.com)$/)).toBeVisible();
      await expect(nav.getByText("Olive Owner", { exact: true })).toBeVisible();
      await expect(nav.getByRole("link")).toHaveText(["Settings", ...pages.map(([label]) => label)]);
      if (width === 390) {
        await expect(page.getByRole("navigation", { name: "Primary" })).toBeHidden();
        await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeHidden();
      } else {
        await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
        await expect(link(page, "General")).toHaveAttribute("aria-current", "page");
        const primary = page.getByRole("navigation", { name: "Primary" });
        const orders = primary.getByRole("link", { name: "Orders", exact: true });
        await orders.hover();
        await expect(page.getByRole("tooltip", { name: "Orders" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip", { name: "Orders" })).toBeHidden();
        const box = await primary.boundingBox();
        expect(box!.width).toBeLessThan(100);
        await expect(primary.getByRole("link", { name: "Users and permissions" })).toHaveCount(0);
      }
      await settingsScreenshot(page, `settings-navigation-${width}.png`);

      for (const [label, title] of pages) {
        const row = link(page, label);
        const box = await row.boundingBox();
        expect(box?.height, label).toBeGreaterThanOrEqual(44);
        await row.click();
        await expect(page.getByRole("heading", { name: title, exact: true }).first()).toBeVisible();
        const content = pageContent[label];
        if (content) {
          await expect(page.getByText(content, { exact: true }).first()).toBeVisible();
          await expect(page.locator(".banner-err")).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
          await settingsScreenshot(page, `settings-${label.toLowerCase().replaceAll(" ", "-")}-${width}.png`);
        }
        if (width === 390) {
          await expect(nav).toBeHidden();
          if (label === "General") await settingsScreenshot(page, "settings-detail-390.png");
          await page.getByRole("link", { name: "Settings", exact: true }).click();
          await expect(nav).toBeVisible();
        }
        await expect(nav.locator('a[aria-current="page"]')).toHaveText(label);
      }
    });

    test("filters by keyboard and returns to the preceding admin page", async ({ page }) => {
      await page.goto("/orders?status=open#order-list");
      if (width === 390) await page.getByRole("button", { name: /open (menu|navigation|sidebar)/i }).click();
      await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Settings", exact: true }).click();
      await link(page, "Back to admin").focus();
      await page.keyboard.press("Tab");
      const search = menu(page).getByRole("searchbox", { name: "Search settings" });
      await expect(search).toBeFocused();
      await search.fill("PaYm");
      await expect(menu(page).getByRole("link")).toHaveText(["Settings", "Payments", "Payment provider credentials"]);
      await page.keyboard.press("Tab");
      await expect(link(page, "Payments")).toBeFocused();
      await link(page, "Payments").click();
      await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();
      if (width === 1440) {
        await expect(search).toHaveValue("");
        await search.fill("checkout");
      }
      await page.getByRole("link", { name: "Manage payment provider credentials" }).click();
      await expect(page.getByRole("heading", { name: "Payment provider credentials", level: 1 })).toBeVisible();
      if (width === 390) await page.getByRole("link", { name: "Settings", exact: true }).click();
      await expect(link(page, "Payment provider credentials")).toHaveAttribute("aria-current", "page");
      await link(page, "Approvals").click();
      await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
      await page.reload();
      if (width === 390) await page.getByRole("link", { name: "Settings", exact: true }).click();
      await expect(link(page, "Back to admin")).toHaveAttribute("href", "/orders?status=open#order-list");
      await link(page, "Back to admin").click();
      await expect(page).toHaveURL(/\/orders\?status=open#order-list$/);
    });

    test("has one h1: the Settings title at 390 px, the open page title at 1440", async ({ page }) => {
      await page.goto("/settings");
      if (width === 390) {
        await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      } else {
        await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      }
    });

    test("Escape clears Search settings and keeps focus in the box", async ({ page }) => {
      await page.goto("/settings");
      const search = menu(page).getByRole("searchbox", { name: "Search settings" });
      await search.fill("pay");
      await expect(menu(page).getByRole("link")).toHaveText(["Settings", "Payouts", "Payments", "Payment provider credentials"]);
      // Chromium clears a type=search box on Escape by itself and Firefox does not, so the keydown is sent as a plain event too: the page must clear the box.
      await search.dispatchEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
      await expect(menu(page).getByRole("link")).toHaveText(["Settings", ...pages.map(([label]) => label)]);
      await search.fill("pay");
      await page.keyboard.press("Escape");
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
    });

    if (width === 390) {
      test("choosing an item or the back control by keyboard puts focus on the heading that opens", async ({ page }) => {
        await page.goto("/settings");
        await link(page, "Payments").focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeFocused();
        await page.getByRole("link", { name: "Settings", exact: true }).focus();
        await page.keyboard.press("Enter");
        await expect(menu(page)).toBeVisible();
        await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeFocused();
        await link(page, "Approvals").focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeFocused();
      });
    }

    test("opens a nested Webhooks link with Notifications selected", async ({ context }) => {
      const page = await context.newPage();
      await page.goto("/settings/notifications/webhooks");
      await expect(page.getByRole("heading", { name: "Webhooks", level: 1 })).toBeVisible();
      if (width === 390) {
        await page.getByRole("link", { name: "Settings", exact: true }).click();
        await expect(menu(page)).toBeVisible();
      }
      await expect(menu(page).locator('a[aria-current="page"]')).toHaveText("Notifications");
      await link(page, "Back to admin").click();
      await expect(page).toHaveURL(/\/$/);
    });
  });
}

test("staff see Approvals and store settings while access management requires an owner", async ({ page }) => {
  await signIn(page, loadFixture().keys.staff);
  await page.goto("/settings");
  await expect(menu(page).getByRole("heading", { name: await orgNameOf(page), exact: true })).toBeVisible();
  await expect(link(page, "Approvals")).toBeVisible();
  await expect(link(page, "General")).toBeVisible();
  await expect(link(page, "Users and permissions")).toHaveCount(0);
  for (const name of ["Locations", "Languages", "Sales channels", "Customer privacy"]) {
    await expect(link(page, name)).toBeVisible();
  }
  for (const name of ["Organization", "Payouts", "Partner billing", "Plan", "Billing"]) {
    await expect(link(page, name)).toHaveCount(0);
    await page.goto(`/settings/${name.toLowerCase().replaceAll(" ", "-")}`);
    await expect(page.getByRole("alert").filter({ hasText: "Owner access required" })).toBeVisible();
  }
  await page.goto("/keys");
  await expect(page.getByRole("alert").filter({ hasText: "Owner access required" })).toBeVisible();
});

test("agent credentials cannot view the new settings pages by direct link", async ({ page }) => {
  await signIn(page, loadFixture().keys.agent);
  for (const label of Object.keys(pageContent)) {
    await page.goto(`/settings/${label.toLowerCase().replaceAll(" ", "-")}`);
    await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot open store settings" })).toBeVisible();
    await expect(menu(page)).toHaveCount(0);
  }
});

test("location changes persist and deactivation leaves the location in the list", async ({ page }) => {
  // The test database outlives a run, and a deactivated location stays in the list, so each run uses its own name.
  const name = `North warehouse ${Date.now().toString(36)}`;
  await signIn(page, loadFixture().keys.owner);
  await page.goto("/settings/locations");
  await page.getByRole("button", { name: "Add location" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Location name").fill("   ");
  await dialog.getByLabel("Country/region").selectOption("CA");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText(/Give a location name/).first()).toBeVisible();
  await dialog.getByLabel("Location name").fill(name);
  await dialog.getByLabel("City").fill("Ottawa");
  await page.route("**/api/admin/locations", async (route) => {
    const created = await route.fetch();
    expect(created.status()).toBe(201);
    await route.abort("connectionreset");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText(/may have been saved/i)).toBeVisible();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Location added.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  // A location is a row that opens its own page, where the address is a summary row with an editor and the save bar saves it.
  const row = page.getByRole("link", { name: new RegExp(name) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Ottawa");
  await row.click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await page.getByRole("button", { name: /^Address/ }).click();
  const address = page.getByRole("dialog", { name: "Edit address" });
  await address.getByLabel("City").fill("Montreal");
  await address.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /^Address/ })).toContainText("Montreal");

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Deactivate location" }).click();
  await dialog.getByRole("button", { name: "Deactivate", exact: true }).click();
  await expect(dialog.getByText("Location deactivated.")).toBeVisible();
  await dialog.getByRole("link", { name: "Done" }).click();
  await expect(page).toHaveURL(/\/settings\/locations$/);
  const listed = page.getByRole("link", { name: new RegExp(name) });
  await expect(listed).toContainText("Montreal");
  await expect(listed).toContainText("Inactive");
});

test("market language changes persist for an owner and wait for approval for staff", async ({ page }) => {
  // The test database outlives a run, so each save adds a language the list does not have yet. The picker lists only the languages the page does not
  // show, so the two used here come from it, not from a fixed list that a few runs would use up.
  const language = (name: string) => page.getByRole("table").getByRole("row").filter({ has: page.getByText(name, { exact: true }) });
  const unused = async () => {
    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    const labels = (await dialog.getByLabel("Language").locator("option").allInnerTexts()).filter((label) => label && label !== "Select a language");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect(labels.length, "languages the picker still offers").toBeGreaterThanOrEqual(2);
    return labels;
  };
  async function addLanguage(name: string) {
    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    await dialog.getByLabel("Language").selectOption({ label: name });
    await dialog.getByRole("group", { name: "Markets" }).getByRole("checkbox").first().check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
  }

  await signIn(page, loadFixture().keys.owner);
  await page.goto("/settings/languages");
  // The store's default language leads the list, whichever market the paged read returns first (the markets come in id order).
  const body = page.getByRole("table").getByRole("row");
  await expect(body.nth(1)).toContainText("Default");
  await expect(body.filter({ hasText: "Default" })).toHaveCount(1);
  const [first, second] = await unused();
  await addLanguage(first!);
  await expect(page.getByText(`${first} was added.`)).toBeVisible();
  await expect(language(first!)).toBeVisible();
  await page.reload();
  await expect(language(first!)).toBeVisible();

  await signIn(page, loadFixture().keys.staff);
  await page.goto("/settings/languages");
  await addLanguage(second!);
  await expect(page.getByText(/Needs approval from an owner/)).toBeVisible();
  await page.reload();
  await expect(language(first!)).toBeVisible();
  await expect(language(second!)).toHaveCount(0);
});

test("an unknown Settings section answers 404, a known one 200", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  const unknown = await page.goto("/settings?section=bogus");
  expect(unknown?.status()).toBe(404);
  await expect(page.getByText(/could not be found|not found/i).first()).toBeVisible();
  const known = await page.goto("/settings?section=shipping");
  expect(known?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Shipping and delivery", level: 1 })).toBeVisible();
});
