// A real order placed at checkout, read in the production-built admin against the real engine and Postgres.
// The customer's address, a fulfilment on the timeline, the choice to email the customer, and the stock that is left to sell.
import { expect, test } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

test.describe("Admin on an order placed at checkout", () => {
  test("Available is on hand less what the unshipped order committed", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${fx.productId}`);
    // The seeded shop holds 25 of variant A (Small) on hand at Warehouse; order #1001 (two of A, paid, not shipped) commits two.
    const main = page.getByRole("main");
    const locationInventory = main
      .getByTestId("variant-location-inventory")
      .filter({ has: page.getByLabel("On hand at Warehouse for Small") });
    await expect(locationInventory.getByLabel("On hand at Warehouse for Small")).toHaveValue("25");
    await expect(locationInventory.getByLabel("Available at Warehouse for Small")).toHaveValue("23");
    await expect(locationInventory.locator("tbody tr", { hasText: "Warehouse" }).locator("td").nth(2)).toHaveText("2");
  });

  test("the address card shows the customer's address, not only the name", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${fx.plainOrder.number}`);
    const shipping = page.locator("address").first();
    await expect(shipping).toContainText("Ada Lovelace");
    await expect(shipping).toContainText("1 Main St");
    await expect(shipping).toContainText(/Toronto, ON M5V 1A1/);
    await expect(shipping).toContainText("Canada");
  });

  test("the Fulfill dialog offers the customer notice, on by default; fulfilling shows a shipment with its tracking and the notice that was asked for", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${fx.plainOrder.number}`);
    await page.getByRole("link", { name: "Mark as fulfilled" }).click();
    const dialog = page.getByRole("dialog", { name: /Fulfill items/ });
    const notify = dialog.getByLabel("Send shipment details to your customer now");
    await expect(notify).toBeChecked();
    await dialog.getByLabel("Tracking number").fill("1Z999AA10123456784");
    await dialog.getByLabel("Shipping carrier").fill("UPS");
    await dialog.getByRole("button", { name: "Fulfill items" }).click();
    // Every unit shipped, so the order has nothing left to fulfil and the page refreshes without the dialog: the shipment's own card is what shows it was recorded.
    const card = page.getByTestId("fulfillment-card").first();
    await expect(card).toBeVisible();
    await page.reload();
    await expect(card).toContainText("1Z999AA10123456784");
    await expect(card).toContainText("UPS");
    await expect(card.getByTestId("fulfillment-notice")).toHaveText("Shipment email requested");
    const timeline = page.getByRole("region", { name: "Timeline" });
    await expect(timeline).toContainText(/Fulfilled #\d+-F1/);
    await expect(timeline).toContainText("UPS 1Z999AA10123456784");
  });
});
