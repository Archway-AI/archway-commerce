// General, Notifications (sender email) and Markets (currency formatting) save through the one save bar, keep the value after a
// reload, and Discard puts the value back. Each test flips to a value computed from the current one, so it passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { cancelCurrencyFormats, openCurrencyFormats, loadFixture, signIn } from "./helpers.ts";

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

  test("General lists contact details and defaults before order settings and keeps metafields under More", async ({ page }) => {
    await page.goto("/settings/general");
    const titles = page.locator("main section [data-slot=card-title]");
    await expect(titles).toHaveText(["Store contact details", "Store address", "Store defaults", "Order processing"]);
    await page.locator("summary").filter({ hasText: /^More$/ }).click();
    await expect(page.getByRole("link", { name: "Metafields", exact: true })).toHaveAttribute("href", "/settings/custom-data/metafields/shop");
  });

  test("General keeps address changes local until Save and restores the saved city on Discard", async ({ page }) => {
    await page.goto("/settings/general");
    const field = page.getByLabel("City", { exact: true });
    const before = await field.inputValue();
    const city = before === "Ottawa" ? "Halifax" : "Ottawa";
    await expect(page.getByLabel("Order number prefix")).toBeVisible();
    await field.fill(city);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(field).toHaveValue(before);
    await expect(bar(page)).toHaveCount(0);
    await field.fill(city);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(field).toHaveValue(city);
  });

  test("General: unit system round trip", async ({ page }) => {
    await page.goto("/settings/general");
    const unit = page.getByLabel("Unit system");
    const before = await unit.innerText();
    const next = before.includes("Metric") ? "Imperial" : "Metric";
    const change = async () => {
      await unit.click();
      await page.getByRole("option", { name: next }).click();
    };
    await change();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(unit).toHaveText(before);
    await change();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(unit).toHaveText(next);
  });

  test("Notifications saves the sender name and shows customer notifications and webhooks", async ({ page }) => {
    await page.goto("/settings/notifications");
    await expect(page.getByRole("tab", { name: "Customer emails", selected: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Webhooks" })).toHaveAttribute("href", "/settings/notifications/webhooks");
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
    const dialog = await openCurrencyFormats(page);
    const format = dialog.getByLabel("With currency", { exact: true });
    const before = await format.inputValue();
    const next = before === "${{amount}} USD" ? "${{amount}} US" : "${{amount}} USD";
    await format.fill(next);
    await cancelCurrencyFormats(page);
    await openCurrencyFormats(page);
    await expect(format).toHaveValue(before);
    await format.fill(next);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(format).toHaveValue(next);
  });
});
