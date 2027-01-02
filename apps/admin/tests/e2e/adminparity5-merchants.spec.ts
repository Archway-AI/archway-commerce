import { expect, test, type Page } from "@playwright/test";
import { ENGINE, engine, loadFixture, proxy, signIn } from "./helpers.ts";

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
      const physical = page.getByRole("switch", { name: /This is a physical product/ });
      const care = page.getByRole("textbox", { name: "custom.care value", exact: true });
      await title.fill("");
      await bars.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Add a title and a URL handle.")).toBeVisible();
      await title.fill(`Knit cap ${tag}`);
      await physical.click();
      await page.getByRole("region", { name: "Product metafields" }).getByRole("button", { name: "Add metafield" }).click();
      await page.getByLabel("Metafield key").fill("care");
      await care.fill("Cold wash");
      await expect(bars).toHaveCount(2);
      const details = bars.filter({ hasText: "product details" });
      const refreshed = page.waitForResponse((response) => response.url().includes(product.json.id) && response.request().headers().rsc === "1");
      await details.getByRole("button", { name: "Save" }).click();
      await refreshed;
      await expect(page.getByText("Saved product changes.")).toBeVisible();
      await expect(details).toHaveCount(0);
      await expect(bars).toHaveCount(1);
      await expect(bars).toContainText(/shipping.*metafields/i);
      await expect(care).toHaveValue("Cold wash");
      await expect(physical).toHaveAttribute("aria-checked", "false");
      await bars.getByRole("button", { name: "Save" }).press("Enter");
      await expect(bars).toHaveCount(0);
      await page.reload();
      await expect(care).toHaveValue("Cold wash");
      await expect(physical).toHaveAttribute("aria-checked", "false");
      await expect(title).toHaveValue(`Knit cap ${tag}`);
      await care.fill("Do not wash");
      await title.fill("Another cap");
      await bars.filter({ hasText: "metafields" }).getByRole("button", { name: "Discard" }).click();
      await expect(care).toHaveValue("Cold wash");
      await expect(title).toHaveValue("Another cap");
      await details.getByRole("button", { name: "Discard" }).click();
      await expect(title).toHaveValue(`Knit cap ${tag}`);
    });

    test("17 both product save bars share successful writes and refuse an unseen edit", async ({ page }) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Voucher ${tag}`, handle: `voucher-${tag}`, variants: [{ priceMinor: 1500 }],
      });
      expect(product.status).toBe(201);
      const path = `/products/${product.json.id}`;
      await page.goto(path);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      const gift = page.getByRole("switch", { name: "This product is a gift card" });
      const bars = page.getByRole("region", { name: "Unsaved changes" });
      const details = bars.filter({ hasText: "product details" });
      const inventory = bars.filter({ hasText: "gift card status" });
      await gift.click();
      await title.fill(`Gift ${tag}`);
      await details.getByRole("button", { name: "Save", exact: true }).click();
      await expect(details).toHaveCount(0);
      await expect(gift).toHaveAttribute("aria-checked", "true");
      await inventory.getByRole("button", { name: "Save", exact: true }).click();
      await expect(inventory).toHaveCount(0);
      await title.fill(`Credit ${tag}`);
      await details.getByRole("button", { name: "Save", exact: true }).click();
      await expect(details).toHaveCount(0);
      await page.reload();
      await expect(gift).toHaveAttribute("aria-checked", "true");
      await expect(title).toHaveValue(`Credit ${tag}`);
      const latest = await proxy(page.request, "get", path);
      const external = await page.request.patch(`/api/admin${path}`, {
        headers: { origin: new URL(page.url()).origin, "idempotency-key": crypto.randomUUID() },
        data: { title: `Revised ${tag}`, expectedVersion: latest.json.version },
      });
      expect(external.status()).toBe(200);
      await gift.click();
      const refused = page.waitForResponse((response) => response.url().endsWith(path) && response.request().method() === "PATCH");
      await inventory.getByRole("button", { name: "Save", exact: true }).click();
      expect((await refused).status()).toBe(409);
      await page.getByRole("alert").getByRole("button", { name: "Reload" }).click();
      await expect(title).toHaveValue(`Revised ${tag}`);
      await expect(gift).toHaveAttribute("aria-checked", "true");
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
      await page.getByRole("switch", { name: /This is a physical product/ }).click();
      const bars = page.getByRole("region", { name: "Unsaved changes" });
      const inventory = bars.filter({ hasText: "gift card status" });
      const refreshed = page.waitForResponse((r) => r.url().includes(path) && r.request().headers().rsc === "1");
      await inventory.getByRole("button", { name: "Save", exact: true }).click();
      expect((await refreshed).ok()).toBe(true);
      await expect(inventory).toHaveCount(0);
      await expect(title).toHaveValue(`Draft ${tag}`);

      const saved = page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "PATCH");
      await bars.filter({ hasText: "product details" }).getByRole("button", { name: "Save", exact: true }).click();
      const response = await saved;
      const latest = await proxy(page.request, "get", path);
      expect({
        expectedVersion: response.request().postDataJSON().expectedVersion, status: response.status(), vendor: latest.json.vendor,
      }).toEqual({ expectedVersion: product.json.version, status: 409, vendor });
      await expect(page.getByText("This product changed since you opened it")).toBeVisible();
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
      await inventory.getByLabel(/Barcode.*Small/).fill("111");
      const second = inventory.getByLabel(/Barcode.*Large/);
      await second.fill("222");
      const writes: string[] = [];
      await page.route("**/api/inv/variants/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").pop()!;
        writes.push(id);
        if (id === large && route.request().postDataJSON().barcode === "222") {
          await route.fulfill({ status: 422, json: { error: "Check the large barcode." } });
        } else await route.continue();
      });
      const bar = page.getByRole("region", { name: "Unsaved changes" }).filter({ hasText: "shipping" });
      const save = bar.getByRole("button", { name: "Save", exact: true });
      const refreshed = page.waitForResponse((r) => r.url().includes(path) && r.request().headers().rsc === "1");
      await save.click();
      await expect(page.getByText("Check the large barcode.")).toBeVisible();
      await refreshed;
      expect(writes).toEqual([small, large]);
      await expect(second).toHaveValue("222");
      await second.fill("333");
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
      await page.getByLabel("Tags", { exact: true }).fill("Holiday");
      await page.keyboard.press("Enter");
      const description = page.getByLabel("Description", { exact: true });
      await description.fill("Soft wool");
      await description.press("ControlOrMeta+a");
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await box("Status").click();
      await page.getByRole("option", { name: "Draft", exact: true }).click();
      const price = page.getByRole("textbox", { name: "Price for Default Title", exact: true });
      await price.fill("18.50");
      await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Saved product changes.")).toBeVisible();
      await page.reload();
      await expect(box("Vendor")).toHaveText(`Vendor ${tag}`);
      await expect(box("Product type")).toHaveText(`Product type ${tag}`);
      await expect(box("Status")).toHaveText("Draft");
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
      const saveAddress = dialog.getByRole("button", { name: "Save" });
      const address = (street: string) => page.locator("address").filter({ hasText: street, visible: true });
      for (const street of ["1 First Street", "2 Second Street"]) {
        await page.getByRole("button", { name: "Add address" }).click();
        await saveAddress.click();
        await expect(dialog.getByText("Enter an address.")).toBeVisible();
        await dialog.getByLabel("Country/region").selectOption("CA");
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
      await saveAddress.click();
      await expect(address("3 Third Street")).toContainText("Default");
      await page.getByRole("button", { name: "Edit customer notes" }).click();
      await page.getByLabel("Customer note", { exact: true }).fill("Deliver on Friday");
      await page.getByTestId("customer-notes-card").getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Customer note saved.")).toBeVisible();
      await page.getByLabel("Add customer tag").fill("local, Local");
      await page.getByLabel("Add customer tag").press("Enter");
      await expect(page.getByText("Customer tags updated.")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("link", { name: email })).toBeVisible();
      await expect(address("3 Third Street")).toContainText("Default");
      await expect(address("1 First Street")).not.toContainText("Default");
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
      await page.getByRole("link", { name: "Merge", exact: true }).click();
      await page.locator("select").nth(1).selectOption(second.json.id);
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
      await dialog.getByRole("button", { name: "Merge customers" }).click();
      await expect(page.getByText("Customers merged")).toBeVisible();
      await page.getByRole("link", { name: `View first.${tag}@example.com` }).click();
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
      const reason = details.getByLabel("Audit reason");
      await reason.fill(`Export ${tag}`);
      await page.getByRole("button", { name: "Record data request" }).click();
      const exportReason = details.getByText(`Export ${tag}`, { exact: true });
      await expect(exportReason).toBeVisible();
      await page.reload();
      await expect(exportReason).toBeVisible();
      await reason.fill(`Erasure ${tag}`);
      const redact = page.getByRole("button", { name: "Redact customer", exact: true });
      await redact.click();
      await expect(page.getByRole("dialog")).toContainText("cannot be undone");
      await page.keyboard.press("Escape");
      await expect(redact).toBeFocused();
      await redact.press("Enter");
      await page.getByRole("dialog").getByRole("button", { name: "Redact customer" }).click();
      const unavailable = page.getByRole("paragraph").filter({ hasText: "This customer's details are not available" });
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
      expect(categories.json.categories.some((c: { id: string }) => c.id === "aa-2-1")).toBe(true);
      const tag = crypto.randomUUID().slice(0, 8);
      const product = await proxy(page.request, "post", "/products", {
        title: `Beanie ${tag}`, handle: `beanie-${tag}`, variants: [{ priceMinor: 2000 }],
      });
      expect(product.status).toBe(201);
      await page.goto(`/products/${product.json.id}`);
      const category = page.getByRole("combobox", { name: "Category" });
      await category.click();
      await page.getByRole("searchbox", { name: "Search categories..." }).fill("Arm");
      await page.getByRole("option", { name: "Arm Warmers & Sleeves" }).press("Enter");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Saved product changes.")).toBeVisible();
      await page.reload();
      await expect(category).toHaveText("Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves");
      const saved = await page.request.get(`/api/admin/products/${product.json.id}`, { maxRetries: 1 });
      expect(saved.ok()).toBe(true);
      expect((await saved.json()).categoryId).toBe("aa-2-1");
    });

    test("27 all discount types save and activation controls a real cart", async ({ page }) => {
      test.setTimeout(120_000);
      const create = page.getByRole("button", { name: "Create discount", exact: true });
      const open = async (type: string) => {
        await page.goto("/discounts");
        await create.click();
        await expect(page.getByRole("menuitem")).toHaveCount(4);
        await page.keyboard.press("Escape");
        await expect(create).toBeFocused();
        await create.press("Enter");
        await page.getByRole("menuitem", { name: new RegExp(type) }).click();
        await page.getByRole("button", { name: "Generate random code" }).click();
        expect((await page.locator("#disc-code").inputValue()).length).toBe(10);
      };
      const save = page.getByRole("button", { name: "Save discount", exact: true });
      const saveNew = async () => {
        await save.click();
        await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
        await expect(page.getByRole("button", { name: "Save changes" })).toBeVisible();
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
      await page.getByText("Minimum quantity of items").click();
      await page.getByRole("spinbutton", { name: "Minimum quantity", exact: true }).fill("2");
      await page.getByText("Limit number of times this discount can be used in total").click();
      await page.getByRole("spinbutton", { name: "Total uses", exact: true }).fill("5");
      await page.getByText("Limit to one use per customer").click();
      await page.getByRole("checkbox", { name: /Order discounts/ }).check();
      await page.getByText("Set end date").click();
      const end = page.getByLabel("End date and time").filter({ visible: true });
      await end.fill("2036-01-31T12:00");
      await saveNew();
      await expect(page.getByRole("spinbutton", { name: "Minimum quantity", exact: true })).toHaveValue("2");
      await expect(page.getByRole("spinbutton", { name: "Total uses", exact: true })).toHaveValue("5");
      await expect(end).toHaveValue("2036-01-31T12:00");
      const summary = page.getByTestId("discount-summary").filter({ visible: true });
      await expect(summary).toContainText("Combines with order discounts");
      await expect(summary).toContainText("One use per customer");

      await open("Buy X get Y");
      await page.getByRole("spinbutton", { name: "Buy quantity", exact: true }).fill("2");
      await pickProduct("Search products to buy");
      await pickProduct("Search products to get");
      await saveNew();
      await expect(page.getByRole("spinbutton", { name: "Buy quantity", exact: true })).toHaveValue("2");

      await open("Free shipping");
      await page.getByText("Selected countries").click();
      await page.getByRole("textbox", { name: "Country codes", exact: true }).fill("ca, us");
      await saveNew();
      await expect(page.getByRole("textbox", { name: "Country codes", exact: true })).toHaveValue("CA, US");

      await open("Amount off order");
      const code = await page.getByRole("main").locator("#disc-code").inputValue();
      await page.getByLabel("Discount value").fill("10");
      await page.getByRole("radio", { name: /Minimum purchase amount/ }).check();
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
        await page.getByRole("button", { name: "Save changes" }).click();
        await expect(page.getByText("Discount saved.")).toBeVisible();
        await page.reload();
        await expect(active).toBeChecked({ checked: enabled });
        const result = await cart(2);
        expect(result.discountCodes[0].applicable).toBe(enabled);
        expect(Number(result.cost.totalAmount.amount) - Number(discounted.cost.totalAmount.amount)).toBe(enabled ? 0 : 4);
      }
      await expect(page.getByRole("radio", { name: "Automatic discount" })).toBeDisabled();
    });

    test("28 expiry and deactivation retain the gift card balance on list and detail", async ({ page }) => {
      const issued = await proxy(page.request, "post", "/gift-cards", { initialValue: "37.00", note: "Parity balance" });
      expect(issued.status).toBe(201);
      const id = issued.json.giftCard.id;
      const main = page.getByRole("main");
      const link = page.locator(`a[href="/gift-cards/${id}"]`);
      const row = main.getByRole("row").filter({ has: link });
      await page.goto("/gift-cards?enabled=true");
      await expect(row).toContainText("Enabled");
      const control = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;
      const expired = await page.request.post(`${control}/expire-gift-card?id=${encodeURIComponent(id)}`);
      expect(expired.status()).toBe(200);
      await page.reload();
      await expect(main.locator(`a[href="/gift-cards/${id}"]`)).toHaveCount(0);
      await page.goto("/gift-cards?enabled=expired");
      await expect(row).toContainText("Expired");
      await expect(row).toContainText("$37.00");
      await row.getByRole("link").press("Enter");
      await expect(page).toHaveURL(new RegExp(`/gift-cards/${id}$`));
      const summaryField = (term: string) =>
        main.locator("dl div").filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }) }).getByRole("definition");
      const balance = summaryField("Current balance");
      const statusDef = summaryField("Status");
      await expect(statusDef).toContainText("Expired");
      await expect(balance).toHaveText("$37.00");
      const details = await proxy(page.request, "get", `/gift-cards/${id}`);
      expect(details.json.giftCard.enabled).toBe(true);
      const disabled = await proxy(page.request, "post", `/gift-cards/${id}/disable`, { expectedVersion: details.json.giftCard.version });
      expect(disabled.status).toBe(200);
      await page.goto("/gift-cards?enabled=false");
      await expect(row).toContainText("Disabled");
      await row.getByRole("link").click();
      await expect(page).toHaveURL(new RegExp(`/gift-cards/${id}$`));
      await expect(statusDef).toContainText("Disabled");
      await page.reload();
      await expect(balance).toHaveText("$37.00");
      await expect(statusDef).toContainText("Disabled");
    });

    test("28 the seeded contract pauses and resumes, and a validated plan persists", async ({ page }) => {
      await page.goto("/subscriptions");
      await page.getByRole("tab", { name: /Selling plan groups/ }).press("Enter");
      const create = page.getByRole("button", { name: "Create selling plan group" });
      await create.click();
      const group = page.getByLabel("Group name");
      await expect(group).toBeFocused();
      const name = `Monthly ${crypto.randomUUID().slice(0, 8)}`;
      await group.fill(name);
      await create.click();
      await expect(page.getByText("Selling plan group created.")).toBeVisible();
      await page.reload();
      await expect(page.getByText(name, { exact: true }).filter({ visible: true })).toBeVisible();
      await page.getByRole("tab", { name: /Contracts/ }).click();
      await page.getByRole("row").filter({ hasText: "Heavyweight Cotton Tee" }).getByRole("link").first().click();
      await expect(page.getByText("succeeded", { exact: true })).toBeVisible();
      const pause = page.getByRole("button", { name: "Pause", exact: true });
      const resume = page.getByRole("button", { name: "Resume", exact: true });
      const initiallyPaused = await resume.isVisible();
      const first = initiallyPaused ? resume : pause;
      const second = initiallyPaused ? pause : resume;
      await first.click();
      await expect(second).toBeVisible();
      await page.reload();
      await second.press("Enter");
      await expect(first).toBeVisible();
      await page.reload();
      await expect(first).toBeVisible();
    });

    test("29 drafts, preview, scheduling and publication reach the storefront", async ({ page }) => {
      test.setTimeout(120_000);
      await page.goto("/content");
      await expect(page).toHaveURL(/\/content\/pages$/);
      const tag = crypto.randomUUID().slice(0, 8);
      const title = page.getByRole("textbox", { name: "Title", exact: true });
      const save = page.getByRole("button", { name: "Save", exact: true });
      const preview = page.getByRole("button", { name: "Preview", exact: true });
      const visibility = page.getByRole("combobox", { name: "Visibility", exact: true });
      const main = page.getByRole("main");
      for (const kind of ["page", "blog post"]) {
        const post = kind === "blog post";
        const handle = `${post ? "story" : "guide"}-${tag}`;
        if (post) await page.goto("/content/blog-posts");
        await expect(async () => {
          await main.getByRole("link", { name: `Add ${kind}`, exact: true }).click();
          await expect(page).toHaveURL(/\/new$/, { timeout: 2000 });
        }).toPass();
        await expect(save).toBeDisabled();
        await title.fill(handle);
        await main.getByLabel("Content", { exact: true }).fill("<p>Summer sale</p>");
        if (post) {
          await main.getByLabel("Blog", { exact: true }).selectOption({ label: "News" });
          await main.getByLabel("Tags", { exact: true }).fill("summer, sale");
          await visibility.selectOption("Scheduled");
          await main.getByLabel("Publish at (UTC)").fill("2036-05-02T13:15");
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
        await expect(visibility).toHaveValue(post ? "Scheduled" : "Draft");
        if (post) await expect(page.getByLabel("Publish at (UTC)").filter({ visible: true })).toHaveValue("2036-05-02T13:15");
        await title.fill("Unsaved title");
        await expect(preview).toBeDisabled();
        await page.getByRole("button", { name: "Discard" }).press("Enter");
        await expect(title).toHaveValue(handle);
        await preview.click();
        await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("Summer sale");
        await visibility.selectOption("Published");
        await save.click();
        await expect(page.getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);
        await page.reload();
        await expect(visibility).toHaveValue("Published");
        expect((await read()).title).toBe(handle);
        await page.goto(post ? "/content/blog-posts" : "/content/pages");
        await page.getByRole("combobox", { name: "Visibility view" }).selectOption("Published");
        await page.getByRole("searchbox", { name: post ? "Search blog posts" : "Search pages" }).fill(tag);
        await expect(page.getByRole("link", { name: handle })).toBeVisible();
      }
    });

    test("29 nested menu links reorder and resolve against saved destinations", async ({ page }) => {
      const handle = `spring-${crypto.randomUUID().slice(0, 8)}`;
      await page.goto("/content/menus");
      await page.getByRole("textbox", { name: "Menu title" }).fill(handle);
      await page.getByRole("textbox", { name: "Handle", exact: true }).fill(handle);
      await page.getByRole("button", { name: "Create menu" }).click();
      await expect(page.getByText("Menu created.")).toBeVisible();
      await page.goto(`/content/menus?q=${handle}`);
      await page.getByRole("link", { name: handle }).click();
      for (const [kind, destination] of [["page", "About Archway"], ["collection", "Sale items"]] as const) {
        await page.getByRole("button", { name: "Add menu item" }).click();
        const dialog = page.getByRole("dialog", { name: "Add menu item" });
        await dialog.getByLabel("Label", { exact: true }).fill(destination);
        await dialog.getByLabel("Link type").selectOption(kind.toUpperCase());
        await dialog.getByRole("button", { name: `Choose ${kind}` }).click();
        await dialog.getByRole("searchbox").fill(destination);
        await dialog.getByRole("button", { name: destination, exact: true }).click();
        await dialog.getByRole("button", { name: "Add item" }).click();
      }
      await page.getByRole("button", { name: "Move Sale items up" }).press("Enter");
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
      const filesRegion = page.getByRole("main").getByRole("region", { name: "Files library" });
      const search = filesRegion.getByRole("searchbox", { name: "Search files", exact: true });
      await expect(search).toHaveAttribute("placeholder", /alt text/i);
      await search.fill(alt);
      const image = filesRegion.getByRole("img", { name: alt, exact: true });
      await expect(image).toBeVisible();
      await expect(image).toHaveJSProperty("naturalWidth", 32);
      await expect(filesRegion.getByRole("cell", { name: alt, exact: true })).toBeVisible();
      await page.reload();
      await search.fill(alt);
      await expect(filesRegion.getByRole("img", { name: alt, exact: true })).toBeVisible();
      await page.goto("/content/menus");
      await page.getByRole("link", { name: "Manage URL redirects" }).click();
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
      const save = page.getByRole("button", { name: "Save", exact: true });
      await save.click();
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await page.getByRole("button", { name: "Create section" }).click();
      await page.getByLabel("Section type").selectOption("section_newsletter_signup");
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
      const status = page.getByRole("button", { name: /^(Pause|Resume)$/ });
      await expect(status).toBeVisible();
      const initial = await status.innerText();
      let requests = 0;
      await page.route("**/api/admin/subscription-contracts/*/cancel", route => {
        requests++;
        return route.fulfill({ status: 409, json: { error: "Subscription status changed." } });
      });
      const dialog = page.getByRole("dialog", { name: "Cancel subscription?" });
      await cancel.click();
      await expect(dialog).toBeVisible();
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
      const more = page.getByRole("button", { name: "More actions" });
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
      const create = page.getByRole("button", { name: "Create discount", exact: true });
      await create.click();
      await page.mouse.click(8, 8);
      await expect(page.getByRole("menuitem")).toHaveCount(0);
      await create.press("Enter");
      await expect(page.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: /Buy X get Y/ })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: /Amount off order/ })).toBeFocused();
      await page.keyboard.press("Enter");
      await page.getByRole("radio", { name: "Automatic discount" }).check();
      await page.getByLabel("Title", { exact: true }).fill(`Autumn ${tag}`);
      await page.getByLabel("Discount value").fill("8");
      await page.getByRole("combobox", { name: "Eligibility" }).click();
      await page.getByRole("option", { name: "Specific customers" }).click();
      const save = page.getByRole("button", { name: "Save discount", exact: true });
      await save.click();
      await expect(page.getByText("Choose the customers who can use this discount.")).toBeVisible();
      await page.getByLabel("Search customers", { exact: true }).fill(email);
      await page.getByRole("option", { name: email }).click();
      const start = page.getByLabel("Start date and time").filter({ visible: true });
      await start.fill("2035-09-01T10:00");
      await save.click();
      await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
      await page.reload();
      await expect(page.getByRole("radio", { name: "Automatic discount" })).toBeChecked();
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
      await page.getByRole("button", { name: "Create section" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Section type").selectOption("section_image_with_text");
      await dialog.getByLabel("Heading", { exact: true }).fill(`Location ${tag}`);
      await dialog.getByRole("button", { name: "Choose image" }).click();
      await dialog.getByRole("searchbox").fill(tag);
      await dialog.getByRole("button", { name: alt }).click();
      await dialog.getByRole("button", { name: "Save section" }).click();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Preview" })).toBeEnabled();
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).press("Enter");
      await expect(dialog.getByRole("button", { name: `Remove ${alt}` })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    });
  });
}
