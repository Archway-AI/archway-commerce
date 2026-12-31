import { expect, test, type Locator, type Page } from "@playwright/test";
import { customerTool, openDisclosure, ENGINE, engine, loadFixture, signIn } from "./helpers.ts";

test.use({ trace: "off" });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const saveBar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const exactLink = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

async function selectChoice(field: Locator, name: string | RegExp) {
  await field.click();
  await field.page().getByRole("option", { name, exact: true }).click();
  await expect(field).toHaveAttribute("aria-expanded", "false");
}

async function findDefinition(page: Page, name: string) {
  const search = page.getByRole("searchbox", { name: "Search definitions" });
  const access = page.getByRole("combobox", { name: "Storefront access" });
  await search.fill(name);
  await selectChoice(access, "On storefront");
  await expect(access).toBeFocused();
  await search.press("Enter");
  await expect(page.getByRole("main").getByText("No matching definitions", { exact: true })).toBeVisible();
  await expect(access).toHaveText("On storefront");
  // The GET reload renders the trigger before the picker has registered its options.
  await expect(page.getByRole("search", { name: "Definitions" }).locator('select option[value="private"]')).toBeAttached();
  await access.press("Enter");
  await page.getByRole("option", { name: "Not on storefront", exact: true }).click();
  await button(page, "Filter").click();
  await expect(exactLink(page, name)).toBeVisible();
  await page.reload();
  await expect(search).toHaveValue(name);
  await expect(access).toHaveText("Not on storefront");
  await exactLink(page, "Clear filters").click();
  await expect(search).toHaveValue("");
  await expect(access).toHaveText("All access levels");
}

