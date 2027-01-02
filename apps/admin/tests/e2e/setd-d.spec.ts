// Notifications (staff recipients, webhooks), Metafields and metaobjects, Customer privacy and Policies.
// Each test flips to a value computed from the current one, so it passes when run again against the shared database.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByRole("main").getByText("Saved", { exact: true });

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
    await expect(page.getByRole("region", { name: "Sender email" }).getByRole("link", { name: /Email delivery/ })).toHaveAttribute("href", "/settings/archway/email");
    const links = page.locator("main").getByRole("link", { name: /^(Customer notifications|Staff notifications|Webhooks)/ });
    await expect(links).toHaveCount(3);
    await expect(links.nth(0)).toHaveAttribute("href", "/settings/notifications/customer");
    await expect(links.nth(1)).toHaveAttribute("href", "/settings/notifications/staff");
    await expect(links.nth(2)).toHaveAttribute("href", "/settings/notifications/webhooks");
  });

  test("Customer notifications: lists what is sent, with no controls that save nothing", async ({ page }) => {
    await page.goto("/settings/notifications/customer");
    await expect(page.getByRole("heading", { name: "Customer notifications", level: 1 })).toBeVisible();
    for (const name of ["Order confirmation", "Draft order invoice", "Shipping confirmation", "Order canceled", "Order refund", "Return received", "New gift card", "Abandoned checkout"]) {
      await expect(page.getByRole("main").getByText(name, { exact: true })).toBeVisible();
    }
    await expect(page.locator("main").getByRole("switch")).toHaveCount(0);
    await expect(page.getByRole("banner").getByRole("link", { name: "Notifications", exact: true })).toHaveAttribute("href", "/settings/notifications");
  });

  test("Staff notifications: add a recipient, see it kept after reload, remove it from the row menu", async ({ page }) => {
    await page.goto("/settings/notifications/staff");
    await expect(page.getByRole("heading", { name: "Staff notifications", level: 1 })).toBeVisible();
    await expect(page.getByRole("main").getByText("New order", { exact: true })).toBeVisible();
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
    await expect(page.getByRole("heading", { name: "Webhooks", level: 1 })).toBeVisible();
    await expect(page.getByRole("banner").getByRole("link", { name: "Notifications", exact: true })).toHaveAttribute("href", "/settings/notifications");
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
    await page.getByRole("button", { name: "Create webhook" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Create webhook" });
    const eventBox = dialog.getByRole("combobox", { name: "Event" });
    await eventBox.fill("pages/create");
    await dialog.getByRole("option", { name: /^pages\/create\b/ }).click();
    await dialog.getByLabel("URL").fill(url);
    await dialog.getByRole("button", { name: "Create webhook" }).click();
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

    // The signing secret card follows the list.
    const cards = page.locator("section:not(nav section) h2");
    await expect(cards).toHaveText([/^Webhooks \(\d+\)$/, "Signing secret"]);
    await expect(page.getByTestId("signing-secret-value")).not.toContainText(/whsec_[A-Za-z0-9_-]{10}/);
    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(page.getByTestId("signing-secret-value")).toContainText(/^whsec_[A-Za-z0-9_-]{20,}$/);
    await expect(page.getByRole("region", { name: "Signing secret" }).getByRole("link", { name: "API and MCP access" })).toHaveAttribute("href", "/settings/archway/api-access");
    await page.getByRole("button", { name: "Hide" }).click();

    await row.getByRole("button", { name: /More actions for/ }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete webhook" }).click();
    await expect(page.getByText(/webhook was deleted/)).toBeVisible();
  });

  test("The Metafields and metaobjects page shows plural owner names in order and the metaobject table", async ({ page }) => {
    await page.goto("/settings/custom-data");
    await expect(page.getByRole("heading", { name: "Metafields and metaobjects", level: 1 })).toBeVisible();
    const owners = page.getByRole("list", { name: "Metafield definitions" }).getByRole("link");
    await expect(owners).toHaveCount(9);
    const names = await owners.evaluateAll((els) => els.map((e) => (e.querySelector("span span") as HTMLElement | null)?.innerText.trim() ?? ""));
    expect(names).toEqual(["Products", "Variants", "Collections", "Customers", "Locations", "Pages", "Blogs", "Blog posts", "Shop"]);
    await expect(page.getByRole("link", { name: /Product metafields/ })).toHaveCount(0);
    const table = page.getByRole("region", { name: "Metaobject definitions" }).getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText(["Definition name", "Entries"]);
    await expect(page.getByRole("link", { name: "Add definition" })).toHaveAttribute("href", "/settings/custom-data/metaobjects/new");
    // The old sub-page leads here.
    await page.goto("/settings/custom-data/metaobjects");
    await expect(page).toHaveURL(/\/settings\/custom-data$/);
  });

  test("Metafield owner list: Definition name, Type, Used in, pin", async ({ page }) => {
    await page.goto("/settings/custom-data/metafields/products");
    await expect(page.getByRole("banner").getByRole("link", { name: "Metafields and metaobjects", exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader")).toHaveText(["Definition name", "Type", "Used in", "Pin"]);
    const first = page.locator("tbody tr").first();
    await expect(first).toContainText(/\d+ products?/);
    // The namespace and key are on the detail page, not in the list.
    await expect(page.locator("tbody")).not.toContainText(/\w+\.\w+_?\w*\b.*specs\./);
  });

  test("Customer privacy: policy status row, cookie banner, opt-out page and marketing settings", async ({ page }) => {
    await page.goto("/settings/customer-privacy");
    await expect(page.getByRole("heading", { name: "Customer privacy", level: 1 })).toBeVisible();
    const summary = page.getByRole("region", { name: "Privacy settings", exact: true });
    const row = summary.getByRole("link", { name: /Privacy policy/ });
    await expect(row).toContainText(/Published|No policy set/);
    await expect(row).toHaveAttribute("href", "/settings/policies#policy-privacy_policy");
    await expect(summary.getByRole("link", { name: /Customer data requests/ })).toHaveAttribute("href", "/customers");
    await expect(summary.getByRole("link", { name: /Cookie banner/ })).toHaveAttribute("href", "#cookie-banner");
    await expect(summary.getByRole("link", { name: /Data sharing opt-out page/ })).toHaveAttribute("href", "#data-sharing-opt-out");
    await expect(page.getByRole("region", { name: "Cookie banner", exact: true }).getByRole("switch", { name: "Show cookie banner on storefront" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Data sharing opt-out page", exact: true }).getByRole("switch", { name: "Enable data sharing opt-out page" })).toBeVisible();
    const marketing = page.getByRole("region", { name: "Marketing settings", exact: true });
    await expect(marketing.getByRole("switch", { name: "Show email marketing sign-up checkbox at checkout" })).toBeVisible();
    await expect(marketing.getByRole("link", { name: "Edit checkout checkbox label and preselected regions" })).toHaveAttribute("href", "/settings/checkout");
    await row.click();
    await expect(page).toHaveURL(/\/settings\/policies\/privacy_policy$/);
    await expect(page.getByRole("heading", { name: "Privacy policy", level: 1 })).toBeVisible();
  });

  test("Policy edits wait for Save, revert on Discard and survive reload after Save", async ({ page }) => {
    await page.goto("/settings/policies");
    const rows = page.getByRole("list", { name: "Written policies" }).getByRole("listitem");
    await expect(rows).toHaveCount(8);
    const labels = await rows.evaluateAll((els) => els.map((e) => (e.querySelector("span span") as HTMLElement | null)?.innerText.trim() ?? ""));
    expect(labels).toEqual(["Return and refund policy", "Privacy policy", "Terms of service", "Shipping policy", "Contact information", "Legal notice", "Purchase options cancellation policy", "Terms of sale"]);
    await expect(page.getByRole("main").getByText("Select a policy to edit and publish it directly to your online store footer and checkout.")).toBeVisible();
    await expect(page.locator("textarea")).toHaveCount(0);

    const main = page.getByRole("main");
    const htmlBox = async () => {
      const toggle = main.getByRole("button", { name: /^Show (HTML|rich editor)$/ });
      await expect(toggle).toBeVisible();
      const showHtml = main.getByRole("button", { name: "Show HTML" });
      if (await showHtml.isVisible()) await showHtml.click();
      return main.getByRole("textbox", { name: "Shipping policy text HTML" });
    };

    await page.getByRole("link", { name: /^Shipping policy/ }).click();
    await expect(page).toHaveURL(/\/settings\/policies\/shipping_policy$/);
    await expect(page.getByRole("heading", { name: "Shipping policy", level: 1 })).toBeVisible();
    const box = await htmlBox();
    const before = await box.inputValue();
    const next = before.includes("2 days") ? "<p>Ships in 3 days.</p>" : "<p>Ships in 2 days.</p>";

    // Cancel reverts an unsaved edit and clears the save bar.
    await box.fill(next);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(bar(page)).toHaveCount(0);
    await expect(await htmlBox()).toHaveValue(before);

    // Discard in the save bar reverts the edit too.
    await (await htmlBox()).fill(next);
    await expect(bar(page)).toBeVisible();
    await bar(page).getByRole("button", { name: "Discard", exact: true }).click();
    await expect(bar(page)).toHaveCount(0);
    await expect(await htmlBox()).toHaveValue(before);

    // Save persists across reload and shows Published on the editor and list.
    await (await htmlBox()).fill(next);
    await bar(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await expect(page.getByTestId("policy-publish-status")).toHaveText("Published");
    await page.reload();
    await expect(await htmlBox()).toHaveValue(next);
    await page.goto("/settings/policies");
    await expect(page.getByRole("link", { name: /^Shipping policy/ })).toContainText("Published");
  });
});
