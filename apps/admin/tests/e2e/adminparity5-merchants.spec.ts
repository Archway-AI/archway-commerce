import { inDeliveryPanel, productAction } from "./product-delivery.ts";
import { expect, test, type Page } from "@playwright/test";
import { customerTool, ENGINE, engine, loadFixture, proxy, signIn } from "./helpers.ts";

async function storefront(page: Page, query: string, variables: Record<string, unknown> = {}) {
  const response = await page.request.post(`${ENGINE}/api/2026-10/graphql.json`, {
    headers: { "X-Shopify-Storefront-Access-Token": loadFixture().storefrontToken },
    data: { query, variables },
  });
  expect(response.status()).toBe(200);
  const json = await response.json();
  expect(json.errors).toBeUndefined();
  return json.data;
}

test.use({ trace: "off", actionTimeout: 15000 });

for (const width of [1440, 1280, 640]) {
  test.describe(`Merchant workflows at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test.beforeEach(async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
    });

    test("17 saving product details keeps the separate shipping and metafield draft", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Wool cap ${tag}`, handle: `wool-cap-${tag}`, variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      await page.goto(`/products/${product.json.id}`);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      const bars = page.getByRole("region", { name: "Unsaved changes" });
      const physical = page.getByRole("checkbox", { name: /This is a physical product/ });
      const care = page.getByRole("textbox", { name: "custom.care value", exact: true });
      await title.fill("");
      await bars.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Add a title and a web address.")).toBeVisible();
      await title.fill(`Knit cap ${tag}`);
      await inDeliveryPanel(page, () => physical.click());
      await productAction(page, "Custom fields");
      await page.getByRole("region", { name: "Product metafields" }).getByRole("button", { name: "Add metafield" }).click();
      await page.getByLabel("Metafield key").fill("care");
      await care.fill("Cold wash");
      const done = page.getByRole("dialog").getByRole("button", { name: "Done", exact: true });
      await done.click();
      await expect(bars).toHaveCount(1);
      await page.getByRole("button", { name: "More", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: /^Save .* only$/ })).toHaveCount(2);
      const details = page.getByRole("menuitem", { name: "Save product details only" });
      const refreshed = page.waitForResponse((response) => response.url().includes(product.json.id) && response.request().headers().rsc === "1");
      await details.click();
      await refreshed;
      await expect(page.getByText("Changes saved.")).toBeVisible();
      await expect(details).toHaveCount(0);
      await expect(bars).toHaveCount(1);
      await expect(page.getByTestId("save-bar-note")).toContainText(/shipping.*metafields/i);
      await productAction(page, "Custom fields");
      await expect(care).toHaveValue("Cold wash");
      await done.click();
      await inDeliveryPanel(page, () => expect(physical).toHaveAttribute("aria-checked", "false"));
      await bars.getByRole("button", { name: "Save" }).press("Enter");
      await expect(bars).toHaveCount(0);
      await page.reload();
      await productAction(page, "Custom fields");
      await expect(care).toHaveValue("Cold wash");
      await done.click();
      await inDeliveryPanel(page, () => expect(physical).toHaveAttribute("aria-checked", "false"));
      await expect(title).toHaveValue(`Knit cap ${tag}`);
      await productAction(page, "Custom fields");
      await care.fill("Do not wash");
      await done.click();
      await title.fill("Another cap");
      await productAction(page, "Discard product settings only");
      await productAction(page, "Custom fields");
      await expect(care).toHaveValue("Cold wash");
      await done.click();
      await expect(title).toHaveValue("Another cap");
      await bars.getByRole("button", { name: "Discard" }).click();
      await expect(title).toHaveValue(`Knit cap ${tag}`);
    });

    test("17 both product save actions share successful writes and refuse an unseen edit", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Voucher ${tag}`, handle: `voucher-${tag}`, variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      const path = `/products/${product.json.id}`;
      await page.goto(path);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      const gift = page.getByRole("checkbox", { name: "This product is a gift card" });
      const bars = page.getByRole("region", { name: "Unsaved changes" });
      const details = page.getByRole("menuitem", { name: "Save product details only" });
      const inventory = page.getByTestId("save-bar-note").filter({ hasText: "gift card status" });
      await inDeliveryPanel(page, () => gift.click());
      await title.fill(`Gift ${tag}`);
      await productAction(page, "Save product details only");
      await expect(page.getByText("Changes saved.")).toBeVisible();
      await expect(details).toHaveCount(0);
      await inDeliveryPanel(page, () => expect(gift).toHaveAttribute("aria-checked", "true"));
      await expect(inventory).toBeVisible();
      await bars.getByRole("button", { name: "Save", exact: true }).click();
      await expect(inventory).toHaveCount(0);
      await title.fill(`Credit ${tag}`);
      await bars.getByRole("button", { name: "Save", exact: true }).click();
      await expect(bars).toHaveCount(0);
      await page.reload();
      await inDeliveryPanel(page, () => expect(gift).toHaveAttribute("aria-checked", "true"));
      await expect(title).toHaveValue(`Credit ${tag}`);
      const latest = await proxy(page.request, "get", path);
      const external = await page.request.patch(`/api/admin${path}`, {
        headers: { origin: new URL(page.url()).origin, "idempotency-key": crypto.randomUUID() },
        data: { title: `Revised ${tag}`, expectedVersion: latest.json.version },
      });
      expect(external.status()).toBe(200);
      await inDeliveryPanel(page, () => gift.click());
      const refused = page.waitForResponse((response) => response.url().endsWith(path) && response.request().method() === "PATCH");
      await expect(inventory).toBeVisible();
      await bars.getByRole("button", { name: "Save", exact: true }).click();
      expect((await refused).status()).toBe(409);
      await page.getByRole("alert").getByRole("button", { name: "Reload" }).click();
      await expect(title).toHaveValue(`Revised ${tag}`);
      await inDeliveryPanel(page, () => expect(gift).toHaveAttribute("aria-checked", "true"));
    });

    test("17 a shipping refresh cannot let a stale details draft overwrite another writer's vendor", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Cap ${tag}`, handle: `cap-${tag}`, vendor: "Original", variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      const path = `/products/${product.json.id}`;
      await page.goto(path);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      await title.fill(`Draft ${tag}`);

      const fx = loadFixture();
      const vendor = `New vendor ${tag}`;
      const other = await engine(page.request, fx.keys.owner, fx.orgId, "patch", path, {
        vendor, expectedVersion: product.json.version,
      });
      expect(other.status).toBe(200);
      await inDeliveryPanel(page, () => page.getByRole("checkbox", { name: /This is a physical product/ }).click());
      const bars = page.getByRole("region", { name: "Unsaved changes" });
      const inventory = page.getByTestId("save-bar-note").filter({ hasText: "gift card status" });
      const refreshed = page.waitForResponse((r) => r.url().includes(path) && r.request().headers().rsc === "1");
      await productAction(page, "Save product settings only");
      expect((await refreshed).ok()).toBe(true);
      await expect(inventory).toHaveCount(0);
      await expect(title).toHaveValue(`Draft ${tag}`);

      const saved = page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "PATCH");
      await bars.getByRole("button", { name: "Save", exact: true }).click();
      const response = await saved;
      const latest = await proxy(page.request, "get", path);
      expect({
        expectedVersion: response.request().postDataJSON().expectedVersion, status: response.status(), vendor: latest.json.vendor,
      }).toEqual({ expectedVersion: product.json.version, status: 409, vendor });
      await expect(page.getByText("This product changed", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "This product changed" })).toContainText("Reload the latest values to replace your draft, or keep editing.");
      await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
    });

    test("17 retrying a partial inventory save writes only the refused variant", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Shirt ${tag}`, handle: `shirt-${tag}`,
        variants: ["Small", "Large"].map((size) => ({ priceMinor: 1500, options: [{ name: "Size", value: size }] })),
      });
      expect(product.status).toBe(201);
      const path = `/products/${product.json.id}`;
      const [small, large] = product.json.variants;
      await page.goto(path);
      const inventory = page.getByRole("region", { name: "Inventory settings" });
      const done = page.getByRole("dialog").getByRole("button", { name: "Done", exact: true });
      const largeButton = page.getByRole("button", { name: "Large", exact: true });
      await page.getByRole("button", { name: "Small", exact: true }).click();
      await inventory.getByLabel(/Barcode.*Small/).fill("111");
      await done.click();
      await largeButton.click();
      const second = inventory.getByLabel(/Barcode.*Large/);
      await second.fill("222");
      await done.click();
      const writes: string[] = [];
      await page.route("**/api/inv/variants/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").pop()!;
        writes.push(id);
        if (id === large && route.request().postDataJSON().barcode === "222") {
          await route.fulfill({ status: 422, json: { error: "Check the large barcode." } });
        } else await route.continue();
      });
      const bar = page.getByRole("region", { name: "Unsaved changes" });
      const save = bar.getByRole("button", { name: "Save", exact: true });
      const refreshed = page.waitForResponse((r) => r.url().includes(path) && r.request().headers().rsc === "1");
      await save.click();
      await expect(page.getByText("Check the large barcode.")).toBeVisible();
      await refreshed;
      expect(writes).toEqual([small, large]);
      await largeButton.click();
      await expect(second).toHaveValue("222");
      await second.fill("333");
      await done.click();
      const retry = page.waitForResponse((r) => r.url().includes("/api/inv/variants/") && r.request().method() === "PATCH");
      await save.click();
      expect({ status: (await retry).status(), writes }).toEqual({ status: 200, writes: [small, large, large] });
      await expect(bar).toHaveCount(0);
      const saved = await proxy(page.request, "get", path);
      expect(saved.json.variants).toMatchObject([{ id: small, barcode: "111" }, { id: large, barcode: "333" }]);
    });

    test("17 product organization distinguishes smart membership from editable collections", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const smart = await proxy(page.request, "post", "/collections", { title: `Rule ${tag}`, handle: `rule-${tag}` });
      expect(smart.status).toBe(201);
      const rule = await page.request.put(`/api/admin/collections/${smart.json.id}/rules`, {
        headers: { origin: new URL(page.url()).origin, "idempotency-key": crypto.randomUUID() },
        data: { expectedVersion: smart.json.version, ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: tag }] } },
      });
      expect(rule.ok()).toBe(true);
      const product = await proxy(page.request, "post", "/products", {
        title: `Sleeves ${tag}`, handle: `sleeves-${tag}`, tags: [tag], variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      await page.goto(`/products/${product.json.id}`);
      const box = (name: string) => page.getByRole("combobox", { name, exact: true });
      await box("Collections").click();
      await expect(page.getByRole("option", { name: `Rule ${tag}` })).toHaveCount(0);
      await page.getByRole("option", { name: "Sale items" }).click();
      await page.keyboard.press("Escape");
      for (const field of ["Vendor", "Product type"]) {
        await box(field).click();
        await page.getByRole("searchbox", { name: "Search or type..." }).fill(`${field} ${tag}`);
        await page.keyboard.press("Enter");
      }
      await productAction(page, "Category and tags");
      const tags = page.getByLabel("Tags", { exact: true });
      await tags.click();
      await tags.fill("Holiday");
      await tags.press("Enter");
      const description = page.getByLabel("Description", { exact: true });
      await description.click();
      await page.keyboard.type("Soft wool");
      await description.press("ControlOrMeta+a");
      await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("Soft wool");
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await expect(description.locator("strong")).toHaveText("Soft wool");
      await box("Status").click();
      await page.getByRole("option", { name: "Draft", exact: true }).click();
      const price = page.getByRole("textbox", { name: "Price for Default Title", exact: true });
      await price.fill("18.50");
      await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Changes saved.")).toBeVisible();
      await page.reload();
      await expect(box("Vendor")).toHaveText(`Vendor ${tag}`);
      await expect(box("Product type")).toHaveText(`Product type ${tag}`);
      await expect(box("Status")).toHaveText("Draft");
      await productAction(page, "Category and tags");
      await expect(page.getByRole("button", { name: "Remove tag Holiday" })).toBeVisible();
      await expect(description.locator("strong")).toHaveText("Soft wool");
      await expect(price).toHaveValue("18.50");
      await expect(page.getByRole("button", { name: "Remove Sale items" })).toBeVisible();
      await expect(page.getByText(`Rule ${tag}`, { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("button", { name: `Remove Rule ${tag}` })).toHaveCount(0);
      await expect(box("Collections")).toHaveText("1 selected");
    });

    test("26 contact edits, address validation, defaults, notes and tags survive reload", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      await page.goto("/customers/new");
      await page.getByLabel("First name").first().fill("Avery");
      await page.getByLabel("Last name").first().fill(tag);
      await page.getByLabel("Email", { exact: true }).fill(`avery.${tag}@example.com`);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("heading", { name: `Avery ${tag}` })).toBeVisible();
      await page.getByRole("link", { name: "Edit", exact: true }).click();
      const email = `changed.${tag}@example.com`;
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("link", { name: email })).toBeVisible();
      const dialog = page.getByRole("dialog");
      const saveAddress = dialog.getByRole("button", { name: "Add address" });
      const address = (street: string) => page.locator("address").filter({ hasText: street, visible: true });
      for (const street of ["1 First Street", "2 Second Street"]) {
        const actionsMenu = page.getByRole("button", { name: "Address actions" });
        if (await actionsMenu.isVisible()) {
          await actionsMenu.click();
          await page.getByRole("menuitem", { name: "Add address" }).click();
        } else {
          await page.getByRole("button", { name: "Add address" }).click();
        }
        await saveAddress.click();
        await expect(dialog.getByText("Enter an address.")).toBeVisible();
        await dialog.getByLabel("Country").selectOption("CA");
        await dialog.getByLabel("Address", { exact: true }).fill(street);
        await dialog.getByLabel("City").fill("Ottawa");
        await dialog.getByLabel("Province or state").selectOption("ON");
        await dialog.getByLabel("Postal code").fill("K1P 5A6");
        await saveAddress.click();
        await expect(address(street)).toBeVisible();
      }
      const actions = page.getByRole("button", { name: "Actions for 2 Second Street" });
      await actions.press("Enter");
      await page.getByRole("menuitem", { name: "Set as default address" }).click();
      await expect(address("2 Second Street")).toContainText("Default");
      await actions.click();
      await page.getByRole("menuitem", { name: "Edit" }).click();
      await dialog.getByLabel("Address", { exact: true }).fill("3 Third Street");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(address("3 Third Street")).toContainText("Default");
      await page.getByRole("button", { name: "Actions for 3 Third Street" }).click();
      await expect(page.getByRole("menuitem", { name: "Delete" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await customerTool(page, "Notes and history");
      await page.getByRole("button", { name: "Edit customer notes" }).click();
      await page.getByLabel("Customer note", { exact: true }).fill("Deliver on Friday");
      await page.getByTestId("customer-notes-card").getByRole("button", { name: "Save note", exact: true }).click();
      await expect(page.getByText("Customer note saved.")).toBeVisible();
      await page.getByLabel("Add customer tag").fill("local, Local");
      await page.getByLabel("Add customer tag").press("Enter");
      await expect(page.getByText("Customer tags updated.")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("link", { name: email })).toBeVisible();
      await expect(address("3 Third Street")).toContainText("Default");
      await expect(address("1 First Street")).not.toContainText("Default");
      await customerTool(page, "Notes and history");
      await expect(page.getByTestId("customer-notes-card").filter({ visible: true })).toContainText("Deliver on Friday");
      await expect(page.getByRole("button", { name: /Remove customer tag local/i })).toHaveCount(1);
    });

    test("26 the merge preview identifies both customers and confirmation keeps the selected customer", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const first = await proxy(page.request, "post", "/customers", { email: `first.${tag}@example.com` });
      const second = await proxy(page.request, "post", "/customers", { email: `second.${tag}@example.com` });
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      await page.goto(`/customers/${first.json.id}`);
      await page.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Merge", exact: true }).click();
      await page.getByRole("combobox", { name: "Second customer" }).click();
      await page.getByRole("option", { name: `second.${tag}@example.com` }).click();
      await expect(page.getByText("What will happen")).toBeVisible();
      await page.getByRole("radio", { name: new RegExp(`first.${tag}@example.com`) }).check();
      await expect(page.getByText(`first.${tag}@example.com will be kept.`)).toBeVisible();
      const merge = page.getByRole("button", { name: "Merge customers", exact: true });
      await merge.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(`first.${tag}@example.com`);
      await expect(dialog).toContainText(`second.${tag}@example.com`);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await merge.press("Enter");
      await expect(dialog.locator("dd").first()).toContainText(`first.${tag}@example.com`);
      await expect(dialog).toContainText("You cannot undo this");
      await dialog.getByRole("button", { name: "Merge customers" }).click();
      await expect(page.getByText("Customers merged")).toBeVisible();
      await page.getByRole("button", { name: "Open customer" }).click();
      await expect(page).toHaveURL(new RegExp(`/customers/${first.json.id}$`));
      await page.reload();
      await expect(page.getByRole("link", { name: `first.${tag}@example.com` })).toBeVisible();
    });

    test("26 an erased customer never shows contact data from the original list link", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const email = `erase.${tag}@example.com`;
      const customer = await proxy(page.request, "post", "/customers", { email });
      expect(customer.status).toBe(201);
      await page.goto(`/customers?q=${tag}`);
      await page.getByRole("link", { name: email, exact: true }).click();
      const details = page.getByRole("complementary", { name: "Details" });

      await customerTool(page, "Privacy requests");
      const reason = details.getByLabel("Audit reason");
      await reason.fill(`Export ${tag}`);
      await page.getByRole("button", { name: "Record data request" }).click();
      const exportReason = details.getByText(`Export ${tag}`, { exact: true });
      await expect(exportReason).toBeVisible();
      await page.reload();
      await expect(exportReason).toBeVisible();
      await reason.fill(`Erasure ${tag}`);
      const redact = page.getByRole("button", { name: "Erase personal details", exact: true });
      await redact.click();
      await expect(page.getByRole("dialog")).toContainText("cannot undo this");
      await page.keyboard.press("Escape");
      await expect(redact).toBeFocused();
      await redact.press("Enter");
      await page.getByRole("dialog").getByRole("button", { name: "Erase personal details" }).click();
      const unavailable = page.getByText("Personal details erased", { exact: true });
      await expect(unavailable).toBeVisible();
      await page.reload();
      await expect(unavailable).toBeVisible();
      await page.goto(`/customers/${customer.json.id}?email=${encodeURIComponent(email)}&name=Previous`);
      await expect(page.getByText(email, { exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Previous" })).toHaveCount(0);
      await expect(page.getByRole("link", { name: /^(Merge|Edit)$/ })).toHaveCount(0);
      await expect(redact).toHaveCount(0);
    });

    test("26 the customer list remains usable after erasure", async ({ page }) => {
      const email = `list.${crypto.randomUUID().slice(0, 8)}@example.com`;
      const customer = await proxy(page.request, "post", "/customers", { email });
      expect(customer.status).toBe(201);
      const result = await proxy(page.request, "post", `/customers/${customer.json.id}/privacy/redact`, { by: "Test owner", reason: "List readback" });
      expect(result.status).toBeLessThan(300);
      await page.goto("/customers");
      await expect(page.getByRole("link", { name: "Add customer" })).toBeVisible();
      await expect(page.getByText(email)).toHaveCount(0);
    });

    test("17 a seeded category label matches the stored category after reload", async ({ page }) => {
      const categories = await proxy(page.request, "get", "/taxonomy/categories");
      expect(categories.status).toBe(200);
      test.skip(!categories.json.categories.some((c: { id: string }) => c.id === "aa-2-1"), "Needs the offline taxonomy sample");
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Beanie ${tag}`, handle: `beanie-${tag}`, variants: [{ priceMinor: 2000 }],
      });
      expect(product.status).toBe(201);
      await page.goto(`/products/${product.json.id}`);
      const category = page.getByRole("combobox", { name: "Category" });
      await productAction(page, "Category and tags");
      await category.click();
      await page.getByRole("searchbox", { name: "Search categories..." }).fill("Arm");
      await page.getByRole("option", { name: "Arm Warmers & Sleeves" }).press("Enter");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("status").getByText("Changes saved.", { exact: true })).toBeVisible();
      await page.reload();
      await productAction(page, "Category and tags");
      await expect(category).toHaveText("Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves");
      const saved = await page.request.get(`/api/admin/products/${product.json.id}`, { maxRetries: 1 });
      expect(saved.ok()).toBe(true);
      expect((await saved.json()).categoryId).toBe("aa-2-1");
    });

    test("27 all discount types save and activation controls a real cart", async ({ page }) => {
      test.setTimeout(120_000);
      const create = page.getByRole("button", { name: "New discount", exact: true });
      const open = async (type: string) => {
        await page.goto("/discounts");
        await create.click();
        await expect(page.getByRole("menuitem")).toHaveCount(4);
        await page.keyboard.press("Escape");
        await expect(create).toBeFocused();
        await create.press("Enter");
        await page.getByRole("menuitem", { name: new RegExp(type) }).click();
        await page.getByRole("button", { name: "Make a code" }).click();
        expect((await page.locator("#disc-code").inputValue()).length).toBe(10);
      };
      const save = page.getByRole("button", { name: "Save", exact: true });
      const saveNew = async () => {
        await save.click();
        await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
        await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
        await page.reload();
        await expect(page.locator("#disc-code:visible")).toBeDisabled();
      };
      const pickProduct = async (label: string) => {
        await page.getByLabel(label, { exact: true }).fill("Heavyweight");
        await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
      };
      await open("Amount off products");
      await page.getByLabel("Discount value").fill("15");
      await save.click();
      await expect(page.getByText("Choose the products this discount applies to.")).toBeVisible();
      await pickProduct("Search products");
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Additional limits", exact: true }).click();
      await page.getByText("Minimum quantity of items").click();
      await page.getByRole("spinbutton", { name: "Minimum quantity", exact: true }).fill("2");
      await page.getByText("Limit how often it can be used").click();
      await page.getByRole("spinbutton", { name: /Total uses/ }).fill("5");
      await page.getByText("Once per customer").click();
      await page.getByText(/Works with other discounts/).click();
      await page.getByRole("checkbox", { name: /Order discounts/ }).check();
      const end = page.getByLabel("End date and time").filter({ visible: true });
      await end.fill("2036-01-31T12:00");
      await saveNew();
      await expect(page.getByRole("spinbutton", { name: "Minimum quantity", exact: true })).toHaveValue("2");
      await expect(page.getByRole("spinbutton", { name: /Total uses/ })).toHaveValue("5");
      await expect(end).toHaveValue("2036-01-31T12:00");
      const summary = page.getByTestId("discount-summary").filter({ visible: true });
      await expect(summary).toContainText("Combines with order discounts");
      await expect(summary).toContainText("One use per customer");

      await open("Buy one and get one");
      await page.getByRole("spinbutton", { name: "Buy quantity", exact: true }).fill("2");
      await pickProduct("Search products to buy");
      await pickProduct("Search products to get");
      await saveNew();
      await page.getByRole("button", { name: "Edit Customer buys" }).click();
      await expect(page.getByRole("spinbutton", { name: "Buy quantity", exact: true })).toHaveValue("2");

      await open("Free shipping");
      await page.getByLabel("Countries", { exact: true }).click();
      await page.getByRole("option", { name: "Selected countries" }).click();
      await page.getByRole("textbox", { name: "Country codes", exact: true }).fill("ca, us");
      await saveNew();
      await expect(page.getByRole("textbox", { name: "Country codes", exact: true })).toHaveValue("CA, US");

      await open("Amount off the order");
      const code = await page.locator("#disc-code").inputValue();
      await page.getByLabel("Discount value").fill("10");
      await page.getByText(/Order is at least/).click();
      await page.getByLabel("Minimum amount").fill("30");
      await saveNew();
      const cart = async (quantity: number) => {
        const data = await storefront(page, `mutation ($input: CartInput!) {
          cartCreate(input: $input) { cart { discountCodes { applicable } cost { totalAmount { amount } } } userErrors { message } }
        }`, { input: { lines: [{ merchandiseId: "gid://shopify/ProductVariant/11", quantity }], discountCodes: [code] } });
        expect(data.cartCreate.userErrors).toHaveLength(0);
        return data.cartCreate.cart;
      };
      expect((await cart(1)).discountCodes[0].applicable).toBe(false);
      const discounted = await cart(2);
      expect(discounted.discountCodes[0].applicable).toBe(true);
      const active = page.getByRole("checkbox", { name: "Active", exact: true });
      for (const enabled of [false, true]) {
        await active.setChecked(enabled);
        await page.getByRole("button", { name: enabled ? "Save and enable discount" : "Save and disable discount", exact: true }).click();
        await expect(page.getByText("Discount saved.")).toBeVisible();
        await page.reload();
        await expect(active).toBeChecked({ checked: enabled });
        const result = await cart(2);
        expect(result.discountCodes[0].applicable).toBe(enabled);
        expect(Number(result.cost.totalAmount.amount) - Number(discounted.cost.totalAmount.amount)).toBe(enabled ? 0 : 4);
      }
      await expect(page.getByRole("radio", { name: "It applies by itself" })).toBeDisabled();
    });

    test("28 expiry and deactivation retain the gift card balance on list and detail", async ({ page }) => {
      const issued = await proxy(page.request, "post", "/gift-cards", { initialValue: "37.00", note: "Parity balance" });
      expect(issued.status).toBe(201);
      const id = issued.json.giftCard.id;
      const link = page.locator(`a[href="/gift-cards/${id}"]`);
      const row = page.getByRole("row").filter({ has: link });
      await page.goto("/gift-cards?enabled=true");
      await expect(row).toContainText("Enabled");
      const control = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;
      const expired = await page.request.post(`${control}/expire-gift-card?id=${encodeURIComponent(id)}`);
      expect(expired.status()).toBe(200);
      await page.reload();
      await expect(link).toHaveCount(0);
      await page.goto("/gift-cards?enabled=expired");
      await expect(row).toContainText("Expired");
      await expect(row).toContainText("$37.00");
      await row.getByRole("link").press("Enter");
      await expect(page).toHaveURL(new RegExp(`/gift-cards/${id}$`));
      await expect(page.getByText("Expired", { exact: true })).toBeVisible();
      const balance = page.getByText("Balance", { exact: true }).locator("+ p").filter({ hasText: /^\$37\.00$/ });
      await expect(balance).toBeVisible();
      const details = await proxy(page.request, "get", `/gift-cards/${id}`);
      expect(details.json.giftCard.enabled).toBe(true);
      const disabled = await proxy(page.request, "post", `/gift-cards/${id}/disable`, { expectedVersion: details.json.giftCard.version });
      expect(disabled.status).toBe(200);
      await page.goto("/gift-cards?enabled=false");
      await expect(row).toContainText("Disabled");
      await row.getByRole("link").click();
      await expect(page).toHaveURL(new RegExp(`/gift-cards/${id}$`));
      const disabledBadge = page.getByText("Disabled", { exact: true }).filter({ visible: true });
      await expect(disabledBadge).toBeVisible();
      await page.reload();
      await expect(balance).toBeVisible();
      await expect(disabledBadge).toBeVisible();
    });

    test("28 the seeded contract pauses and resumes, and a validated plan persists", async ({ page }) => {
      await page.goto("/subscriptions");
      await page.getByRole("tab", { name: /Selling plans/ }).press("Enter");
      await page.getByRole("button", { name: "New selling plan group" }).click();
      const create = page.getByRole("button", { name: "Save plan" });
      await create.click();
      const group = page.getByLabel("Group name");
      await expect(group).toBeFocused();
      const name = `Monthly ${crypto.randomUUID().slice(0, 8)}`;
      await group.fill(name);
      await create.click();
      await expect(page.getByText("Selling plan group created.")).toBeVisible();
      await page.reload();
      await expect(page.getByText(name, { exact: true }).filter({ visible: true })).toBeVisible();
      await page.getByRole("tab", { name: /Subscriptions/ }).click();
      await page.getByRole("row").filter({ hasText: "Heavyweight Cotton Tee" }).getByRole("link").first().click();
      await page.getByText("For developers", { exact: true }).click();
      await expect(page.getByText("succeeded", { exact: true })).toBeVisible();
      const more = page.getByRole("button", { name: "More", exact: true });
      const pause = page.getByRole("menuitem", { name: "Pause", exact: true });
      const resume = page.getByRole("button", { name: "Resume", exact: true });
      const initiallyPaused = await resume.isVisible();
      const first = initiallyPaused ? resume : pause;
      const second = initiallyPaused ? pause : resume;
      if (first === pause) await more.click();
      await first.click();
      if (second === pause) await more.click();
      await expect(second).toBeVisible();
      await page.reload();
      if (second === pause) await more.click();
      await second.press("Enter");
      if (first === pause) await more.click();
      await expect(first).toBeVisible();
      await page.reload();
      if (first === pause) await more.click();
      await expect(first).toBeVisible();
    });

    test("29 drafts, preview, scheduling and publication reach the storefront", async ({ page }) => {
      test.setTimeout(120_000);
      await page.goto("/content");
      await expect(page).toHaveURL(/\/content\/pages$/);
      const tag = crypto.randomUUID().slice(0, 8);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      const save = page.getByRole("button", { name: /^(Save|Save draft|Publish)$/ });
      const preview = page.getByRole("button", { name: "Preview", exact: true });
      const visibility = (name: string) => page.getByRole("radio", { name, exact: true });
      for (const kind of ["page", "blog post"]) {
        const post = kind === "blog post";
        const handle = `${post ? "story" : "guide"}-${tag}`;
        if (post) await page.goto("/content/blog-posts");
        await page.getByRole("link", { name: post ? "New post" : "New page", exact: true }).first().click();
        await expect(save).toBeDisabled();
        await title.fill(handle);
        await page.getByRole("button", { name: "Show HTML" }).click();
        await page.getByLabel("Content HTML", { exact: true }).fill("<p>Summer sale</p>");
        if (post) {
          await page.getByRole("combobox", { name: "Blog" }).click();
          await page.getByRole("option", { name: "News", exact: true }).click();
          await page.getByLabel("Tags", { exact: true }).fill("summer, sale");
          await page.getByRole("button", { name: "Change visibility" }).click();
          await expect(page.getByText("Time is in UTC.", { exact: false })).toBeVisible();
          await page.getByLabel("Publish at").fill("2036-05-02T13:15");
        }
        await save.click();
        await expect(page.getByRole("heading", { name: handle })).toBeVisible();
        const read = async () => {
          const data = await storefront(page, `query ($handle: String!) {
            page(handle: $handle) { title } blog(handle: "news") { articleByHandle(handle: $handle) { title } }
          }`, { handle });
          return post ? data.blog.articleByHandle : data.page;
        };
        expect(await read()).toBeNull();
        await page.reload();
        if (post) await expect(page.getByText("Hidden until the publication time above.")).toBeVisible();
        else await expect(visibility("Draft")).toBeChecked();
        if (post) await expect(page.getByLabel("Publish at").filter({ visible: true })).toHaveValue("2036-05-02T13:15");
        await title.fill("Unsaved title");
        await expect(preview).toBeDisabled();
        await page.getByRole("button", { name: "Discard" }).press("Enter");
        await expect(title).toHaveValue(handle);
        await preview.click();
        await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("Summer sale");
        await visibility("Published").check();
        await save.click();
        await expect(page.getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);
        await page.reload();
        await expect(page.getByRole("radio", { name: post ? /^Published Since / : /^Published$/ })).toBeChecked();
        expect((await read()).title).toBe(handle);
        await page.goto(post ? "/content/blog-posts" : "/content/pages");
        await page.getByText("Published", { exact: true }).first().click();
        await page.getByRole("searchbox", { name: post ? "Search blog posts" : "Search pages" }).fill(tag);
        await expect(page.getByRole("link", { name: handle })).toBeVisible();
      }
    });

    test("29 nested menu links reorder and resolve against saved destinations", async ({ page }) => {
      const handle = `spring-${crypto.randomUUID().slice(0, 8)}`;
      await page.goto("/content/menus");
  await page.getByRole("button", { name: "Create menu" }).click();
      await page.getByRole("textbox", { name: "Title" }).fill(handle);
      await page.getByRole("textbox", { name: "Web address", exact: true }).fill(handle);
      await page.getByRole("dialog").getByRole("button", { name: "Create menu" }).click();
      await expect(page.getByText("Menu created.")).toBeVisible();
      await page.goto(`/content/menus?q=${handle}`);
      await page.getByRole("link", { name: handle }).click();
      for (const [kind, destination] of [["page", "About Archway"], ["collection", "Sale items"]] as const) {
        await page.getByRole("button", { name: "Add menu item" }).click();
        const dialog = page.getByRole("form", { name: "Add menu item" });
        await dialog.getByLabel("Label", { exact: true }).fill(destination);
        await dialog.getByRole("combobox", { name: "Link type" }).click();
        await page.getByRole("option", { name: kind === "page" ? "Page" : "Collection", exact: true }).click();
        await dialog.getByRole("button", { name: `Choose ${kind}` }).click();
        await dialog.getByRole("searchbox").fill(destination);
        await dialog.getByRole("button", { name: destination, exact: true }).click();
        await dialog.getByRole("button", { name: "Add item" }).click();
      }
      await page.getByRole("button", { name: "Drag Sale items" }).press("Enter");
      await page.getByRole("button", { name: "Move Sale items up" }).press("Enter");
      await page.getByRole("button", { name: "Drag About Archway" }).press("Enter");
      await page.getByRole("button", { name: "Indent About Archway" }).press("Enter");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Changes saved.", { exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("list", { name: "Items under Sale items" })).toContainText("About Archway");
      const data = await storefront(page, "query ($handle: String!) { menu(handle: $handle) { items { title items { title url } } } }", { handle });
      expect(data.menu.items[1].items[0].title).toBe("About Archway");
      expect(data.menu.items[1].items[0].url).toMatch(/\/pages\/about-archway$/);
    });

    test("29 file search, alt text, redirect creation and storefront lookup", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const alt = `Archive logo ${tag}`;
      const url = `${new URL(page.url()).origin}/archive-${tag}.svg`;
      await page.route(url, route => route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" /></svg>',
      }));
      const file = await proxy(page.request, "post", "/files", { url, alt, mimeType: "image/svg+xml" });
      expect(file.status).toBe(201);
      await page.goto("/content/files");
      const search = page.getByRole("searchbox", { name: "Search files", exact: true });
      await expect(search).toHaveAttribute("placeholder", /alt text/i);
      await search.fill(alt);
      await search.press("Enter");
      await expect(page).toHaveURL(/files\?q=/);
      const image = page.getByRole("img", { name: alt, exact: true });
      await expect(image).toBeVisible();
      await expect(image).toHaveJSProperty("naturalWidth", 32);
      await expect(page.getByText(alt, { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await page.reload();
      await expect(search).toHaveValue(alt);
      await expect(page.getByRole("img", { name: alt, exact: true })).toBeVisible();
      await page.goto("/content/menus");
      await page.getByRole("link", { name: "Manage redirects" }).click();
      await page.getByRole("button", { name: "New redirect" }).click();
      const path = `/spring-${tag}`;
      await page.getByLabel("From path").fill(path);
      await page.getByLabel("Target path or URL").fill("/pages/about-archway");
      await page.getByRole("button", { name: "Create redirect" }).press("Enter");
      await expect(page.getByText("Redirect created.")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("row").filter({ hasText: path })).toContainText("/pages/about-archway");
      const data = await storefront(page, "query { urlRedirects(first: 250) { nodes { path target } } }");
      expect(data.urlRedirects.nodes).toContainEqual({ path, target: "/pages/about-archway" });
    });

    test("29 a landing page keeps its edited section metaobject and previews the new heading", async ({ page }) => {
      const title = `Summer news ${crypto.randomUUID().slice(0, 8)}`;
      await page.goto("/content/landing-pages/new");
      await page.getByRole("textbox", { name: "Title", exact: true }).fill(title);
      const save = page.getByRole("button", { name: "Save draft", exact: true });
      await save.click();
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Create section" }).click();
      await page.getByLabel("Section type").click();
      await page.getByRole("option", { name: "Newsletter signup", exact: true }).click();
      await page.getByLabel("Heading", { exact: true }).fill(`Subscribe to ${title}`);
      await page.getByRole("button", { name: "Save section" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await save.click();
      await expect(page.getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).press("Enter");
      await page.getByLabel("Heading", { exact: true }).fill("Updates by email");
      await page.getByRole("button", { name: "Save section" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.reload();
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("Updates by email");
    });

    test("28 cancelling a contract requires confirmation and Escape retains its status", async ({ page }) => {
      await page.goto("/subscriptions");
      await page.getByRole("row").filter({ hasText: "Heavyweight Cotton Tee" }).getByRole("link").first().click();
      const cancel = page.getByRole("button", { name: "Cancel subscription", exact: true });
      const more = page.getByRole("button", { name: "More", exact: true });
      const status = page.getByRole("button", { name: "Resume", exact: true }).or(page.getByRole("menuitem", { name: "Pause", exact: true }));
      await expect(more.or(status)).toBeVisible();
      if (await more.isVisible()) await more.click();
      await expect(status).toBeVisible();
      const initial = await status.innerText();
      if (initial === "Pause") await page.keyboard.press("Escape");
      let requests = 0;
      await page.route("**/api/admin/subscription-contracts/*/cancel", route => {
        requests++;
        return route.fulfill({ status: 409, json: { error: "Subscription status changed." } });
      });
      const dialog = page.getByRole("dialog", { name: "Cancel subscription?" });
      await cancel.click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("This stops future renewals. You cannot resume a cancelled subscription.");
      await expect(dialog.getByRole("button", { name: "Keep subscription" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(cancel).toBeFocused();
      await cancel.press("Enter");
      await dialog.getByRole("button", { name: "Keep subscription" }).click();
      await expect(dialog).toHaveCount(0);
      expect(requests).toBe(0);
      await cancel.click();
      await dialog.getByRole("button", { name: "Cancel subscription" }).click();
      await expect(page.getByText("Subscription status changed.")).toBeVisible();
      expect(requests).toBe(1);
      await page.reload();
      if (initial === "Pause") await more.click();
      await expect(status).toHaveText(initial);
    });

    test("17 header actions keep the product on cancel and hide it after archive", async ({ page }) => {
      const handle = `boots-${crypto.randomUUID().slice(0, 8)}`;
      const product = await proxy(page.request, "post", "/products", {
        title: handle, handle, status: "active", variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      const read = async () => (await storefront(page, "query ($handle: String!) { product(handle: $handle) { title } }", { handle })).product;
      await page.goto(`/products/${product.json.id}`);
      const more = page.getByRole("button", { name: "More", exact: true });
      await more.click();
      await page.getByRole("menuitem", { name: "Delete product" }).click();
      await expect(page.getByRole("dialog", { name: "Delete product?" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect((await read()).title).toBe(handle);
      await more.press("Enter");
      await page.getByRole("menuitem", { name: "Archive product" }).click();
      await page.getByRole("dialog", { name: "Archive product?" }).getByRole("button", { name: "Archive" }).click();
      await expect(page.getByText("Product archived.")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("combobox", { name: "Status" })).toHaveText("Archived");
      expect(await read()).toBeNull();
      await more.click();
      await expect(page.getByRole("menuitem", { name: "Archive product" })).toHaveCount(0);
    });

    test("27 an automatic discount keeps the chosen customer and start time", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const email = `eligible.${tag}@example.com`;
      const customer = await proxy(page.request, "post", "/customers", { email });
      expect(customer.status).toBe(201);
      await page.goto("/discounts");
      const create = page.getByRole("button", { name: "New discount", exact: true });
      await create.click();
      await expect(page.getByRole("menuitem")).toHaveCount(4);
      await expect(page.getByRole("menu")).toBeVisible();
      await page.getByRole("menuitem", { name: /Buy one and get one/ }).hover();
      await page.mouse.click(8, 8);
      await expect(page.getByRole("menuitem")).toHaveCount(0);
      await create.press("Enter");
      await expect(page.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: /Buy one and get one/ })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: /Amount off the order/ })).toBeFocused();
      await page.keyboard.press("Enter");
      await page.getByRole("radio", { name: "It applies by itself" }).check();
      await page.getByLabel("Title", { exact: true }).fill(`Autumn ${tag}`);
      await page.getByLabel("Discount value").fill("8");
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Additional limits", exact: true }).click();
      await page.getByRole("combobox", { name: "Eligibility" }).click();
      await page.getByRole("option", { name: "Specific customers" }).click();
      const save = page.getByRole("button", { name: "Save", exact: true });
      await save.click();
      await expect(page.getByText("Choose the customers who can use this discount.")).toBeVisible();
      await page.getByLabel("Search customers", { exact: true }).fill(email);
      await page.getByRole("option", { name: email }).click();
      const start = page.getByLabel("Start date and time").filter({ visible: true });
      await start.fill("2035-09-01T10:00");
      await save.click();
      await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
      await page.reload();
      await expect(page.getByRole("radio", { name: "It applies by itself" })).toBeChecked();
      await expect(start).toHaveValue("2035-09-01T10:00");
      await expect(page.getByTestId("discount-summary").filter({ visible: true })).toContainText("1 customer");
      await expect(page.getByTestId("picker-customers").filter({ visible: true })).toContainText(email);
    });

    test("29 a section resolves a saved file reference by its alt text", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const alt = `Farm at sunset ${tag}`;
      const url = `${new URL(page.url()).origin}/farm-${tag}.png`;
      const file = await proxy(page.request, "post", "/files", { url, alt, mimeType: "image/png" });
      expect(file.status).toBe(201);
      const landing = await proxy(page.request, "post", "/pages", {
        title: `Countryside ${tag}`, templateSuffix: "landing", isPublished: false,
      });
      expect(landing.status).toBe(201);
      await page.goto(`/content/landing-pages/${landing.json.id}`);
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Create section" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Section type").click();
      await page.getByRole("option", { name: "Image with text", exact: true }).click();
      await dialog.getByLabel("Heading", { exact: true }).fill(`Location ${tag}`);
      await dialog.getByRole("button", { name: "Choose image" }).click();
      await dialog.getByRole("searchbox").fill(tag);
      await dialog.getByRole("button", { name: alt }).click();
      await dialog.getByRole("button", { name: "Save section" }).click();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(page.getByRole("button", { name: "Preview" })).toBeEnabled();
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).press("Enter");
      await expect(dialog.getByRole("button", { name: `Remove ${alt}` })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    });
  });
}