for (const width of [1440, 1280, 640]) {
  test.describe(`Platform at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });
    test.beforeEach(async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
    });

    test("39 custom app scopes, install review, installed filters and disconnect", async ({ page }) => {
      await page.goto("/settings/apps");
      await exactLink(page, "Develop apps").first().press("Enter");
      await exactLink(page, "Create app").first().click();
      await button(page, "Create app").click();
      await expect(page.getByText("Enter a name for the app.")).toBeVisible();
      const appName = `Inventory helper ${Date.now()}`;
      await page.locator("#app-title").fill(appName);
      await openDisclosure(page.getByRole("dialog"), "More");
      const query = page.getByLabel("Search access");
      await query.fill("nonesuch");
      await expect(page.getByText("No access matches that search.")).toBeVisible();
      await query.fill("products");
      const write = page.getByRole("checkbox", { name: /\(write_products\)/ });
      const read = page.getByRole("checkbox", { name: /\(read_products\)/ });
      await write.press("Space");
      await expect(read).toBeChecked();
      await expect(read).toBeDisabled();
      await write.uncheck();
      await read.check();
      await button(page, "Create app").click();
      await expect(title(page, appName)).toBeVisible();
      await page.getByText("For developers", { exact: true }).first().click();
      await expect(page.getByText("Requested · read_products", { exact: true })).toBeVisible();
      const installed = page.waitForResponse(r => r.url().endsWith("/install") && r.request().method() === "POST");
      await button(page, "Install app").click();
      await page.getByRole("dialog", { name: "Review app install" }).getByRole("button", { name: "Install app" }).click();
      expect((await installed).ok()).toBe(true);
      await page.goto("/settings/apps");
      const views = page.getByRole("navigation", { name: "Apps view" });
      await views.getByRole("link", { name: "Installed", exact: true }).click();
      await expect(page).toHaveURL(/view=installed/);
      const row = page.getByRole("row").filter({ hasText: appName });
      await expect(row).toContainText("Installed");
      await row.getByRole("link", { name: appName }).click();
      const remove = button(page, "Uninstall");
      await remove.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText(appName);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(remove).toBeFocused();
      await remove.press("Enter");
      await dialog.getByRole("button", { name: "Uninstall", exact: true }).click();
      await expect(page.getByText(`${appName} was uninstalled.`)).toBeVisible();
      await page.goto("/settings/apps?view=installed");
      await expect(row).toHaveCount(0);
      await views.getByRole("link", { name: "Not installed", exact: true }).click();
      await expect(page).toHaveURL(/view=uninstalled/);
      await page.reload();
      await expect(row).toContainText("Not installed");
    });

    test("39 40 Online Store, storefront preferences and primary DNS status", async ({ page }) => {
      await page.goto("/settings/archway/hosting");
      const storefront = page.getByLabel("Storefront URL", { exact: true });
      const previous = await storefront.inputValue();
      const domain = "www.archwaygoods.example";
      await storefront.fill(`https://${domain}`);
      if (previous !== `https://${domain}`) {
        await button(page, "Save").click();
        await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      }
      await page.goto("/settings/sales-channels");
      await openDisclosure(page.getByRole("dialog"), "More");
      await expect(page.getByRole("region").filter({ has: exactLink(page, "View domains") })).toContainText(domain);
      await exactLink(page, "Preferences").press("Enter");
      const home = page.getByLabel("Home page title", { exact: true });
      const before = await home.inputValue();
      await home.fill("New draft");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
      await expect(home).toHaveValue(before);
      const next = `Storefront ${width} ${Date.now()}`;
      await home.fill(next);
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await page.reload();
      await expect(home).toHaveValue(next);
      await home.fill(before);
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await page.goto("/settings/sales-channels");
      await openDisclosure(page.getByRole("dialog"), "More");
      await exactLink(page, "View domains").press("Enter");
      const primary = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Primary", exact: true }) });
      await expect(primary).toContainText(domain);
      await expect(primary).toContainText(/Connected|Waiting for DNS/);
      if (await page.getByText("Waiting for DNS", { exact: true }).count()) {
        await page.getByRole("row").filter({ hasText: "Waiting for DNS" }).first().getByRole("link").click();
        await expect(page.getByRole("heading", { name: "DNS records to add" })).toBeVisible();
        await expect(page.getByRole("columnheader", { name: "Host name" }).first()).toBeVisible();
        await page.goBack();
      }
      await page.reload();
      await expect(primary).toContainText(domain);
      await page.goto("/settings/archway/hosting");
      if (previous !== await storefront.inputValue()) {
        await storefront.fill(previous);
        await button(page, "Save").click();
        await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      }
    });

    test("40 language partial save names the saved market and supports retry", async ({ page, request }) => {
      const fx = loadFixture();
      const markets = (await engine(request, fx.keys.owner, fx.orgId, "get", "/markets")).json.markets;
      for (const [name, countryCode] of [["United States", "US"], ["Canada", "CA"]] as const) {
        if (!markets.some((m: { name: string }) => m.name === name)) {
          const response = await engine(request, fx.keys.owner, fx.orgId, "post", "/markets", {
            name, regions: [{ countryCode }], currencySettings: { baseCurrency: "USD" },
          });
          expect(response.status).toBe(201);
        }
      }
      await page.goto("/settings/languages");
      const language = "Swahili";
      const row = page.getByRole("row").filter({ hasText: language });
      const menu = button(page, `More actions for ${language}`);
      const remove = async () => {
        await menu.click();
        await page.getByRole("menuitem", { name: "Remove" }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(page.getByRole("status").filter({ hasText: "Swahili was removed." })).toBeVisible();
        await expect(row).toHaveCount(0);
      };
      if (await row.count()) await remove();
      const open = button(page, "Add language");
      await open.press("Enter");
      const dialog = page.getByRole("dialog");
      const add = dialog.getByRole("button", { name: "Add", exact: true });
      await expect(add).toBeDisabled();
      await selectChoice(dialog.getByLabel("Language"), language);
      const boxes = dialog.getByRole("checkbox");
      const savedMarket = (await boxes.first().locator("..").innerText()).trim();
      for (const box of await boxes.all()) await box.check();
      const route = "**/api/admin/markets/*";
      let writes = 0;
      await page.route(route, async r => {
        if (++writes === 2) await r.fulfill({ status: 409, json: { error: "Stale version" } });
        else await r.continue();
      });
      await add.click();
      await expect(row).toContainText("1 market");
      await expect(page.getByRole("alert").filter({ hasText: savedMarket })).toContainText(/changed since/);
      await page.unroute(route);
      await page.reload();
      await menu.click();
      await page.getByRole("menuitem", { name: "Manage markets" }).press("Enter");
      await expect(button(page, "Save")).toBeDisabled();
      for (const box of await boxes.all()) await box.check();
      await button(page, "Save").click();
      await expect(row).toContainText("2 markets");
      await page.reload();
      await expect(row).toContainText("Also shown");
      await remove();
      await page.reload();
      await expect(row).toHaveCount(0);
    });

    test("41 browser pixel rejects missing analytics consent, counts one accepted event and ignores duplicates", async ({ page, request }) => {
      await page.goto("/settings/customer-events");
      const row = page.getByRole("row").filter({ hasText: "Archway pixel" });
      await expect(row).toContainText("Needs analytics consent");
      await expect(row).toContainText("Connected");
      const before = Number((await row.innerText()).match(/(\d+) events? in the last 7 days/)?.[1]);
      const about = page.locator("summary").filter({ hasText: "Provider pixels and connections" });
      await about.press("Enter");
      await expect(row).toBeHidden();
      await about.press("Enter");
      await expect(page.getByText(/after the shopper has given the consent it needs/)).toBeVisible();
      await page.keyboard.press("Escape");
      const fx = loadFixture() as ReturnType<typeof loadFixture> & { storefrontToken: string };
      const events = [{ event_id: crypto.randomUUID(), name: "page_viewed", timestamp: new Date().toISOString() }];
      const send = (analytics: boolean) => request.post(`${ENGINE}/api/collect`, {
        headers: { "X-Shopify-Storefront-Access-Token": fx.storefrontToken },
        data: { consent: { analytics, marketing: false }, events },
      });
      expect((await send(false)).status()).toBe(403);
      await page.reload();
      const activity = (count: number) => `${count} ${count === 1 ? "event" : "events"} in the last 7 days`;
      await expect(row).toContainText(activity(before));
      expect((await (await send(true)).json()).accepted).toBe(1);
      expect((await (await send(true)).json()).duplicates).toBe(1);
      await page.reload();
      await expect(row).toContainText(activity(before + 1));
      await expect(page.getByText("Page viewed", { exact: true })).toBeVisible();
      await expect(page.getByText("Only an owner can add or change a pixel")).toBeVisible();
      await expect(row).toContainText("Last event");
      await about.click();
      await expect(row).toBeHidden();
      await about.click();
      await expect(page.getByText(/after the shopper has given the consent it needs/)).toBeVisible();
    });

    test("42 recipients, template discovery and test readiness", async ({ page }) => {
      await page.goto("/settings/notifications");
      await page.getByRole("tab", { name: "Staff emails" }).click();
      const add = button(page, "Add recipient");
      await add.click();
      await page.keyboard.press("Escape");
      await expect(add).toBeFocused();
      await add.press("Enter");
      const dialog = page.getByRole("dialog");
      const email = dialog.getByLabel("Email address");
      await email.fill("invalid");
      await email.press("Enter");
      await expect(dialog.getByText("Enter one email address")).toBeVisible();
      const address = `platform-${Date.now()}@example.test`;
      await email.fill(address.toUpperCase());
      await dialog.getByRole("button", { name: "Add recipient" }).click();
      await expect(dialog).toBeHidden();
      await page.reload();
      await expect(page.getByRole("list", { name: "Recipients" })).toContainText(address);
      await button(page, `More actions for ${address}`).click();
      await page.getByRole("menuitem", { name: "Remove" }).press("Enter");
      await expect(page.getByText(address, { exact: true })).toHaveCount(0);
      await page.reload();
      await expect(page.getByText(address, { exact: true })).toHaveCount(0);

      await page.goto("/settings/notifications");
      await openDisclosure(page.locator("main"), "More");
      await page.getByRole("link", { name: /^Customer notifications/ }).click();
      await expect(page.getByRole("region", { name: "Order processing" })).toContainText("Order confirmation");
      await expect(exactLink(page, "Email templates")).toHaveAttribute("href", "/settings/notifications/templates");
      await exactLink(page, "Email templates").press("Enter");
      const search = page.getByRole("searchbox", { name: "Search email templates" });
      await search.fill("impossible result");
      await button(page, "Show all notifications").click();
      await expect(search).toHaveValue("");
      await page.getByRole("tab", { name: "Customer", exact: true }).click();
      await search.fill("Order confirmation");
      await page.getByRole("link", { name: /^Order confirmation/ }).click();
      await openDisclosure(page.locator("main"), "For developers");
      await expect(page.getByLabel(/Email body/)).toHaveAttribute("readonly", "");
      await expect(button(page, "Send test")).toBeDisabled();
      await expect(page.getByText(/staff email address/)).toBeVisible();
    });

    test("42 subject preview, save receipt and reversible confirmation", async ({ page }) => {
      await page.goto("/settings/notifications/order_confirmation");
      const input = page.getByLabel("Email subject");
      const original = await input.inputValue();
      await input.fill("Unsaved text");
      await button(page, "Discard").press("Enter");
      await expect(input).toHaveValue(original);
      const edited = `Order received ${Date.now()}`;
      await input.fill(edited);
      await expect(page.getByText(edited, { exact: true })).toBeVisible();
      await button(page, "Plain text").click();
      await expect(page.locator("pre")).toBeVisible();
      await button(page, "Save").click();
      await expect(page.getByText("Notification template saved.")).toBeVisible();
      await page.reload();
      await expect(input).toHaveValue(edited);
      const revert = button(page, "Use defaults");
      await revert.click();
      const dialog = page.getByRole("dialog", { name: /Restore the default template/ });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(revert).toBeFocused();
      await expect(input).toHaveValue(edited);
      await revert.press("Enter");
      await dialog.getByRole("button", { name: "Use defaults" }).click();
      await expect(page.getByText("Reverted to the default template.")).toBeVisible();
      await page.reload();
      await expect(revert).toHaveCount(0);
    });

    test("42 each available template supports subject discard, save, reload and restoration", async ({ page, request }) => {
      test.setTimeout(600_000);
      const fx = loadFixture();
      const list = await engine(request, fx.keys.owner, fx.orgId, "get", "/notifications");
      const templates = list.json.notifications as { handle: string; subject: string; canDisable: boolean; customized: boolean }[];
      expect(templates.length).toBeGreaterThanOrEqual(23);
      await page.goto("/settings/notifications/templates");
      for (const { handle, customized } of templates) {
        const href = `/settings/notifications/${handle}`;
        await expect(page.locator(`a[href="${href}"]`)).toHaveCount(1);
        expect(customized, `Expected a fresh template for ${handle}`).toBe(false);
      }
      for (const { handle, subject, canDisable } of templates) {
        await test.step(handle, async () => {
          await page.goto(`/settings/notifications/${handle}`);
          const subjectField = page.getByLabel("Email subject");
          await expect(subjectField).toHaveValue(subject);
          const editable = page.getByRole("checkbox", { name: /^(Enabled|Disabled)$/ });
          await expect(editable).toHaveCount(canDisable ? 1 : 0);
          if (canDisable) await editable.click();
          await subjectField.fill("Temporary subject");
          await button(page, "Discard").click();
          await expect(subjectField).toHaveValue(subject);
          const changed = `Preview for ${handle}`;
          await subjectField.fill(changed);
          await expect(page.getByText(changed, { exact: true })).toBeVisible();
          await button(page, "Save").click();
          await expect(page.getByText("Notification template saved.")).toBeVisible();
          await page.reload();
          await expect(subjectField).toHaveValue(changed);
          await button(page, "Use defaults").click();
          await page.getByRole("dialog", { name: /Restore the default template/ }).getByRole("button", { name: "Use defaults" }).click();
          await expect(page.getByText("Reverted to the default template.")).toBeVisible();
          await expect(subjectField).toHaveValue(subject);
        });
      }
    });

    test("42 late and failed preview responses never replace the current draft", async ({ page }) => {
      await page.goto("/settings/notifications/order_confirmation");
      const input = page.getByLabel("Email subject");
      const preview = "**/api/admin/notifications/order_confirmation/preview";
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const held = page.waitForRequest(r => r.url().endsWith("/preview") && r.postDataJSON().subject === "Older preview");
      const response = page.waitForResponse(r => r.url().endsWith("/preview") && r.request().postDataJSON().subject === "Older preview");
      await page.route(preview, async route => {
        if (route.request().postDataJSON().subject === "Older preview") {
          await gate;
        }
        await route.continue();
      });
      await input.fill("Older preview");
      await held;
      try {
        await input.fill("Current preview");
        await expect(page.getByText("Current preview", { exact: true })).toBeVisible();
      } finally {
        release();
      }
      await (await response).finished();
      await expect(page.getByText("Current preview", { exact: true })).toBeVisible();
      await page.route(preview, route => route.fulfill({ status: 503, json: { error: "Preview offline" } }));
      await input.fill("Unavailable draft");
      await expect(page.getByText("Preview unavailable.")).toBeVisible();
      await expect(page.getByText("Older preview", { exact: true })).not.toBeVisible();
      await page.unroute(preview);
      await button(page, "Try again").click();
      await expect(page.getByText("Unavailable draft", { exact: true })).toBeVisible();
      await button(page, "Discard").click();
    });

    test("44 single-value constraints and metaobject display field survive type and key changes", async ({ page }) => {
      await page.goto("/settings/custom-data");
      const products = page.getByRole("list", { name: "Metafield definitions" }).getByRole("link", { name: /^Products/ });
      await products.press("Enter");
      await expect(title(page, "Product fields")).toBeVisible();
      await exactLink(page, "Add definition").click();
      await selectChoice(page.getByRole("combobox", { name: "Values" }), "List of values");
      await selectChoice(page.getByRole("combobox", { name: "Type", exact: true }), "Text · Text, many lines");
      await expect(page.getByRole("combobox", { name: "Values" })).toHaveCount(0);
      await expect(page.getByRole("checkbox", { name: /^No two products can hold the same value/ })).toBeVisible();
      await exactLink(page, "Cancel").click();
      await page.getByRole("dialog", { name: "Leave without saving?" }).getByRole("button", { name: "Leave", exact: true }).click();
      await expect(title(page, "Product fields")).toBeVisible();
      await page.goto("/settings/custom-data");
      const types = page.getByRole("tab", { name: "Content types" });
      await types.click();
      await expect(exactLink(page, "Add definition")).toHaveAttribute("href", "/settings/custom-data/metaobjects/new");
      await exactLink(page, "Add definition").click();
      const name = `Maker ${Date.now()}`;
      await page.getByLabel("Name", { exact: true }).fill(name);
      const field = page.getByLabel("Field name");
      await field.fill("Author");
      const display = page.getByRole("combobox", { name: "Display name", exact: true });
      await selectChoice(display, "Author");
      await field.fill("Writer");
      await expect(display).toHaveText("Writer");
      await button(page, "Add field").click();
      await selectChoice(display, "Handle");
      await page.getByLabel("Field name").last().fill("Artist");
      await expect(display).toHaveText("Handle");
      await selectChoice(display, "Writer");
      await button(page, "Remove field Writer").click();
      await expect(display).toHaveText("Handle");
      await page.getByRole("checkbox", { name: "Show in the store" }).uncheck();
      await button(page, "Save").click();
      await types.click();
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toContainText("Not on storefront");
      await findDefinition(page, name);
      await row.getByRole("link").click();
      const editorTitle = width === 640
        ? page.getByRole("dialog", { name: `Edit ${name}`, exact: true }).getByRole("heading", { level: 2, name: `Edit ${name}`, exact: true })
        : title(page, name);
      await expect(editorTitle).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: /^Artist / }).click();
      await expect(page.getByLabel("Key", { exact: true })).toBeDisabled();
      await expect(display).toHaveText("Handle");
      await expect(field).toHaveValue("Artist");
      await button(page, "Delete definition").click();
      await expect(page.getByRole("alertdialog", { name: `Delete ${name}?`, exact: true })).toBeVisible();
      await expect(page.getByRole("alertdialog").getByRole("button", { name: "Cancel" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("alertdialog").getByRole("button", { name: "Delete definition" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      const remove = page.locator("#definition-form").getByRole("button", { name: "Delete definition", exact: true });
      await expect(remove).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("alertdialog", { name: `Delete ${name}?`, exact: true })).toBeVisible();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete definition" }).click();
      await expect(title(page, "Custom fields")).toBeVisible();
      await types.click();
      await expect(types).toHaveAttribute("aria-selected", "true");
      await expect(row).toHaveCount(0);
    });

    test("44 product definition validation, access, stale edit and product value", async ({ page }) => {
      const name = `Fabric ${Date.now()}`;
      const list = "/settings/custom-data/metafields/products";
      await page.goto(list);
      await exactLink(page, "Add definition").click();
      const add = button(page, "Add definition");
      await page.getByLabel("Name", { exact: true }).fill(name);
      await page.getByLabel("Minimum length").fill("many");
      await add.click();
      await expect(page.getByRole("alert").first()).toBeVisible();
      await page.getByLabel("Minimum length").fill("3");
      await page.getByLabel(/^Add this field to the end/).check();
      await page.getByLabel(/^The online store can read this field/).uncheck();
      await add.click();
      const link = exactLink(page, name);
      await expect(button(page, `Unpin ${name}`)).toBeVisible();
      await findDefinition(page, name);
      await link.press("Enter");
      await openDisclosure(page, "For developers");
      await expect(page.getByLabel("Key", { exact: true })).toBeDisabled();
      await expect(page.getByLabel(/^The online store can read this field/)).not.toBeChecked();
      const second = await page.context().newPage();
      await second.goto(page.url());
      await second.getByLabel("Description").fill("Updated in another tab");
      await button(second, "Save").click();
      await expect(second.getByText("Definition saved.")).toBeVisible();
      await second.close();
      await page.getByLabel("Description").fill("Stale update");
      await button(page, "Save").click();
      await expect(page.getByText(/changed since/)).toBeVisible();
      await button(page, "Reload").click();
      await expect(page.getByLabel("Description")).toHaveValue("Updated in another tab");
      await page.goto(`/products/${loadFixture().productId}`);
      await button(page, "More").click();
      await page.getByRole("menuitem", { name: "Custom fields" }).click();
      const fabric = page.getByLabel(`${name} value`, { exact: true });
      await fabric.fill("Linen");
      await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
      await button(page, "Save").click();
      await expect(page.getByText("Changes saved.", { exact: true })).toBeVisible();
      await page.reload();
      await button(page, "More").click();
      await page.getByRole("menuitem", { name: "Custom fields" }).click();
      await expect(fabric).toHaveValue("Linen");
      await page.goto(list);
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toContainText("1 product");
      await link.click();
      await button(page, "Delete definition").click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete definition" }).click();
      await expect(title(page, "Product fields")).toBeVisible();
      await expect(row).toHaveCount(0);
    });

    test("45 free return shipping ignores unsaved fee changes until fees apply", async ({ page }) => {
      await page.goto("/settings/return-policy");
      const shipping = page.getByLabel("Offer free return shipping");
      const free = await shipping.isChecked();
      const save = button(page, "Save");
      const saved = page.getByText("Return rules saved.");
      if (!free) {
        await shipping.check();
        await save.click();
        await expect(saved).toBeVisible();
      }
      await shipping.uncheck();
      const fee = page.getByLabel(/Flat return shipping fee/);
      const original = await fee.inputValue();
      await fee.fill(original === "2.50" ? "5.50" : "2.50");
      await shipping.check();
      await expect(fee).toHaveCount(0);
      await expect.soft(save).toBeDisabled();
      await page.reload();
      await shipping.uncheck();
      await expect(fee).toHaveValue(original);
      if (!free) {
        await save.click();
        await expect(saved).toBeVisible();
      } else {
        await button(page, "Discard").click();
      }
    });

    test("45 privacy disclosure and return rule validation, discard and reload", async ({ page }) => {
      await page.goto("/settings/customer-privacy");
      const privacy = page.getByRole("list").filter({ has: page.getByRole("link", { name: /^Customer data requests/ }) });
      await expect(privacy.getByRole("link")).toHaveCount(2);
      await expect(privacy.getByText("Not available yet", { exact: true })).toHaveCount(0);
      await privacy.getByRole("link", { name: /^Customer data requests/ }).press("Enter");
      await expect(page).toHaveURL(/\/customers$/);
      await page.locator(`a[href="/customers/${loadFixture().customerId}"]`).first().click();
      await expect(page).toHaveURL(new RegExp(`/customers/${loadFixture().customerId}$`));
      await customerTool(page, "Privacy requests");
      await expect(page.getByRole("heading", { name: "Privacy requests", exact: true })).toBeVisible();
      await expect(button(page, "Record data request")).toBeEnabled();
      await page.goto("/settings/customer-privacy");
      await privacy.getByRole("link", { name: /^Privacy policy/ }).press("Enter");
      await expect(page).toHaveURL(/settings\/policies#policy-privacy_policy$/);
      await page.goto("/settings/return-policy");
      const days = page.getByLabel("Return window, days");
      const original = await days.inputValue();
      const restocking = page.getByLabel("Restocking fee (%)");
      const initialPercent = await restocking.inputValue();
      const shipping = page.getByLabel("Offer free return shipping");
      const free = await shipping.isChecked();
      await days.fill("");
      await expect(page.locator("input:invalid")).toHaveCount(1);
      await button(page, "Save").click();
      await expect(days).toBeFocused();
      await button(page, "Discard").click();
      await expect(days).toHaveValue(original);
      const next = original === "21" ? "30" : "21";
      await days.fill(next);
      await restocking.fill("0.25");
      await shipping.uncheck();
      const fee = page.getByLabel(/Flat return shipping fee/);
      const initialFee = await fee.inputValue();
      await fee.fill("1.25");
      const exchange = page.getByRole("checkbox", { name: /Show exchange options/ });
      const before = await exchange.isChecked();
      await exchange.setChecked(!before);
      await button(page, "Save").click();
      await expect(page.getByText("Return rules saved.")).toBeVisible();
      await page.reload();
      await expect(days).toHaveValue(next);
      await expect(fee).toHaveValue("1.25");
      await expect(page.getByLabel("Restocking fee (%)")).toHaveValue("0.25");
      await expect(exchange).toBeChecked({ checked: !before });
      await expect(page.getByRole("paragraph").filter({ hasText: /Exchange requests cannot be processed yet/ })).toBeVisible();
      await page.goto(`/orders/${loadFixture().plainOrder.number}/return`);
      await page.getByRole("checkbox", { name: /^Return / }).first().click();
      const summary = page.getByRole("region", { name: "Return summary" });
      await expect(summary).toContainText("Restocking fee (0.25%)");
      await expect(summary).toContainText("$1.25");
      await expect(page.getByRole("region", { name: "Exchange items" }).getByTestId("exchange-note")).toContainText("Exchanges are unavailable");
      await page.goto("/settings/return-policy");
      await days.fill(original);
      await restocking.fill(initialPercent);
      await fee.fill(initialFee);
      await exchange.setChecked(before);
      await button(page, "Save").click();
      await expect(page.getByText("Return rules saved.")).toBeVisible();
      if (free) {
        await shipping.check();
        await button(page, "Save").click();
        await expect(page.getByText("Return rules saved.")).toBeVisible();
      }
    });

    test("46 settings search, service disclosure, hosting validation and provider state", async ({ page }) => {
      await page.goto("/settings/archway");
      const search = page.getByRole("searchbox", { name: "Search settings" });
      await openDisclosure(page.getByRole("navigation", { name: "Settings", exact: true }), "More");
      await search.fill("hosting");
      const link = exactLink(page, "Hosting and URLs");
      await expect(link).toBeVisible();
      await search.press("Escape");
      await expect(search).toHaveValue("");
      await link.press("Enter");
      await expect(title(page, "Hosting and URLs")).toBeVisible();
      const checkout = page.getByLabel("Checkout URL", { exact: true });
      const original = await checkout.inputValue();
      await checkout.fill("invalid host name");
      await button(page, "Save").click();
      await expect(page.getByRole("alert").first()).toBeVisible();
      await button(page, "Discard").click();
      await expect(checkout).toHaveValue(original);
      await page.goto("/settings/archway/media");
      const storage = page.getByRole("combobox", { name: "Storage", exact: true });
      await storage.click();
      await page.getByRole("option", { name: /^S3-compatible/ }).click();
      await expect(page.getByLabel("Bucket", { exact: true })).toBeVisible();
      await button(page, "Discard").click();
      await expect(page.getByLabel("Bucket", { exact: true })).toHaveCount(0);
      await button(page, "Test connection").click();
      await expect(page.getByRole("status").filter({ hasText: /Connected/ })).toBeVisible();
      await page.goto("/settings/archway/email");
      const service = page.getByLabel("Service", { exact: true });
      await expect(service).toHaveText("Don't send (write to the log only)");
      await selectChoice(service, /^SMTP/);
      await expect(page.getByLabel("Host", { exact: true })).toBeVisible();
      await button(page, "Discard").press("Enter");
      await page.reload();
      await expect(service).toHaveText("Don't send (write to the log only)");
      await page.goto("/settings/archway/payment-provider");
      await expect(page.getByRole("term").filter({ hasText: "Live payments" }).locator("xpath=following-sibling::dd[1]")).toContainText("Off");
      const paymentPage = page.getByLabel("Payment page", { exact: true });
      const before = await paymentPage.innerText();
      const hosted = "Stripe's own hosted page";
      await selectChoice(paymentPage, before === hosted ? "The store's checkout page with Stripe's payment form" : hosted);
      await expect(paymentPage).not.toHaveText(before);
      await button(page, "Discard").click();
      await expect(paymentPage).toHaveText(before);
      await page.goto("/settings/archway/server-events");
      await expect(page.getByRole("region", { name: "Destinations" }).getByText("Not connected")).toHaveCount(4);
      await page.getByLabel("Measurement ID", { exact: true }).fill("invalid");
      await button(page, "Discard").click();
      await expect(saveBar(page)).toHaveCount(0);
      await page.goto("/settings/archway/agentic");
      await expect(page.getByRole("region", { name: "Discovery" })).toContainText("Business profile");
      const unavailable = page.getByRole("region", { name: "Discovery" }).getByRole("definition").filter({ hasText: "Set the engine public URL in" });
      await expect(unavailable).toHaveCount(3);
      await expect(unavailable.getByRole("link", { name: "Hosting and URLs" })).toHaveCount(3);
    });

    test("46 migration validation, storefront filters and approvals", async ({ page }) => {
      await page.goto("/settings/archway/data");
      await page.getByRole("main").getByRole("link", { name: "Import from Shopify", exact: true }).press("Enter");
      await expect(title(page, "Import from Shopify")).toBeVisible();
      await page.getByRole("combobox", { name: "Source" }).click();
      await page.getByRole("option", { name: "Export files" }).click();
      await expect(page.getByLabel("Preview changes only")).toBeChecked();
      await button(page, "Start preview").click();
      await expect(page.getByText(/Choose at least one Shopify export file/)).toBeVisible();
      await page.goto("/settings?section=filters");
      const defaults = button(page, "Add default filters");
      await expect(page.getByRole("region", { name: "Filters on collection and search pages" })).toBeVisible();
      if (await defaults.isVisible()) await defaults.click();
      const filters = page.getByRole("region", { name: "Filters on collection and search pages" });
      const first = filters.getByRole("switch").first();
      await expect(first).toBeVisible();
      const previous = await first.getAttribute("aria-checked");
      await first.press("Space");
      await button(page, "Discard").click();
      await expect(first).toHaveAttribute("aria-checked", previous!);
      await first.click();
      await button(page, "Save").click();
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await page.reload();
      await expect(first).toHaveAttribute("aria-checked", previous === "true" ? "false" : "true");
      await first.click();
      await button(page, "Save").click();
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      await page.goto("/approvals?status=pending");
      await exactLink(page, "Review").first().click();
      const note = page.getByLabel(/^Note \(optional\)/);
      await note.fill("Review only");
      await expect(button(page, "Decline")).toBeEnabled();
      const footer = page.getByRole("dialog").locator(".aui-side-panel__footer");
      await expect(footer.getByRole("button", { name: "Decline", exact: true })).toBeVisible();
      await expect(footer.getByRole("button", { name: /^Approve/ })).toBeVisible();
      await expect(footer.getByLabel(/^Note \(optional\)/)).toHaveCount(0);
      await page.reload();
      await expect(note).toHaveValue("");
    });

    test("39 46 staff and agent access boundaries", async ({ page }) => {
      await page.goto("/settings/archway/api-access");
      const manage = exactLink(page, "Manage API and agent keys");
      await expect(manage).toHaveAttribute("href", "/keys");
      const fx = loadFixture();
      await signIn(page, fx.keys.staff);
      await page.goto("/settings/archway/api-access");
      await expect(page.getByTestId("owner-only-note")).toBeVisible();
      await expect(manage).toHaveCount(0);
      await page.goto("/settings/apps/develop/new");
      await expect(page.getByRole("alert").filter({ hasText: /Only an owner can create an app/ })).toBeVisible();
      await expect(button(page, "Create app")).toHaveCount(0);
      await signIn(page, fx.keys.agent);
      for (const path of ["archway/hosting", "apps", "customer-events", "notifications", "custom-data", "customer-privacy", "return-policy"]) {
        await page.goto(`/settings/${path}`);
        await expect(page.getByRole("alert").filter({ hasText: /Agent credentials cannot/ })).toBeVisible();
        await expect(button(page, "Save")).toHaveCount(0);
      }
    });
  });
}
