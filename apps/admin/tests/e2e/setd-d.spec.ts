// Notifications (staff recipients, webhooks), Metafields and metaobjects, Customer privacy and Policies.
// Each test flips to a value computed from the current one, so it passes when run again against the shared database.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, openDisclosure, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });

test.describe("Notifications, custom data, privacy and policies", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("Notifications: sender card, delivery row, then Customer, Staff and Webhooks rows", async ({ page }) => {
    await page.goto("/settings/notifications");
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByRole("region", { name: "Sender" }).getByRole("link", { name: /Email delivery/ })).toHaveAttribute("href", "/settings/archway/email?connection=1");
    await openDisclosure(page.locator("main"), "More");
    const links = page.getByRole("region", { name: "Message destinations" }).getByRole("link", { name: /^(Customer notifications|Staff notifications|Webhooks)/ });
    await expect(links).toHaveCount(3);
    await expect(links.nth(0)).toHaveAttribute("href", "/settings/notifications/customer");
    await expect(links.nth(1)).toHaveAttribute("href", "/settings/notifications/staff");
    await expect(links.nth(2)).toHaveAttribute("href", "/settings/notifications/webhooks");
  });

  test("Customer notifications: lists what is sent, with no controls that save nothing", async ({ page }) => {
    await page.goto("/settings/notifications/customer");
    await expect(page.getByRole("heading", { name: "Customer notifications", level: 1 })).toBeVisible();
    for (const name of ["Order confirmation", "Draft order invoice", "Shipping confirmation", "Order canceled", "Order refund", "Return received", "New gift card", "Abandoned checkout"]) {
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(page.locator("main").getByRole("switch")).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("link", { name: "Notifications", exact: true })).toHaveAttribute("href", "/settings/notifications");
  });

  test("Staff notifications: add a recipient, see it kept after reload, remove it from the row menu", async ({ page }) => {
    await page.goto("/settings/notifications/staff");
    await expect(page.getByRole("heading", { name: "Staff notifications", level: 3 })).toBeVisible();
    await expect(page.getByText("New order", { exact: true })).toBeVisible();
    const list = page.getByRole("list", { name: "Recipients" });
    const address = "setd-recipient@example.com";
    // A leftover from a failed run goes first.
    if (await list.getByText(address).count()) {
      await page.getByRole("button", { name: `More actions for ${address}` }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
      await expect(list.getByText(address)).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Add recipient" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add recipient" });
    await expect(dialog).toContainText("This address can receive enabled staff notifications.");
    await dialog.getByLabel("Email address").fill("not an address");
    await dialog.getByRole("button", { name: "Add recipient" }).click();
    await expect(dialog.getByText("Enter one email address")).toBeVisible();
    await dialog.getByLabel("Email address").fill(address.toUpperCase());
    await dialog.getByRole("button", { name: "Add recipient" }).click();
    await expect(dialog).toBeHidden();
    await expect(saved(page)).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("list", { name: "Recipients" }).getByText(address)).toBeVisible();
    await page.goto("/settings/notifications");
    await openDisclosure(page.getByRole("main"), "More");
    await expect(page.getByRole("link", { name: /Staff notifications/ })).toContainText(/\d+ recipients?/);

    await page.goto("/settings/notifications/staff");
    await page.getByRole("button", { name: `More actions for ${address}` }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await expect(page.getByRole("list", { name: "Recipients" }).getByText(address)).toHaveCount(0);
    await page.reload();
    await expect(page.getByText(address)).toHaveCount(0);
  });

  test("Webhooks: actions live in a row menu, and the signing secret is its own card below the list", async ({ page }) => {
    await page.goto("/settings/notifications/webhooks");
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Customer emails", exact: true })).toHaveAttribute("href", "/settings/notifications");
    const url = "https://example.com/hooks/setd-d";
    const rows = page.getByRole("row").filter({ hasText: url });
    // A leftover from a failed run goes first.
    while (await rows.count()) {
      await rows.first().getByRole("button", { name: /More actions for/ }).click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete webhook" }).click();
      await expect(page.getByText(/webhook was deleted/)).toBeVisible();
      await page.reload();
    }
    await page.getByRole("button", { name: "Add destination" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New event destination" });
    await dialog.getByRole("combobox", { name: "Event", exact: true }).fill("pages/create");
    await dialog.getByRole("combobox", { name: "Event", exact: true }).press("Enter");
    await expect(dialog.getByRole("combobox", { name: "Event", exact: true })).toHaveValue("Pages create");
    await dialog.getByLabel("Destination address").fill(url);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(rows).toHaveCount(1);
    const row = rows.first();
    await expect(row.getByRole("button", { name: /^(Send test notification|Edit|Delete)/ })).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "API version" })).toHaveCount(0);
    await row.getByRole("button", { name: /More actions for/ }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Send test notification", "Edit", "Delete"]);
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await expect(page.getByRole("dialog", { name: "Edit webhook" })).toBeVisible();
    await page.getByRole("dialog", { name: "Edit webhook" }).getByRole("button", { name: "Cancel" }).click();

    // The signing secret is masked in the developer panel until the owner reveals it.
    await expect(page.getByRole("region", { name: "Event destinations" }).getByRole("row").filter({ hasText: url })).toHaveCount(1);
    await page.getByRole("button", { name: "For developers" }).click();
    const panel = page.getByRole("dialog", { name: "For developers" });
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("signing-secret-value")).not.toContainText(/whsec_[A-Za-z0-9_-]{10}/);
    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(page.getByTestId("signing-secret-value")).toContainText(/^whsec_[A-Za-z0-9_-]{20,}$/);
    await expect(panel.getByRole("link", { name: "API settings" })).toHaveAttribute("href", "/settings/archway/api-access?connection=1");
    await panel.getByRole("button", { name: "Hide" }).click();
    await expect(panel.getByTestId("signing-secret-value")).not.toContainText(/whsec_[A-Za-z0-9_-]{10}/);
    await panel.getByRole("button", { name: "Done" }).click();

    await row.getByRole("button", { name: /More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete webhook" }).click();
    await expect(page.getByText(/webhook was deleted/)).toBeVisible();
  });

  test("The Metafields and metaobjects page shows plural owner names in order and the metaobject table", async ({ page }) => {
    await page.goto("/settings/custom-data");
    await expect(page.getByRole("heading", { name: "Custom fields", level: 1 })).toBeVisible();
    await openDisclosure(page.getByRole("main"), "More");
    const owners = page.getByRole("list", { name: /^(Metafield definitions|Other fields)$/ }).getByRole("link");
    await expect(owners).toHaveCount(10);
    const names = await owners.evaluateAll((els) => els.map((e) => (e.querySelector("span span") as HTMLElement | null)?.innerText.trim() ?? ""));
    expect(names).toEqual(["Products", "Variants", "Collections", "Customers", "Orders", "Locations", "Pages", "Blogs", "Blog posts", "Shop"]);
    await expect(page.getByRole("link", { name: /Product metafields/ })).toHaveCount(0);
    await page.getByRole("tab", { name: "Content types" }).click();
    const table = page.getByRole("region", { name: "Content types" }).getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Definition name", "Entries"]);
    await expect(page.getByRole("link", { name: "Add definition" })).toHaveAttribute("href", "/settings/custom-data/metaobjects/new");
    // The old sub-page leads here.
    await page.goto("/settings/custom-data/metaobjects");
    await expect(page).toHaveURL(/\/settings\/custom-data$/);
  });

  test("Metafield owner list: Definition name, Type, Used in, pin", async ({ page }) => {
    await page.goto("/settings/custom-data/metafields/products");
    await expect(page.getByRole("main").getByRole("link", { name: "Custom fields", exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader")).toHaveText(["Definition name", "Type", "Used in", "Pin"]);
    const first = page.locator("tbody tr").first();
    await expect(first).toContainText(/\d+ products?/);
    // The namespace and key are on the detail page, not in the list.
    await expect(page.locator("tbody")).not.toContainText(/\w+\.\w+_?\w*\b.*specs\./);
  });

  test("Customer privacy: policy status row, two honest rows, and the marketing row", async ({ page }) => {
    await page.goto("/settings/customer-privacy");
    await expect(page.getByRole("heading", { name: "Customer privacy", level: 1 })).toBeVisible();
    const row = page.getByRole("link", { name: /Privacy policy/ });
    await expect(row).toContainText(/Published|Not published/);
    await expect(row).toHaveAttribute("href", "/settings/policies#policy-privacy_policy");
    await expect(page.getByText("Cookie banner")).toBeVisible();
    await expect(page.getByText("Data sharing opt-out page")).toBeVisible();
    await expect(page.getByRole("link", { name: /^Customer data requests/ })).toHaveAttribute("href", "/customers");
    await expect(page.getByRole("switch", { name: "Show email marketing sign-up checkbox at checkout" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Edit label and preselected regions" })).toHaveAttribute("href", "/settings/checkout");
    await row.click();
    await expect(page.getByRole("dialog", { name: "Written policies" })).toBeVisible();
    await expect(page.getByRole("dialog").getByText("Privacy policy", { exact: true })).toBeVisible();
  });

  test("Policy edits wait for Save, revert on Cancel and survive reload after Save", async ({ page }) => {
    await page.goto("/settings/policies");
    const rows = page.getByRole("list", { name: "Written policies" }).getByRole("listitem");
    await expect(rows).toHaveCount(8);
    const labels = await rows.evaluateAll((els) => els.map((e) => (e.querySelector("span span") as HTMLElement | null)?.innerText.trim() ?? ""));
    expect(labels).toEqual(["Refund policy", "Privacy policy", "Terms of service", "Shipping policy", "Contact information", "Legal notice", "Purchase options cancellation policy", "Terms of sale"]);
    await expect(page.getByText("Linked in the store footer and at checkout")).toBeVisible();
    await expect(page.locator("textarea")).toHaveCount(0);

    const open = async () => {
      await page.getByRole("link", { name: /^Shipping policy/ }).click();
      const editor = page.getByRole("dialog", { name: "Written policies" });
      await editor.getByRole("button", { name: "Formatting" }).click();
      await editor.getByRole("button", { name: "Show HTML" }).click();
      return editor;
    };
    let dialog = await open();
    const box = dialog.getByRole("textbox", { name: "Shipping policy text HTML" });
    const before = await box.inputValue();
    const next = before.includes("2 days") ? "<p>Ships in 3 days.</p>" : "<p>Ships in 2 days.</p>";
    await box.fill(next);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(box).toHaveValue(before);
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await dialog.getByRole("link", { name: "Cancel" }).click();
    dialog = await open();
    await expect(box).toHaveValue(before);
    await box.fill(next);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(saved(page)).toBeVisible();
    await dialog.getByRole("link", { name: "Cancel" }).click();
    await expect(page.getByRole("link", { name: /^Shipping policy/ })).toContainText("Published");
    await page.reload();
    dialog = await open();
    await expect(box).toHaveValue(next);
  });
});
