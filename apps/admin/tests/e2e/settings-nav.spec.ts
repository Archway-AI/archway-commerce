import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { chooseOption, moreSettingsLinks, settingsLinks, openDisclosure, loadFixture, menuColumn, openSettings, SHOTS_DIR, signIn } from "./helpers.ts";

const titles: Record<string, string> = {
  Billing: "Plan and billing",
  "Partner billing": "Plan and billing",
  "Bulk operations": "Apps and services",
  "Shipping providers": "Shipping and locations",
  "Outside tools": "API and MCP access",
  "Data and imports": "Data",
  "Storefront filters": "Search",
};

const pageContent: Partial<Record<string, string>> = {
  Payouts: "Next payout",
  "Partner billing": "Partner expenses",
  Plan: "Plan details",
  Billing: "Current billing cycle",
  Locations: "Warehouse",
  "Sales channels": "Online store",
  Languages: "French",
  "Customer privacy": "Privacy policy",
};

const languageRow = (page: Page, name: string) => page.getByRole("table").getByRole("row").filter({
  has: page.getByRole("button", { name: `More actions for ${name}`, exact: true }),
});

const menu = (page: Page) => page.getByRole("navigation", { name: "Settings", exact: true });
const back = (page: Page, name: string) => name === "admin"
  ? (page.viewportSize()?.width === 390 ? page.getByRole("main") : menu(page)).getByRole("link", { name: "Commerce", exact: true })
  : page.getByRole("link", { name: `Back to ${name}`, exact: true });
const link = (page: Page, name: string) => menu(page).getByRole("link", { name, exact: true });

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const stops = await page.locator("a, button, input, summary, [tabindex]").count();
  for (let i = 0; i <= stops; i++) {
    if (await target.evaluate(node => node === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

async function settingsScreenshot(page: Page, filename: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, filename), animations: "disabled" });
}

test.use({ trace: "off" });

