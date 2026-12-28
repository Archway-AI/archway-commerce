import { expect, test, type Page } from "@playwright/test";
import { chooseOption, openCurrencyFormats, taxService, openDisclosure, holdRefresh, loadFixture, signIn } from "./helpers.ts";
test.use({ trace: "off" });

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const save = (page: Page) => bar(page).getByRole("button", { name: "Save", exact: true }).click();
const saved = (page: Page) => expect(page.getByText("Saved", { exact: true })).toBeVisible();

for (const width of [1440, 1280, 640]) {
  test.describe(`Settings at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("32 store profile, address, units, time zone and order format", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/general");
      const shop = await (await page.request.get("/api/admin/shop")).json();
      const contact = page.getByRole("region", { name: "Store contact details" });
      await page.locator("summary").filter({ hasText: /^More$/ }).click();
      const profile = page.getByRole("button", { name: "Edit profile" });
      const dialog = page.getByRole("dialog");
      await profile.press("Enter");
      await dialog.getByLabel("Store name").fill("");
      await dialog.getByRole("button", { name: "Done" }).click();
      await save(page);
      await expect(contact.getByLabel("Store name")).toHaveAttribute("aria-invalid", "true");
      await bar(page).getByRole("button", { name: "Discard" }).click();
      await expect(contact.getByLabel("Store name")).toHaveValue(shop.name);
      const address = page.getByRole("button", { name: "Edit address" });
      await address.click();
      await dialog.getByLabel("City").fill("Unchanged");
      await page.keyboard.press("Escape");
      await expect(address).toBeFocused();
      await expect(bar(page)).toHaveCount(0);
      const city = shop.address?.city === "Vancouver" ? "Halifax" : "Vancouver";
      const unit = shop.unitSystem === "METRIC_SYSTEM" ? "IMPERIAL_SYSTEM" : "METRIC_SYSTEM";
      const zone = shop.ianaTimezone === "America/Toronto" ? "America/New_York" : "America/Toronto";
      const prefix = `Q${width}-`;
      await address.click();
      await dialog.getByLabel("City").fill(city);
      await dialog.getByLabel("Country or region").click();
      await page.getByRole("option", { name: "Canada", exact: true }).click();
      await dialog.getByRole("button", { name: "Done" }).click();
      await page.getByLabel("Unit system").click();
      await page.getByRole("option", { name: unit === "IMPERIAL_SYSTEM" ? "Imperial" : "Metric", exact: true }).click();
      await page.getByLabel("Default weight unit").click();
      await page.getByRole("option", { name: "Kilogram", exact: true }).click();
      await page.getByLabel("Time zone").click();
      await page.getByRole("option", { name: zone.replaceAll("_", " "), exact: true }).click();
      await page.getByLabel("Prefix").fill(prefix);
      await page.getByLabel("Suffix").fill("-CA");
      await expect(page.getByText(/Your order ID will appear/)).toContainText(`${prefix}1001-CA`);
      await save(page);
      await saved(page);
      await page.reload();
      await expect(page.getByLabel("City", { exact: true })).toHaveValue(city);
      await expect(page.getByLabel("Unit system")).toHaveText(unit === "IMPERIAL_SYSTEM" ? "Imperial" : "Metric");
      await expect(page.getByLabel("Default weight unit")).toHaveText("Kilogram");
      await expect(page.getByLabel("Time zone")).toHaveText(zone.replaceAll("_", " "));
      await expect(page.getByLabel("Prefix")).toHaveValue(prefix);
      await expect(page.getByLabel("Suffix")).toHaveValue("-CA");
      const { address: prior, unitSystem, weightUnit, ianaTimezone, orderNumberFormatPrefix, orderNumberFormatSuffix } = shop;
      const result = await page.request.patch("/api/admin/shop", { data: {
        address: prior, unitSystem, weightUnit, ...(ianaTimezone ? { ianaTimezone } : {}), orderNumberFormatPrefix, orderNumberFormatSuffix,
        expectedVersion: (await (await page.request.get("/api/admin/shop")).json()).version,
      } });
      expect(result.status()).toBe(200);
    });

    test("32 contact details and currency formatting through General", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/general");
      await page.locator("summary").filter({ hasText: /^More$/ }).click();
      const profile = page.getByRole("button", { name: "Edit profile" });
      await profile.click();
      const email = page.getByLabel("Store email", { exact: true });
      const originalEmail = await email.inputValue();
      const nextEmail = `seller-${Date.now()}@example.com`;
      await email.fill(nextEmail);
      await page.getByRole("button", { name: "Done" }).click();
      await save(page);
      await saved(page);
      await page.reload();
      await expect(email).toHaveValue(nextEmail);
      await page.locator("summary").filter({ hasText: /^More$/ }).click();
      await profile.click();
      await email.fill(originalEmail);
      await page.getByRole("button", { name: "Done" }).click();
      await save(page);
      await saved(page);
      await page.getByRole("region", { name: "Store defaults" }).getByRole("link", { name: "Markets" }).press("Enter");
      const formats = await openCurrencyFormats(page);
      const money = formats.getByLabel("With currency", { exact: true });
      const original = await money.inputValue();
      await money.fill("USD");
      await formats.getByRole("button", { name: "Save", exact: true }).click();
      await expect(money).toHaveAccessibleDescription(/amount placeholder/);
      const next = original === "USD {{amount}}" ? "{{amount}} USD" : "USD {{amount}}";
      await money.fill(next);
      await formats.getByRole("button", { name: "Save", exact: true }).click();
      await saved(page);
      await page.reload();
      await expect(money).toHaveValue(next);
      await money.fill(original);
      await formats.getByRole("button", { name: "Save", exact: true }).click();
      await saved(page);
    });

    test("32 brand save and discard wait for every upload", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/general");
      await page.getByRole("link", { name: "Brand", exact: true }).click();
      const brand = page.getByRole("dialog", { name: "Brand" });
      await openDisclosure(brand, "Upload images");
      const slogan = page.getByRole("textbox", { name: "Slogan", exact: true });
      const original = await slogan.inputValue();
      await slogan.fill("Discard me");
      const logo = { name: "logo.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") };
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/admin/media/upload", async (route) => { await held; await route.continue(); }, { times: 1 });
      const upload = page.waitForRequest("**/api/admin/media/upload");
      await page.getByLabel("Default logo file").setInputFiles(logo);
      await upload;
      try {
        await page.getByLabel("Square logo file").setInputFiles(logo);
        await expect(page.getByAltText("Square logo preview")).toBeVisible();
        await expect(brand.getByRole("button", { name: "Cancel" })).toBeDisabled();
        await expect(brand.getByRole("button", { name: "Save brand" })).toBeDisabled();
      } finally {
        release();
      }
      await expect(page.getByAltText("Default logo preview")).toBeVisible();
      await brand.getByRole("button", { name: "Cancel" }).click();
      await expect(slogan).toHaveValue(original);
      const next = original === "Everyday goods" ? "Local goods" : "Everyday goods";
      await slogan.fill(next);
      await page.getByLabel("Default logo file").setInputFiles(logo);
      await expect(page.getByAltText("Default logo preview")).toBeVisible();
      await brand.getByRole("button", { name: "Save brand" }).click();
      await saved(page);
      await page.reload();
      await openDisclosure(brand, "Upload images");
      await expect(slogan).toHaveValue(next);
      await expect(page.getByAltText("Default logo preview")).toBeVisible();
    });

    test("33 owner menu lists store plan, billing, payouts and partner billing, and old organization links open General", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      for (const [name, section] of [["Plan", "Plan details"], ["Payouts", "Next payout"], ["Billing", "Current billing cycle"], ["Partner billing", "Partner expenses"]] as const) {
        await page.goto("/settings");
        const menu = page.getByRole("navigation", { name: "Settings", exact: true });
        if (name !== "Plan") await openDisclosure(menu, "More");
        await menu.getByRole("link", { name: name === "Plan" ? "Plan and billing" : name, exact: true }).press("Enter");
        await expect(page).toHaveURL(new RegExp("/settings/" + name.toLowerCase().replace(" ", "-") + "$"));
        await expect(page.getByRole("heading", { name: name === "Payouts" ? name : "Plan and billing", level: 1 })).toBeVisible();
        await page.reload();
        await expect(page.getByRole("region", { name: section })).not.toContainText("Not available yet");
      }
      await page.goto("/settings/organization");
      await expect(page).toHaveURL(/\/settings\/general$/);
      await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
    });

    test("33 staff see the owner restriction and a working way back", async ({ page }) => {
      await signIn(page, loadFixture().keys.staff);
      for (const path of ["plan", "payouts", "billing", "partner-billing"]) {
        await page.goto(`/settings/${path}`);
        await expect(page.getByTestId("owner-access-denied")).toContainText("Owner access required");
      }
      await page.getByRole("link", { name: "Back to Commerce" }).press("Enter");
      await expect(page).toHaveURL(new URL("/", page.url()).href);
    });

    test("34 checkout methods agree with their summary", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/payments");
      await expect(page.getByRole("region", { name: "Payment providers" }).getByText("Not connected", { exact: true })).toBeVisible();
      await openDisclosure(page.getByRole("main"), "More");
      await expect(page.getByRole("button", { name: /^Payment capture/ })).toContainText("Automatically at checkout");
      await expect(page.getByRole("link", { name: /^Mark draft orders as paid/ })).toHaveAttribute("href", "/drafts");
      const methods = page.getByRole("button", { name: /Payment methods/ });
      await methods.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Payment methods" });
      await expect(dialog.getByRole("listitem").filter({ hasText: "Gift cards" })).toContainText("Active");
      await expect(dialog).not.toContainText("Manual payments");
      await page.keyboard.press("Escape");
      await expect(methods).toBeFocused();
      await page.reload();
      await openDisclosure(page.getByRole("main"), "More");
      await expect(methods).toContainText("Gift cards");
      await expect(methods).not.toContainText("Manual payments");
    });

    test("34 payout settings reject malformed currency and allow a corrected retry", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/payments");
      await expect(page.getByRole("link", { name: /^Payouts Your payment provider/ })).toHaveAttribute("href", "/settings/payouts");
      await openDisclosure(page.getByRole("main"), "More");
      await page.getByRole("link", { name: "Manage payment provider credentials" }).click();
      const currency = page.getByLabel("Settlement currency");
      const original = await currency.inputValue();
      const next = original === "EUR" ? "CAD" : "EUR";
      await currency.fill("EU");
      await save(page);
      await expect(page.getByRole("alert").filter({ hasText: /currency code/ })).toBeVisible();
      await currency.fill(next);
      await save(page);
      await saved(page);
      await page.reload();
      await expect(currency).toHaveValue(next);
      await currency.fill(original);
      await save(page);
      await saved(page);
    });

    test("35 optional phone, required sign-in and marketing opt-in", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/checkout");
      const phone = page.getByLabel("Shipping address phone number");
      const required = page.getByLabel(/Require customers to sign in/);
      const initialPhone = await phone.innerText();
      const initialRequired = await required.isChecked();
      await phone.click();
      await expect(page.getByRole("option", { name: "Optional", exact: true })).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("region", { name: "Marketing" })).toContainText("unchecked by default");
      await chooseOption(page, phone, "Required");
      await required.press("Space");
      await bar(page).getByRole("button", { name: "Discard" }).click();
      await expect(phone).toHaveText(initialPhone);
      await expect(required).toBeChecked({ checked: initialRequired });
      await chooseOption(page, phone, "Optional");
      await required.setChecked(!initialRequired);
      await save(page);
      await saved(page);
      await page.reload();
      await expect(phone).toHaveText("Optional");
      await expect(required).toBeChecked({ checked: !initialRequired });
      await chooseOption(page, phone, initialPhone);
      await required.setChecked(initialRequired);
      await save(page);
      await saved(page);
    });

    test("35 re-enabling accounts before refresh does not conflict or require sign-in", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      const api = "/api/admin/customer-account/settings";
      const accounts = async () => (await page.request.get(api)).json();
      const original = (await accounts()).customerAccounts;
      const setMode = async (customerAccounts: string) => {
        const { version } = await accounts();
        const response = await page.request.patch(api, { data: { customerAccounts, expectedVersion: version } });
        expect(response.status()).toBe(200);
      };
      await setMode("REQUIRED");
      const path = "/settings/customer-accounts";
      await page.goto(path);
      const links = page.getByRole("checkbox", { name: "Show sign-in links" });
      const connections = page.getByRole("region", { name: "Storefront connections" });
      await expect(connections).toContainText(/No storefronts connected|Public client|Confidential client/);
      const refresh = await holdRefresh(page, path);
      try {
        await links.press("Space");
        await save(page);
        const confirm = page.getByRole("alertdialog", { name: "Turn off sign-in links?" });
        await expect(confirm).toBeVisible();
        await page.keyboard.press("Escape");
        await bar(page).getByRole("button", { name: "Discard" }).click();
        await expect(links).toBeChecked();
        await links.click();
        await save(page);
        await confirm.getByRole("button", { name: "Turn off" }).click();
        await saved(page);
        expect((await accounts()).customerAccounts).toBe("DISABLED");
        await links.click();
        await save(page);
        await saved(page);
        expect((await accounts()).customerAccounts).toBe("OPTIONAL");
        await refresh.release();
        await page.reload();
        await expect(links).toBeChecked();
        await expect(page.getByText(/Customers must sign in to check out/)).toHaveCount(0);
      } finally {
        await refresh.release();
        await setMode(original);
      }
    });

    test("36 pickup options validate, persist and turn off", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings?section=shipping");
      await page.getByRole("link", { name: /^Pickup in store/ }).press("Enter");
      const add = page.getByRole("button", { name: "Add pickup option" });
      await add.click();
      const dialog = page.getByRole("dialog");
      const name = `Pickup ${Date.now()}`;
      const submit = dialog.getByRole("button", { name: "Add pickup option" });
      await dialog.getByLabel("Rate name").fill("");
      await submit.click();
      await expect(dialog.getByRole("alert")).toContainText("Enter a rate name");
      await dialog.getByLabel("Rate name").fill(name);
      await submit.click();
      await expect(dialog).toBeHidden();
      const row = page.getByRole("listitem").filter({ hasText: name });
      await expect(row).toContainText("Free");
      await page.reload();
      await row.getByRole("button", { name: `Actions for ${name}` }).click();
      await page.getByRole("menuitem", { name: "Edit rate" }).click();
      await dialog.getByLabel("Offer pickup here").uncheck();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(row).toContainText("Inactive");
      await page.reload();
      await expect(row).toContainText("Inactive");
    });

    test("36 postcode and radius zones stay with their location", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings?section=shipping");
      await page.getByRole("link", { name: /^Local delivery/ }).click();
      const manage = page.getByRole("button", { name: /Manage delivery at Warehouse/ });
      await manage.click();
      const location = page.getByTestId("local-delivery-location").filter({ has: page.getByRole("form", { name: /settings for Warehouse/ }) });
      const settings = location.getByRole("form", { name: /settings for Warehouse/ });
      const enabled = settings.getByRole("checkbox");
      const original = await enabled.isChecked();
      const panel = page.getByRole("dialog");
      await panel.getByText("More", { exact: true }).click();
      await panel.getByLabel("Latitude").fill("invalid");
      await panel.getByRole("button", { name: "Save" }).click();
      await expect(location.getByRole("alert")).toContainText("must be numbers");
      await panel.getByRole("button", { name: "Cancel" }).click();
      await manage.click();
      if (!await panel.getByLabel("Latitude").isVisible()) await panel.getByText("More", { exact: true }).click();
      const instructions = `Ask for the bell ${Date.now()}`;
      await enabled.check();
      await settings.getByLabel("Instructions").fill(instructions);
      await panel.getByLabel("Latitude").fill("43.6426");
      await panel.getByLabel("Longitude").fill("-79.3871");
      await panel.getByRole("button", { name: "Save" }).click();
      await expect(location.getByRole("status")).toContainText("Local delivery settings saved");
      await page.reload();
      await manage.click();
      await expect(settings.getByLabel("Instructions")).toHaveValue(instructions);
      const form = panel.getByRole("form", { name: "Add a delivery zone" });
      for (const kind of ["postcodes", "radius"]) {
        const name = `${kind} ${Date.now()}`;
        await panel.getByRole("button", { name: "Add zone" }).click();
        await form.getByLabel("Zone name").fill(name);
        await form.getByLabel("Defined by").click();
        await page.getByRole("option", { name: kind === "radius" ? "A radius around the location" : "Postcodes" }).click();
        await panel.getByRole("button", { name: "Add zone" }).click();
        await expect(form.getByRole("alert")).toContainText(kind === "postcodes" ? "at least one postcode" : "radius in kilometres");
        if (kind === "postcodes") await form.getByLabel("Postcodes").fill("M5V*, M5G 1A1");
        else await form.getByLabel("Radius (km)").fill("5");
        await form.getByLabel("Minimum order").fill("20");
        await form.getByLabel(/Price/).fill("3.50");
        await panel.getByRole("button", { name: "Add zone" }).click();
        const row = location.getByRole("listitem").filter({ hasText: name });
        await expect(row).toContainText("$3.50");
        await page.reload();
        await manage.click();
        await row.getByRole("button", { name: new RegExp(name) }).click();
        await expect(row).toContainText(kind === "postcodes" ? "M5G1A1" : "Within 5 km");
        await expect(page.getByRole("listitem").filter({ hasText: name })).toHaveCount(1);
        await row.getByRole("button", { name: "Pause" }).click();
        await expect(row.getByRole("button", { name: "Resume" })).toBeVisible();
      }
      if (!original) {
        await enabled.uncheck();
        await panel.getByRole("button", { name: "Save" }).click();
        await expect(location.getByRole("status")).toContainText("Local delivery settings saved");
      }
    });

    test("36 packing slip validation, discard and saved preview", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings?section=shipping");
      await page.getByRole("link", { name: /^Packing slips/ }).press("Enter");
      const form = page.getByRole("form", { name: "Packing slip template" });
      const previewPanel = page.getByRole("dialog", { name: "Packing slip preview" });
      await openDisclosure(previewPanel, "For developers");
      const editor = form.getByLabel("Template", { exact: true });
      const original = await editor.inputValue();
      const submit = form.getByRole("button", { name: "Save template" });
      await editor.fill("{% if %}");
      await submit.click();
      await expect(previewPanel.getByRole("alert")).toContainText("does not render");
      await form.getByRole("button", { name: "Discard" }).click();
      await openDisclosure(previewPanel, "For developers");
      await expect(editor).toHaveValue(original);
      const label = `Pickup slip ${Date.now()}`;
      await editor.fill(`<h1>${label} {{ order.name }}</h1>`);
      await submit.click();
      await expect(previewPanel.getByRole("status")).toContainText("Template saved");
      await page.reload();
      await openDisclosure(previewPanel, "For developers");
      await expect(editor).toHaveValue(`<h1>${label} {{ order.name }}</h1>`);
      const popup = page.waitForEvent("popup");
      await previewPanel.getByRole("link", { name: "Print preview" }).click();
      const preview = await popup;
      await expect(preview.locator("body")).toContainText(label);
      await preview.close();
      await editor.fill(original);
      await submit.click();
      await expect(previewPanel.getByRole("status")).toContainText("Template saved");
    });

    test("36 a blank zone price cannot silently create free delivery", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/local-delivery");
      await page.getByRole("button", { name: /Manage delivery at/ }).first().click();
      await page.getByRole("dialog").getByRole("button", { name: "Add zone" }).click();
      const form = page.getByRole("form", { name: "Add a delivery zone" }).first();
      const name = `Incomplete ${Date.now()}`;
      await form.getByLabel("Zone name").fill(name);
      await form.getByLabel("Postcodes").fill("M5V*");
      await form.getByLabel(/Price/).fill("");
      await page.getByRole("dialog").getByRole("button", { name: "Add zone" }).click();
      await expect(form.getByRole("alert")).toContainText("Enter the delivery price");
      await page.reload();
      await expect(page.getByRole("listitem").filter({ hasText: name })).toHaveCount(0);
    });

    test("36 lost delivery and template responses provide recovery guidance", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/local-delivery");
      await page.getByRole("button", { name: /Manage delivery at/ }).first().click();
      const delivery = page.getByTestId("local-delivery-location").first();
      await page.route("**/api/admin/locations/*/local-delivery", (route) => route.abort());
      await delivery.getByLabel("Instructions").fill("Call on arrival.");
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await expect(delivery.getByRole("alert")).toContainText("did not confirm");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
      await page.goto("/settings/packing-slips");
      await page.route("**/api/admin/packing-slip-template", (route) => route.abort());
      await openDisclosure(page, "For developers");
      await page.getByLabel("Template", { exact: true }).fill("Example");
      await page.getByRole("button", { name: "Save template" }).click();
      await expect(page.getByRole("dialog", { name: "Packing slip preview" }).getByRole("alert")).toContainText("did not confirm");
    });

    test("37 configured regions, duplicate refusal, expiration and origin persistence", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/taxes");
      const tax = await taxService(page);
      const initial = await tax.stripe.isChecked();
      await tax.save(!initial);
      const changed = await taxService(page);
      await expect(changed.stripe).toBeChecked({ checked: !initial });
      await changed.cancel();
      await page.reload();
      const persisted = await taxService(page);
      await expect(persisted.stripe).toBeChecked({ checked: !initial });
      await persisted.save(initial);
      const restored = await taxService(page);
      await expect(restored.stripe).toBeChecked({ checked: initial });
      await restored.cancel();
      await page.getByRole("button", { name: /^Origin address/ }).click();
      const street = page.getByLabel("Street address");
      const previous = await street.inputValue();
      const next = previous === "12 Pine St" ? "35 Pine St" : "12 Pine St";
      await street.fill(next);
      await bar(page).getByRole("button", { name: "Discard" }).click();
      await expect(street).toHaveValue(previous);
      await street.fill(next);
      await save(page);
      await expect(page.getByText("Business origin address saved.")).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: /^Origin address/ }).click();
      await expect(street).toHaveValue(next);
      await page.getByRole("button", { name: "Add region" }).click();
      const dialog = page.getByRole("dialog");
      const collect = dialog.getByRole("button", { name: "Collect tax" });
      await chooseOption(page, dialog.getByLabel("State"), "California");
      await collect.click();
      await expect(dialog.getByRole("alert")).toContainText("already exists");
      await chooseOption(page, dialog.getByLabel("State"), "Oregon");
      await collect.click();
      await expect(dialog).toBeHidden();
      const oregon = page.getByRole("row").filter({ hasText: "US-OR" });
      // Other viewport runs leave expired registrations for this same state.
      const collecting = oregon.filter({ has: page.getByRole("cell", { name: "Collecting", exact: true }) });
      await expect(collecting).toHaveCount(1);
      const details = collecting.getByRole("button", { name: "Details for Oregon, US" });
      const regionId = await details.getAttribute("aria-controls");
      expect(regionId).toBeTruthy();
      await details.click();
      await page.getByRole("button", { name: "Stop collecting" }).click();
      await dialog.getByRole("button", { name: "Confirm" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Stopped collecting tax" })).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "Filter tax regions" }).click();
      await page.getByRole("tab", { name: /^Expired/ }).click();
      await expect(oregon.filter({ has: page.locator(`button[aria-controls="${regionId}"]`) })).toContainText("Not collecting");
    });

    test("37 a lost registration answer leaves the dialog open with recovery guidance", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/taxes");
      await page.route("**/api/admin/tax/registrations", (route) => route.abort());
      await page.getByRole("button", { name: "Add region" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Collect tax" }).click();
      await expect(dialog.getByRole("alert")).toContainText("did not confirm");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
    });

    test("37 tax summary opens registration and origin controls", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/taxes");
      await page.getByRole("button", { name: /^(Stripe Tax|None)$/ }).click();
      await expect(page.getByRole("dialog", { name: "Tax service" })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^Origin address/ }).press("Enter");
      await expect(page).toHaveURL(/\/settings\/taxes$/);
      await expect(page.getByRole("heading", { name: "Business origin address" })).toBeVisible();
    });

    test("37 registration dialogs contain focus and return it on Escape", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/taxes");
      const add = page.getByRole("button", { name: "Add region" });
      await page.getByRole("button", { name: "Details for California, US" }).click();
      const stop = page.getByRole("button", { name: "Stop collecting" });
      const dialog = page.getByRole("dialog");
      for (const opener of [add, stop]) {
        await opener.press("Enter");
        await expect(dialog).toBeVisible();
        await expect(dialog.locator(":focus")).toHaveCount(1);
        await page.keyboard.press("Shift+Tab");
        await expect(dialog.locator(":focus")).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(opener).toBeFocused();
      }
    });

    test("37 tax region keyboard filters and search reset", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto("/settings/taxes");
      const regions = page.getByRole("region", { name: "Tax regions" });
      await regions.getByRole("button", { name: "Filter tax regions" }).press("Enter");
      const search = regions.getByRole("searchbox");
      await search.fill("US-CA");
      await expect(regions.getByRole("row")).toHaveCount(2);
      await expect(regions).toContainText("California, US");
      await regions.getByRole("tab", { name: /^All/ }).press("ArrowRight");
      await expect(regions.getByRole("tab", { name: /^Collecting/ })).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(regions).toContainText("No matching tax regions");
      await regions.getByRole("button", { name: "Show all regions" }).click();
      await expect(search).toHaveValue("");
      await expect(regions).toContainText("New York, US");
    });
  });
}
