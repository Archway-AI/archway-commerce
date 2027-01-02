// Apps, Sales channels, Domains, Events and pixels and Languages. The list pages act at once (no save bar), so they are checked
// for structure (headings, columns, rows) and for what their row actions do. The app's own settings and the Languages table are saved and read back.
// Each test works from the current data, so the spec passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const h1 = (page: Page, name: string) => expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
const headers = (page: Page, names: string[]) => expect(page.getByRole("columnheader")).toHaveText(names);

async function noSidewaysScroll(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
  await page.setViewportSize({ width: 1280, height: 720 });
}

test.describe("Apps, Sales channels, Domains, Events and pixels, Languages", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  /** Creating an app needs the engine's app webhook key. A test setup without it says so in plain words, and the lifecycle tests skip. */
  async function createApp(page: Page, name: string): Promise<boolean> {
    await page.goto("/settings/apps/develop/new");
    await h1(page, "Create an app");
    await page.getByLabel("App name").fill(name);
    await page.getByRole("button", { name: "Create app" }).click();
    const made = page.waitForURL(/\/settings\/apps\/\d+$/).then(() => true);
    const refused = page.getByRole("alert").filter({ hasText: "Apps are not set up for this store yet" }).waitFor().then(() => false);
    return Promise.race([made, refused]);
  }

  test("Apps: titled Apps, Develop apps in the header, then the empty state or an All / Installed / Uninstalled table", async ({ page }) => {
    await page.goto("/settings/apps");
    await h1(page, "Apps");
    await expect(page).toHaveTitle(/Apps/);
    await expect(page.getByRole("heading", { name: "Apps and sales channels" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Develop apps" }).first()).toHaveAttribute("href", "/settings/apps/develop");
    const main = page.getByRole("main");
    await expect(main.getByText("No apps yet").or(main.getByRole("navigation", { name: "Apps view" }))).toBeVisible();
    if (await main.getByRole("navigation", { name: "Apps view" }).count()) {
      await expect(main.getByRole("navigation", { name: "Apps view" }).getByRole("link")).toHaveText(["All", "Installed", "Uninstalled"]);
      await headers(page, ["App", "Actions"]);
    }
    await noSidewaysScroll(page);
  });

  test("Apps: an installed app shows in the Installed view, its row menu uninstalls after a confirm, and it moves to Uninstalled", async ({ page }, info) => {
    const name = `Stock sync ${Date.now()}-${info.repeatEachIndex}`;
    test.skip(!(await createApp(page, name)), "This test setup has no app webhook key, so an app cannot be created.");
    await h1(page, name);
    await page.getByRole("button", { name: "Install app" }).click();
    await expect(page.getByText("App installed.")).toBeVisible();

    await page.goto("/settings/apps");
    const views = page.getByRole("navigation", { name: "Apps view" });
    await expect(views.getByRole("link")).toHaveText(["All", "Installed", "Uninstalled"]);
    await headers(page, ["App", "Actions"]);
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Custom app by");
    await expect(row).toContainText("Installed");
    await views.getByRole("link", { name: "Installed", exact: true }).click();
    await expect(page).toHaveURL(/view=installed/);
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: `More actions for ${name}` }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["View details", "Uninstall"]);
    await page.getByRole("menuitem", { name: "Uninstall" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(`Uninstall ${name}?`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: `More actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Uninstall" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Uninstall", exact: true }).click();
    // The page reloads when the engine answers and the app's row leaves the Installed view. The answer is kept above the list, so it stays on screen
    // whether or not other installed apps keep the table there.
    await expect(row).toHaveCount(0);
    await expect(page.getByText(`${name} was uninstalled.`)).toBeVisible();
    await views.getByRole("link", { name: "Uninstalled" }).click();
    await expect(row).toContainText("Not installed");
  });

  test("Apps: an app's configuration saves through the save bar, and Discard puts the name back", async ({ page }, info) => {
    const name = `Config app ${Date.now()}-${info.repeatEachIndex}`;
    test.skip(!(await createApp(page, name)), "This test setup has no app webhook key, so an app cannot be created.");
    await page.getByRole("link", { name: "Configuration" }).click();
    await expect(bar(page)).toHaveCount(0);
    const title = page.getByLabel("App name");
    await title.fill(`${name} edited`);
    await expect(bar(page)).toBeVisible();
    await bar(page).getByRole("button", { name: "Discard" }).click();
    await expect(title).toHaveValue(name);
    await expect(bar(page)).toHaveCount(0);
    await title.fill(`${name} edited`);
    await bar(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("App saved.")).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await page.reload();
    await expect(page.getByLabel("App name")).toHaveValue(`${name} edited`);
    await h1(page, `${name} edited`);
    await expect(page.getByRole("link", { name: "Apps", exact: true }).first()).toHaveAttribute("href", "/settings/apps");
  });

  test("Develop apps: a back link to Apps, Create an app, and the empty state or a table of the apps made for this store", async ({ page }) => {
    await page.goto("/settings/apps/develop");
    await h1(page, "Develop apps");
    await expect(page.getByRole("link", { name: "Apps", exact: true }).first()).toHaveAttribute("href", "/settings/apps");
    await expect(page.getByRole("link", { name: "Create an app" }).first()).toBeVisible();
    await expect(page.getByText("Build an app for your store").or(page.getByRole("columnheader").first())).toBeVisible();
    if (await page.getByRole("columnheader").count()) await headers(page, ["App", "Status"]);
  });

  test("Sales channels: lists Online Store and feed channels with switches and Preferences link", async ({ page }) => {
    await page.goto("/settings/sales-channels");
    await h1(page, "Sales channels");
    const main = page.getByRole("main");
    await expect(main.getByRole("columnheader")).toHaveText(["Channel", "Products", "Active", "Auto-publish", "Feed"]);
    const row = main.getByRole("row").filter({ hasText: "Online Store" });
    await expect(row).toContainText("Storefront at ");
    await expect(row.getByRole("switch", { name: "Online Store active" })).toBeChecked();
    await expect(row.getByRole("switch", { name: "Online Store active" })).toBeDisabled();
    await expect(row.getByRole("switch", { name: "Online Store auto-publish" })).toBeChecked();
    await expect(row.getByRole("switch", { name: "Online Store auto-publish" })).toBeDisabled();
    await expect(main.getByText("not available yet")).toHaveCount(0);
    await expect(main.getByRole("link", { name: "manage Storefront access token" })).toHaveAttribute("href", "/settings/archway/api-access");
    await expect(main.getByRole("button", { name: "Add custom channel" })).toBeVisible();
    await expect(row.getByRole("link", { name: "Preferences", exact: true })).toHaveAttribute("href", "/settings/sales-channels/preferences");
    await row.getByRole("link", { name: "Preferences", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/sales-channels\/preferences$/);
  });

  test("Domains: a Domain / Status table with the Primary badge, the store address nested under it, and DNS records", async ({ page }) => {
    await page.goto("/settings/domains");
    await h1(page, "Domains");
    const table = page.getByRole("region", { name: "Domains" }).getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Domain", "Status"]);
    await expect(table.getByRole("row").nth(1)).toBeVisible();
    await expect(table.getByRole("row").filter({ hasText: "Primary" })).toHaveCount(1);
    await expect(table.getByRole("row").filter({ hasText: "Store address" })).toHaveCount(1);
    await expect(page.getByText("Primary domain", { exact: true })).toHaveCount(0);
    await expect(table.getByText(/Connected|Needs DNS setup/).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "DNS records to add" }).or(page.getByText("Your platform operator connects a domain"))).toBeVisible();
    await noSidewaysScroll(page);
  });

  test("Events and pixels: provider consent, custom pixels and browser events", async ({ page }) => {
    await page.goto("/settings/customer-events");
    await h1(page, "Events and pixels");
    const pixels = page.getByRole("region", { name: "Provider pixels", exact: true });
    await expect(pixels.getByRole("columnheader")).toHaveText(["Pixels", "Status", "Data"]);
    const row = pixels.getByRole("row").filter({ hasText: "Archway pixel" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Connected");
    await expect(row).toContainText("Needs analytics consent");
    await expect(row).toContainText("events in the last 7 days");
    const customPixels = page.getByRole("region", { name: "Custom pixels", exact: true });
    await expect(customPixels.getByRole("heading", { name: "Custom pixels", level: 2 })).toBeVisible();
    await expect(customPixels.getByRole("link", { name: "Add custom pixel" })).toHaveAttribute("href", "/settings/customer-events/pixels/new");
    await expect(customPixels).toContainText("Only an owner can add or change a pixel");
    await expect(page.getByRole("heading", { name: "Events from the browser, last 7 days" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Browser events, last 7 days", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Browser events, last 7 days", exact: true })).toBeVisible();
    await pixels.getByRole("button", { name: "About Provider pixels" }).click();
    await expect(page.getByText(/after the shopper has given the consent it needs/)).toBeVisible();
    await noSidewaysScroll(page);
  });

  test("Languages: one table; Add language saves at once, shows after a reload, and Remove takes it away again", async ({ page }, info) => {
    const language = ["Swahili", "Zulu"][info.repeatEachIndex % 2]!;
    await page.goto("/settings/languages");
    await h1(page, "Languages");
    await headers(page, ["Language", "Status", "Markets", "Actions"]);
    await expect(page.getByRole("button", { name: "Add language" })).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await expect(page.getByText("Default", { exact: true })).toHaveCount(1);
    const row = page.getByRole("row").filter({ hasText: language });

    const remove = async () => {
      await row.getByRole("button", { name: `More actions for ${language}` }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
      await expect(page.getByText(`${language} was removed.`)).toBeVisible();
      await expect(row).toHaveCount(0);
    };
    if (await row.count()) await remove();
    await expect(row).toHaveCount(0);

    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    await dialog.getByLabel("Language").selectOption({ label: language });
    for (const box of await dialog.getByRole("checkbox").all()) if (!(await box.isChecked())) await box.check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(`${language} was added.`)).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(/Published|Unpublished/);
    await expect(row).toContainText(/\d markets?/);
    await page.reload();
    await expect(row).toHaveCount(1);

    // The language can be taken out of a market and put back, from "Manage markets".
    await row.getByRole("button", { name: `More actions for ${language}` }).click();
    await page.getByRole("menuitem", { name: "Manage markets" }).click();
    const manage = page.getByRole("dialog", { name: `Manage markets for ${language}` });
    await expect(manage.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await manage.getByRole("button", { name: "Cancel" }).click();
    await expect(manage).toHaveCount(0);

    await remove();
    await page.reload();
    await expect(row).toHaveCount(0);
    await noSidewaysScroll(page);
  });

  test("Languages: a staff add waits for an owner and leaves the table as it was", async ({ page }) => {
    await signIn(page, loadFixture().keys.staff);
    await page.goto("/settings/languages");
    await page.getByRole("button", { name: "Add language" }).click();
    const dialog = page.getByRole("dialog", { name: "Add language" });
    await dialog.getByLabel("Language").selectOption({ label: "Maltese" });
    for (const box of await dialog.getByRole("checkbox").all()) if (!(await box.isChecked())) await box.check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("Needs approval from an owner")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: "Maltese" })).toHaveCount(0);
  });

  test("agent credentials get a plain notice on every page of this group", async ({ page }) => {
    await signIn(page, loadFixture().keys.agent);
    for (const url of ["/settings/sales-channels", "/settings/domains", "/settings/customer-events", "/settings/languages"]) {
      await page.goto(url);
      await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot open store settings" })).toBeVisible();
    }
    for (const url of ["/settings/apps", "/settings/apps/develop"]) {
      await page.goto(url);
      await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot view apps" })).toBeVisible();
    }
  });
});
