// General, Notifications (sender email) and Markets (currency formatting) save through the one save bar, keep the value after a
// reload, and Discard puts the value back. Each test flips to a value computed from the current one, so it passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });

test.describe("General, Notifications and Markets", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("General lists contact details and defaults before order settings and store assets", async ({ page }) => {
    await page.goto("/settings/general");
    const titles = page.locator("section:not(nav section) > div h2");
    await expect(titles).toHaveText(["Store contact details", "Store defaults", "Order ID format", "Order processing", "Store assets"]);
  });

  test("General: the address editor's Done waits for the save bar; Discard restores; Save keeps it after reload", async ({ page }) => {
    await page.goto("/settings/general");
    const contact = page.getByRole("region", { name: "Store contact details" });
    const city = (await contact.innerText()).includes("Ottawa") ? "Halifax" : "Ottawa";
    const openAddress = async () => {
      await contact.getByRole("button", { name: /Store address/ }).click();
      return page.getByRole("dialog", { name: "Edit address" });
    };
    let dialog = await openAddress();
    await dialog.getByLabel("City").fill(city);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(bar(page)).toHaveCount(0);
    await expect(contact).not.toContainText(city);

    dialog = await openAddress();
    await dialog.getByLabel("City").fill(city);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(bar(page)).toBeVisible();
    await expect(contact).toContainText(city);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(contact).not.toContainText(city);

    dialog = await openAddress();
    await dialog.getByLabel("City").fill(city);
    await dialog.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(contact).toContainText(city);
  });

  test("General: unit system round trip", async ({ page }) => {
    await page.goto("/settings/general");
    const unit = page.getByLabel("Unit system");
    const before = await unit.inputValue();
    const next = before === "METRIC_SYSTEM" ? "IMPERIAL_SYSTEM" : "METRIC_SYSTEM";
    await unit.selectOption(next);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(unit).toHaveValue(before);
    await unit.selectOption(next);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Unit system")).toHaveValue(next);
  });

  test("Notifications saves the sender name and shows customer notifications and webhooks", async ({ page }) => {
    await page.goto("/settings/notifications");
    await expect(page.getByText("Customer notifications")).toBeVisible();
    await expect(page.getByRole("link", { name: /Webhooks/ })).toHaveAttribute("href", "/settings/notifications/webhooks");
    const name = page.getByLabel("Sender name");
    const before = await name.inputValue();
    const next = before === "Archway Goods" ? "Archway Goods Shop" : "Archway Goods";
    await name.fill(next);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(name).toHaveValue(before);
    await name.fill(next);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Sender name")).toHaveValue(next);
  });

  test("Markets: currency formatting round trip", async ({ page }) => {
    await page.goto("/markets");
    const format = page.getByLabel("HTML with currency");
    const before = await format.inputValue();
    const next = before === "${{amount}} USD" ? "${{amount}} US" : "${{amount}} USD";
    await format.fill(next);
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(format).toHaveValue(before);
    await format.fill(next);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("HTML with currency")).toHaveValue(next);
  });
});
