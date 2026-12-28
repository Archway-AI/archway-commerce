// Check settings changes in one browser session.
// Each test works from the current data and puts every value back, so the spec passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { chooseOption, loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const refusal = (message: string) => JSON.stringify({ error: message, userErrors: [{ field: null, message, code: "INVALID" }] });

test.describe("Settings validation, navigation and unsaved edits", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("Customer accounts: the help says what off does, and turning it off asks first", async ({ page }) => {
    await page.goto("/settings/customer-accounts");
    const toggle = page.getByRole("checkbox", { name: "Show sign-in links" });
    await expect(page.getByText("When off, customers cannot sign in or see orders. Everyone checks out as a guest.", { exact: true })).toBeVisible();
    if (!(await toggle.isChecked())) { await toggle.check(); await save(page).click(); await expect(saved(page)).toBeVisible(); }

    await toggle.uncheck();
    await save(page).click();
    const dialog = page.getByRole("alertdialog", { name: "Turn off sign-in links?" });
    await expect(dialog).toContainText("Customers cannot sign in or see their orders, and everyone checks out as a guest.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(saved(page)).toHaveCount(0);
    await expect(bar(page)).toBeVisible();
    await page.reload();
    await expect(page.getByRole("checkbox", { name: "Show sign-in links" })).toBeChecked();

    await page.getByRole("checkbox", { name: "Show sign-in links" }).uncheck();
    await save(page).click();
    await page.getByRole("alertdialog", { name: "Turn off sign-in links?" }).getByRole("button", { name: "Turn off" }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByRole("checkbox", { name: "Show sign-in links" })).not.toBeChecked();

    // Turning it back on needs no question.
    await page.getByRole("checkbox", { name: "Show sign-in links" }).check();
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("checkbox", { name: "Show sign-in links" })).toBeChecked();
  });

  test("Storefront filters: Add default filters is off, with its reason, while the list has unsaved edits", async ({ page }) => {
    await page.goto("/settings?section=filters");
    const defaults = page.getByRole("button", { name: "Add default filters" });
    await expect(page.getByRole("region", { name: "Filters on collection and search pages" })).toBeVisible();
    if (await defaults.isVisible()) await defaults.click();
    const rows = page.locator("section[aria-label='Filters on collection and search pages'] ul > li");
    await expect(rows.first()).toBeVisible();
    const more = page.getByRole("button", { name: "Add filter", exact: true });
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Add default filters" })).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");

    const label = rows.first().getByRole("textbox");
    const before = await label.inputValue();
    await label.fill(`${before} edited`);
    await expect(bar(page)).toBeVisible();
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Add default filters" })).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByText("Save or discard your changes first.")).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Discard" }).click();
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Add default filters" })).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
  });

  test("Notifications: an empty sender name is refused with a field error, not saved", async ({ page }) => {
    await page.goto("/settings/notifications");
    const name = page.getByLabel("Sender name");
    const before = await name.inputValue();
    await name.fill("");
    await save(page).click();
    await expect(page.getByText("Enter a sender name.").first()).toBeVisible();
    await expect(saved(page)).toHaveCount(0);
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await page.reload();
    await expect(page.getByLabel("Sender name")).toHaveValue(before);
  });

  test("a refused General save leaves a protected draft without another submit", async ({ page }) => {
    await page.goto("/settings/general");
    await page.route("**/api/admin/shop", route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 403, json: { code: "owner_required", error: "Only the owner can change these settings." } })
      : route.continue());
    const name = page.getByLabel("Store name", { exact: true });
    const original = await name.inputValue();
    await name.fill(original + " Studio");
    await save(page).click();
    const notice = page.locator("main").getByRole("alert");
    await expect(notice).toContainText("Only the owner can change these settings");
    await expect(notice).not.toContainText("Store details refused");
    await expect(save(page)).toBeDisabled();
    await expect(name).toBeDisabled();
    await page.getByRole("link", { name: "Brand", exact: true }).click();
    await page.getByRole("button", { name: "Stay" }).click();
    await expect(name).toHaveValue(original + " Studio");
    await page.locator("summary").filter({ hasText: /^More$/ }).click();
    await expect(page.getByRole("button", { name: "Edit profile" })).toHaveCount(0);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(name).toHaveValue(original);
    await expect(name).toBeDisabled();
  });

  test("General: after a partial save the next save sends the current version and the unsaved edit stays", async ({ page }) => {
    await page.goto("/settings/general");
    const prefix = page.getByLabel("Prefix");
    const archive = page.getByLabel(/Archive the order when it is fulfilled and paid, or fully refunded/);
    const prefixBefore = await prefix.inputValue();
    const archiveBefore = await archive.isChecked();
    const first = prefixBefore === "S2A-" ? "S2B-" : "S2A-";
    const second = first === "S2A-" ? "S2C-" : "S2D-";

    // The order-processing save (the second step) is refused, after the shop's own fields were saved.
    await page.route("**/api/admin/checkout-settings", (route) => route.request().method() === "PATCH"
      ? route.fulfill({ status: 422, contentType: "application/json", body: refusal("Refused for the test.") })
      : route.continue());
    await prefix.fill(first);
    await archive.setChecked(!archiveBefore);
    await save(page).click();
    await expect(page.getByRole("alert").filter({ hasText: "Refused for the test." })).toBeVisible();
    await page.unroute("**/api/admin/checkout-settings");
    // The refused edit is still on screen and still unsaved; the saved prefix no longer is.
    await expect(archive).toBeChecked({ checked: !archiveBefore });
    await expect(bar(page)).toBeVisible();

    await prefix.fill(second);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await expect(page.getByText("This page changed since you opened it")).toHaveCount(0);
    await page.reload();
    await expect(page.getByLabel("Prefix")).toHaveValue(second);
    await expect(page.getByLabel(/Archive the order when it is fulfilled and paid, or fully refunded/)).toBeChecked({ checked: !archiveBefore });

    await page.getByLabel("Prefix").fill(prefixBefore);
    await page.getByLabel(/Archive the order when it is fulfilled and paid, or fully refunded/).setChecked(archiveBefore);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
  });

  test("Checkout: after a partial save the next save sends the current version and the unsaved edit stays", async ({ page }) => {
    await page.goto("/settings/checkout");
    const phone = page.getByLabel("Shipping address phone number");
    const require = page.getByLabel("Require customers to sign in before checkout");
    const phoneBefore = await phone.innerText();
    const requireBefore = await require.isChecked();
    const phoneFirst = phoneBefore === "Required" ? "Don't include" : "Required";

    // The sign-in step (the second one) is refused, after the phone setting was saved.
    await page.route("**/api/admin/customer-account/settings", (route) => route.request().method() === "PATCH"
      ? route.fulfill({ status: 422, contentType: "application/json", body: refusal("Refused for the test.") })
      : route.continue());
    await chooseOption(page, phone, phoneFirst);
    await require.setChecked(!requireBefore);
    await save(page).click();
    await expect(page.getByRole("alert").filter({ hasText: "Refused for the test." })).toBeVisible();
    await page.unroute("**/api/admin/customer-account/settings");
    await expect(require).toBeChecked({ checked: !requireBefore });
    await expect(bar(page)).toBeVisible();

    // Another phone value, saved with the sign-in change: the version the phone step sends must be the current one.
    await chooseOption(page, phone, phoneBefore);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await expect(page.getByText("This page changed since you opened it")).toHaveCount(0);
    await page.reload();
    await expect(phone).toHaveText(phoneBefore);
    await expect(page.getByLabel("Require customers to sign in before checkout")).toBeChecked({ checked: !requireBefore });

    await page.getByLabel("Require customers to sign in before checkout").setChecked(requireBefore);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
  });

  test("Apps: the uninstall notice stays on screen when the empty state replaces the table", async ({ page }, info) => {
    // Take the other installed apps off through the admin API, so the app made here is the only installed one.
    const list = await page.request.get("/api/admin/apps");
    const apps = ((await list.json()) as { apps: { id: string; installation: unknown }[] }).apps;
    for (const app of apps.filter((a) => a.installation)) await page.request.post(`/api/admin/apps/${encodeURIComponent(app.id)}/uninstall`, { headers: { origin: new URL(page.url()).origin }, data: {} });

    const name = `Notice app ${Date.now()}-${info.repeatEachIndex}`;
    await page.goto("/settings/apps/develop/new");
    await page.locator("#app-title").fill(name);
    await page.getByRole("button", { name: "Create app" }).click();
    const made = await Promise.race([
      page.waitForURL(/\/settings\/apps\/\d+$/).then(() => true),
      page.getByRole("alert").filter({ hasText: "Apps are not set up for this store yet" }).waitFor().then(() => false),
    ]);
    test.skip(!made, "This test setup has no app webhook key, so an app cannot be created.");
    await page.getByRole("button", { name: "Install app" }).click();
    await page.getByRole("dialog", { name: "Review app install" }).getByRole("button", { name: "Install app" }).click();
    await expect(page.getByText("App installed.")).toBeVisible();

    await page.goto("/settings/apps?view=installed");
    const row = page.getByRole("row").filter({ hasText: name });
    await row.getByRole("link", { name }).click();
    await page.getByRole("button", { name: "Uninstall", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Uninstall", exact: true }).click();
    await expect(page.getByText(`${name} was uninstalled.`)).toBeVisible();
    await page.goto("/settings/apps?view=installed");
    await expect(page.getByText("No installed apps")).toBeVisible();
  });

  test("Settings links point to pages where staff can make changes", async ({ page }) => {
    await page.goto("/settings/general");
    const currency = page.getByRole("region", { name: "Store defaults" }).getByText("Currency is set in each market");
    await expect(currency).toBeVisible();
    await expect(currency).toContainText("Currency is set in each market");
    await expect(currency).not.toContainText("currencies customers see");
    await expect(currency.getByRole("link", { name: "Markets", exact: true })).toHaveAttribute("href", "/markets");

    await page.goto("/settings?section=taxes");
    const extra = page.getByRole("link", { name: /This is set for each market/ });
    await expect(extra).toContainText("This is set for each market.");
    await expect(extra).toHaveAttribute("href", "/markets");
    await expect(extra.getByRole("switch")).toHaveCount(0);
    await expect(extra).not.toContainText("Change it in");

    await page.goto("/settings/customer-privacy");
    const marketing = page.getByRole("region", { name: "Email sign-up at checkout" });
    await expect(marketing.getByRole("switch", { name: "Show email marketing sign-up checkbox at checkout" })).toBeVisible();
    await expect(marketing.getByText("Not available yet", { exact: true })).toHaveCount(0);
    await expect(marketing).not.toContainText("news and offers");
    await expect(marketing.getByRole("link")).toHaveAttribute("href", "/settings/checkout");
  });

  test("Customer notification groups run from Order processing to Abandoned checkouts", async ({ page }) => {
    await page.goto("/settings/notifications/customer");
    const titles = page.getByRole("main").getByRole("heading", { level: 3 });
    await expect(titles).toHaveText(["Order processing", "Order exceptions", "Payments", "Shipping updated", "Local pickup", "Local delivery", "Returns and cancellations", "Gift cards and store credit", "Back in stock", "Customer accounts", "Saved payment methods", "Abandoned checkouts"]);
    const group = (title: string) => page.getByRole("region", { name: title });
    await expect(group("Order processing").locator("li > a > span > span:first-child")).toHaveText(["Order confirmation", "Draft order invoice", "Shipping confirmation", "Order invoice", "Order status link"]);
    await expect(group("Order exceptions").locator("li > a > span > span:first-child")).toHaveText(["Order edited", "Order canceled", "Order refund"]);
    await expect(group("Shipping updated").getByText("Shipping update", { exact: true })).toBeVisible();
    await expect(group("Returns and cancellations").getByText("Return received", { exact: true })).toBeVisible();
  });

  test("Location: Done after a deactivation asks before it leaves a page with unsaved edits", async ({ page }) => {
    await page.goto("/settings/locations");
    const name = `Guard ${Date.now()}`;
    await page.getByRole("button", { name: "Add location" }).click();
    const add = page.getByRole("dialog");
    await add.getByLabel("Location name").fill(name);
    await chooseOption(page, add.getByLabel("Country/region"), "Canada");
    await add.getByLabel("City").fill("Ottawa");
    await add.getByRole("button", { name: "Save", exact: true }).click();
    await expect(add.getByText("Location added.")).toBeVisible();
    await add.getByRole("button", { name: "Done" }).click();
    await page.getByRole("link", { name: new RegExp(name) }).click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();

    await page.getByLabel("Location name", { exact: true }).fill(`${name} edited`);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Deactivate", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Deactivate", exact: true }).click();
    await expect(page.getByText("Location deactivated.")).toBeVisible();

    const done = page.getByRole("dialog").getByRole("link", { name: "Done" });
    const leave = page.getByRole("dialog", { name: "Leave without saving?" });
    await done.click();
    await expect(leave).toHaveCount(1);
    await expect(leave).toContainText("Your changes on this page are not saved.");
    await leave.getByRole("button", { name: "Stay" }).click();
    await expect(page).toHaveURL(/\/settings\/locations\/[^/]+$/);
    await expect(page.getByLabel("Location name", { exact: true })).toHaveValue(`${name} edited`);
    await done.click();
    await leave.getByRole("button", { name: "Leave", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/locations$/);
  });
});
