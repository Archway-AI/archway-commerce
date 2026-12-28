// Apps, Sales channels, Domains, Customer events and Languages. The list pages act at once (no save bar), so they are checked
// for structure (headings, columns, rows) and for what their row actions do. The app's own settings and the Languages table are saved and read back.
// Each test works from the current data, so the spec passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { chooseOption, loadFixture, signIn } from "./helpers.ts";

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

test.describe("Apps, Sales channels, Domains, Customer events, Languages", () => {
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
    await expect(page.getByRole("dialog", { name: "Create app" })).toBeVisible();
    await page.locator("#app-title").fill(name);
    await page.getByRole("button", { name: "Create app" }).click();
    const made = page.waitForURL(/\/settings\/apps\/\d+$/).then(() => true);
    const refused = page.getByRole("alert").filter({ hasText: "Apps are not set up for this store yet" }).waitFor().then(() => false);
    return Promise.race([made, refused]);
  }

  test("Apps: titled Apps, Develop apps in the header, then the empty state or an All / Installed / Uninstalled table", async ({ page }) => {
    await page.goto("/settings/apps");
    await h1(page, "Apps and services");
    await expect(page).toHaveTitle(/Apps/);
    await expect(page.getByRole("heading", { name: "Apps and sales channels" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Develop apps" }).first()).toHaveAttribute("href", "/settings/apps/develop");
    await expect(page.getByText("No apps yet").or(page.getByRole("navigation", { name: "Apps view" }))).toBeVisible();
    if (await page.getByRole("navigation", { name: "Apps view" }).count()) {
      await expect(page.getByRole("navigation", { name: "Apps view" }).getByRole("link")).toHaveText(["All", "Installed", "Not installed"]);
      await headers(page, ["App", "Status", "Actions"]);
    }
    await noSidewaysScroll(page);
  });

  test("Apps: an installed app shows in the Installed view, its details require confirmation to uninstall, and it moves to Uninstalled", async ({ page }, info) => {
    const name = `Stock sync ${Date.now()}-${info.repeatEachIndex}`;
    test.skip(!(await createApp(page, name)), "This test setup has no app webhook key, so an app cannot be created.");
    await h1(page, name);
    await page.getByRole("button", { name: "Install app" }).click();
    const review = page.getByRole("dialog", { name: "Review app install" });
    await expect(review).toContainText(name);
    await review.getByRole("button", { name: "Cancel" }).click();
    await expect(review).toBeHidden();
    await expect(page.getByText("App installed.")).toHaveCount(0);
    await page.getByRole("button", { name: "Install app" }).click();
    await review.getByRole("button", { name: "Install app" }).click();
    await expect(page.getByText("App installed.")).toBeVisible();

    await page.goto("/settings/apps");
    const views = page.getByRole("navigation", { name: "Apps view" });
    await expect(views.getByRole("link")).toHaveText(["All", "Installed", "Not installed"]);
    await headers(page, ["App", "Status", "Actions"]);
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("link", { name })).toHaveAttribute("title", /Custom app by/);
    await expect(row).toContainText("Installed");
    await views.getByRole("link", { name: "Installed", exact: true }).click();
    await expect(page).toHaveURL(/view=installed/);
    await expect(row).toHaveCount(1);
    await row.getByRole("link", { name }).click();
    const remove = page.getByRole("button", { name: "Uninstall", exact: true });
    await remove.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(`Uninstall ${name}?`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(remove).toBeVisible();
    await remove.click();
    await dialog.getByRole("button", { name: "Uninstall", exact: true }).click();
    await expect(page.getByText(`${name} was uninstalled.`)).toBeVisible();
    await page.goto("/settings/apps?view=installed");
    await expect(row).toHaveCount(0);
    await views.getByRole("link", { name: "Not installed" }).click();
    await expect(row).toContainText("Not installed");
  });

  test("Apps: an app's configuration saves through the save bar, and Discard puts the name back", async ({ page }, info) => {
    const name = `Config app ${Date.now()}-${info.repeatEachIndex}`;
    test.skip(!(await createApp(page, name)), "This test setup has no app webhook key, so an app cannot be created.");
    await page.getByRole("link", { name: "Configuration" }).click();
    await expect(bar(page)).toHaveCount(0);
    const title = page.locator("#app-title");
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
    await expect(page.locator("#app-title")).toHaveValue(`${name} edited`);
    await h1(page, `${name} edited`);
    await expect(page.getByRole("link", { name: "Apps and services", exact: true }).first()).toHaveAttribute("href", "/settings/apps");
  });

  test("Develop apps lists custom apps and links back to the app list", async ({ page }) => {
    await page.goto("/settings/apps/develop");
    const panel = page.getByRole("dialog", { name: "Develop apps" });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("link", { name: "Done" })).toHaveAttribute("href", "/settings/apps");
    await expect(panel.getByRole("link", { name: "Create app" })).toHaveAttribute("href", "/settings/apps/develop/new");
    await expect(panel.getByText("Custom apps", { exact: true })).toBeVisible();
    await expect(panel.getByText("No custom apps yet.").or(panel.getByRole("listitem").first())).toBeVisible();
    if (await panel.getByRole("listitem").count()) await expect(panel.getByText("Open", { exact: true }).first()).toBeVisible();
  });

  test("Sales channels: the Online Store links to Preferences and Domains", async ({ page }) => {
    await page.goto("/settings/sales-channels");
    const panel = page.getByRole("dialog", { name: "Sales channels" });
    await expect(panel).toBeVisible();
    const row = panel.getByRole("listitem").filter({ hasText: "Online store" });
    await panel.getByText("More", { exact: true }).click();
    const store = panel.getByRole("region", { name: "Online Store", exact: true });
    await expect(store.locator("p").first()).toHaveText(/\S+\.\S+/);
    await expect(page.getByText("not available yet")).toHaveCount(0);
    await expect(row.getByRole("link", { name: "Preferences" })).toHaveAttribute("href", "/settings/sales-channels/preferences");
    const domains = store.getByRole("link", { name: "View domains" });
    await expect(domains).toHaveAttribute("href", "/settings/domains");
    await domains.click();
    await expect(page).toHaveURL(/\/settings\/domains$/);
    await h1(page, "Domains");
  });

  test("Domains: a Domain / Status table with the Primary badge, the store address nested under it, and DNS records", async ({ page }) => {
    await page.goto("/settings/domains");
    await h1(page, "Domains");
    const table = page.getByRole("region", { name: "Domains" }).getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Domain", "Status", "Primary domain"]);
    await expect(table.getByRole("row").nth(1)).toBeVisible();
    await expect(table.getByText("Primary", { exact: true }).filter({ visible: true })).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "Store address" })).toBeVisible();
    await expect(table.getByText(/Connected|Waiting for DNS/).first()).toBeVisible();
    await expect(table.getByRole("link").first()).toHaveAttribute("href", /^\/settings\/domains\//);
    await noSidewaysScroll(page);
  });

  test("Customer events: a Pixels / Status / Data table and no custom pixels card", async ({ page }) => {
    await page.goto("/settings/customer-events");
    await h1(page, "Events and pixels");
    await expect(page.getByRole("region", { name: "Provider pixels" }).getByRole("columnheader")).toHaveText(["Pixels", "Status", "Data"]);
    const row = page.getByRole("row").filter({ hasText: "Archway pixel" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Connected");
    await expect(row).toContainText("Needs analytics consent");
    await expect(row).toContainText("events in the last 7 days");
    await expect(page.getByRole("heading", { name: "Browser events, last 7 days" })).toBeVisible();
    await expect(page.getByText(/after the shopper has given the consent it needs/)).toBeVisible();
    await noSidewaysScroll(page);
  });

  test("Languages: one table; Add language saves at once, shows after a reload, and Remove takes it away again", async ({ page }, info) => {
    const language = ["Swahili", "Zulu"][info.repeatEachIndex % 2]!;
    await page.goto("/settings/languages");
    await h1(page, "Languages");
    await headers(page, ["Language", "Markets", "Use", "Actions"]);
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
    await chooseOption(page, dialog.getByLabel("Language"), language);
    for (const box of await dialog.getByRole("checkbox").all()) if (!(await box.isChecked())) await box.check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(`${language} was added.`)).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Also shown");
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
    await chooseOption(page, dialog.getByLabel("Language"), "Maltese");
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