for (const width of [1440, 390]) {
  test.describe(`Settings navigation at ${width}px`, () => {
    // The way back is the first link of the left column. On a phone it is in the title bar, outside the list.
    const first = width === 390 ? [] : ["Commerce"];
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } });
    test.beforeEach(async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
    });

    test("opens each available page in menu order", async ({ page }) => {
      test.setTimeout(180_000);
      await page.goto("/settings");
      const nav = menu(page);
      await expect(nav).toBeVisible();
      await expect(nav.getByRole("link", { name: "Organization", exact: true })).toHaveCount(0);
      await expect(nav.getByText("ArchwayAI", { exact: true })).toHaveCount(0);
      await expect(nav.getByRole("heading", { level: 2 })).toHaveText(["Store", "Selling", "Messages and data", "Connect"]);
      const store = nav.getByRole("region", { name: "Store", exact: true });
      await expect(store.getByRole("link")).toHaveText(settingsLinks.slice(0, 5));
      await expect(nav.getByRole("link")).toHaveText([...first, ...settingsLinks]);
      await openDisclosure(nav, "More");
      await expect(nav.getByRole("searchbox", { name: "Search settings" })).toHaveAttribute("title", "Archway Goods");
      await expect(nav.getByRole("link")).toHaveText([...first, ...settingsLinks, "Metafields", ...moreSettingsLinks]);
      await expect(link(page, "Metafields")).toHaveAttribute("href", "/settings/custom-data/metafields/shop");
      await nav.locator("summary").click();
      if (width === 390) {
        await expect(page.getByRole("heading", { name: "General", level: 1 })).toHaveCount(0);
      } else {
        await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
        await expect(link(page, "General")).toHaveAttribute("aria-current", "page");
        // The list takes the menu's place in the left column.
        await expect(menuColumn(page)).toHaveCount(0);
      }
      await settingsScreenshot(page, `settings-navigation-${width}.png`);

      let lastBackHref = "";
      for (const label of [...settingsLinks, ...moreSettingsLinks]) {
        if (moreSettingsLinks.includes(label)) await openDisclosure(nav, "More");
        const title = titles[label] ?? label;
        const row = link(page, label);
        const box = await row.boundingBox();
        if (width === 390) expect(box?.height, label).toBeGreaterThanOrEqual(44);
        else expect(box?.height, label).toBe(36);
        await row.click();
        await expect(page.getByRole("heading", { name: title, exact: true }).first()).toBeVisible();
        if (label === "Bulk operations") {
          await expect(page).toHaveURL(/\/settings\/bulk-operations$/);
          await expect(page.getByText("No bulk operations yet", { exact: true })).toBeVisible();
        }
        if (label === "Domains") await expect(page.getByRole("link", { name: "shop.archwaygoods.example", exact: true })).toBeVisible();
        if (label === "Storefront filters") await expect(page.getByRole("region", { name: "Filters on collection and search pages" })).toBeVisible();
        const content = pageContent[label === "Plan and billing" ? "Plan" : label];
        if (content) {
          if (label === "Languages") await expect(languageRow(page, content).getByRole("cell").first()).toContainText(content);
          else await expect(page.getByText(content, { exact: true }).first()).toBeVisible();
          await expect(page.locator(".banner-err")).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
          await settingsScreenshot(page, `settings-${label.toLowerCase().replaceAll(" ", "-")}-${width}.png`);
        }
        if (label === "Approvals") {
          await expect(page).toHaveURL(/\/approvals$/);
          await page.goBack();
          await expect(nav).toBeVisible();
          continue;
        }
        const panel = label === "Sales channels";
        if (panel) {
          const dialog = page.getByRole("dialog", { name: title });
          await dialog.getByRole("button", { name: "Done" }).click();
          await expect(dialog).toBeHidden();
        }
        if (width === 390) {
          await expect(nav).toBeHidden();
          if (label === "General") await settingsScreenshot(page, "settings-detail-390.png");
          // The title bar updates its destination after the heading changes.
          if (panel) await expect(back(page, "Settings")).toHaveAttribute("href", "/settings?selected=apps");
          else await expect(back(page, "Settings")).not.toHaveAttribute("href", lastBackHref);
          lastBackHref = (await back(page, "Settings").getAttribute("href")) ?? "";
          await back(page, "Settings").click();
          await expect(nav).toBeVisible();
        }
        await expect(nav.locator('a[aria-current="page"]')).toHaveText(panel ? "Apps and services" : label === "Storefront filters" ? "Search" : label);
      }
    });

    test("filters by keyboard and returns to the preceding admin page", async ({ page }) => {
      await page.goto("/orders?status=open#order-list");
      await openSettings(page);
      const more = menu(page).locator("summary");
      await tabTo(page, more);
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      const search = menu(page).getByRole("searchbox", { name: "Search settings" });
      await expect(search).toBeFocused();
      await page.keyboard.type("PaYm");
      await expect(menu(page).getByRole("link")).toHaveText([...first, "Payments", "Payment provider credentials"]);
      await page.keyboard.press("Tab");
      await expect(menu(page).getByRole("button", { name: "Clear settings search" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(link(page, "Payments")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(link(page, "Payment provider credentials")).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(link(page, "Payments")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();
      if (width === 1440) {
        await more.click();
        await expect(search).toHaveValue("");
        await search.fill("checkout");
      }
      await openDisclosure(page.getByRole("main"), "More");
      await page.getByRole("link", { name: "Manage payment provider credentials" }).click();
      await expect(page.getByRole("heading", { name: "Payment provider credentials", level: 1 })).toBeVisible();
      if (width === 390) await back(page, "Settings").click();
      await expect(link(page, "Payment provider credentials")).toHaveAttribute("aria-current", "page");
      await link(page, "Approvals").click();
      await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
      await page.goBack();
      await expect(back(page, "admin")).toHaveAttribute("href", "/orders?status=open#order-list");
      await back(page, "admin").click();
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
      await menu(page).getByText("More", { exact: true }).click();
      const search = menu(page).getByRole("searchbox", { name: "Search settings" });
      await search.fill("pay");
      await expect(menu(page).getByRole("link")).toHaveText([...first, "Payments", "Payouts", "Payment provider credentials"]);
      // Chromium clears a type=search box on Escape by itself and Firefox does not, so the keydown is sent as a plain event too: the page must clear the box.
      await search.dispatchEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
      await expect(menu(page).getByRole("link")).toHaveText([...first, ...settingsLinks, "Metafields", ...moreSettingsLinks]);
      await search.fill("pay");
      await page.keyboard.press("Escape");
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
    });

    if (width === 390) {
      test("choosing an item or the back control by keyboard puts focus on the heading that opens", async ({ page }) => {
        await page.goto("/settings");
        await tabTo(page, link(page, "Payments"));
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeFocused();
        await tabTo(page, back(page, "Settings"));
        await page.keyboard.press("Enter");
        await expect(menu(page)).toBeVisible();
        await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeFocused();
        await openDisclosure(menu(page), "More");
        await tabTo(page, link(page, "Approvals"));
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeFocused();
      });
    }

    test("opens a nested Webhooks link with Notifications selected", async ({ context }) => {
      const page = await context.newPage();
      await page.goto("/settings/notifications/webhooks");
      await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
      await expect(page.getByRole("tab", { name: "Webhooks" })).toHaveAttribute("aria-selected", "true");
      if (width === 390) {
        await page.getByRole("tab", { name: "Customer emails", exact: true }).click();
        await back(page, "Settings").click();
        await expect(menu(page)).toBeVisible();
      } else {
        await expect(menu(page).locator('a[aria-current="page"]')).toHaveText("Notifications");
      }
      await back(page, "admin").click();
      await expect(page).toHaveURL(/\/$/);
    });
  });
}

test("staff see Approvals and store settings while access management requires an owner", async ({ page }) => {
  await signIn(page, loadFixture().keys.staff);
  await page.goto("/settings");
  await openDisclosure(menu(page), "More");
  await expect(menu(page).getByRole("searchbox")).toHaveAttribute("title", "Archway Goods");
  await expect(link(page, "Approvals")).toBeVisible();
  await expect(link(page, "General")).toBeVisible();
  await expect(link(page, "Organization")).toHaveCount(0);
  await expect(link(page, "People and access")).toHaveCount(0);
  for (const name of ["Locations", "Languages", "Sales channels", "Customer privacy"]) {
    await expect(link(page, name)).toBeVisible();
  }
  for (const name of ["Payouts", "Partner billing", "Plan", "Billing"]) {
    await openDisclosure(menu(page), "More");
    await expect(link(page, name === "Plan" ? "Plan and billing" : name)).toHaveCount(0);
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
  await chooseOption(page, dialog.getByLabel("Country/region"), "Canada");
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

  const row = page.getByRole("link", { name: new RegExp(name) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Ottawa");
  await row.click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await expect(page.getByLabel("City")).toHaveValue("Ottawa");
  await page.getByLabel("City").fill("Montreal");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("City")).toHaveValue("Montreal");

  await page.getByRole("button", { name: "Deactivate", exact: true }).click();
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
  const language = (name: string) => languageRow(page, name);
  const unused = async () => {
    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    await dialog.getByLabel("Language").click();
    const labels = (await page.getByRole("option").allInnerTexts()).filter((label) => label && label !== "Select a language");
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect(labels.length, "languages the picker still offers").toBeGreaterThanOrEqual(2);
    return labels;
  };
  async function addLanguage(name: string) {
    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    await chooseOption(page, dialog.getByLabel("Language"), name);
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
  await expect(page.getByText("This page could not be found.")).toBeVisible();
  // The proxy answers with Next's own page, outside the menu.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(["404"]);
  const known = await page.goto("/settings?section=shipping");
  expect(known?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Shipping and locations", level: 1 })).toBeVisible();
});
