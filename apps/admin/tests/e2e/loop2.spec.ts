// Check product creation, available stock, media order and discount scope in the browser.
import { expect, test } from "@playwright/test";
import { loadFixture, shoot, signIn } from "./helpers.ts";

const fx = loadFixture();

test.describe("LOOP2 products and discounts", () => {
  test("Add product keeps price, compare-at, cost, SKU, barcode, weight and stock from the first save", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await shoot(page, "loop2-product-new", "/products/new");
    await page.goto("/products/new");
    const main = page.getByRole("main");
    await main.getByLabel("Title", { exact: true }).fill("Loop2 Mug");
    await main.getByLabel(/^Price for/).fill("19.99");
    await main.getByLabel(/^Compare-at price for/).fill("24.99");
    await main.getByLabel(/^Cost per item for/).fill("8.00");
    await main.getByLabel(/^SKU for/).fill("LOOP2-MUG");
    await main.getByLabel(/^Barcode for/).fill("0123456789012");
    await main.getByLabel(/^Shipping weight for/).fill("350");
    await main.getByLabel(/^Quantity at Warehouse/).fill("12");
    await main.getByRole("button", { name: "Create product" }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(main.getByLabel(/^Price for/)).toHaveValue("19.99");
    await expect(main.getByLabel(/^Compare-at price for/)).toHaveValue("24.99");
    await expect(main.getByLabel(/^Cost per item for/)).toHaveValue("8.00");
    await expect(main.getByLabel(/^SKU for/)).toHaveValue("LOOP2-MUG");
    await expect(main.getByLabel(/^Barcode for/)).toHaveValue("0123456789012");
    await expect(main.getByLabel(/^Available at Warehouse for/)).toHaveValue("12");
    await shoot(page, "loop2-product-saved", page.url());

    // The list says "12 in stock".
    await page.goto("/products");
    await expect(main.getByRole("row", { name: /Loop2 Mug/ })).toContainText("12 in stock");
  });

  test("Add product with options sends every variant's price and stock", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    const main = page.getByRole("main");
    await main.getByLabel("Title", { exact: true }).fill("Loop2 Tee");
    await main.getByLabel(/^Price for/).fill("30.00");
    await main.getByRole("button", { name: "Add options like size or color" }).click();
    await main.getByLabel(/^Add value for/).fill("S, M");
    await main.getByRole("button", { name: "Add", exact: true }).click();
    await expect(main.getByTestId("variant-grid")).toContainText("S");
    await main.getByLabel("Grid price for M").fill("32.00");
    await main.getByRole("button", { name: "M", exact: true }).click();
    await main.getByLabel(/^Quantity at Warehouse for M/).fill("4");
    await main.getByRole("button", { name: "Create product" }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(main.getByLabel("Grid price for S")).toHaveValue("30.00");
    await expect(main.getByLabel("Grid price for M")).toHaveValue("32.00");
    await expect(main.getByLabel("Grid available for M")).toHaveValue("4");
  });

  test("media: add by URL, caption, reorder, remove", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    const main = page.getByRole("main");
    await main.getByLabel("Title", { exact: true }).fill("Loop2 Lamp");
    await main.getByRole("button", { name: "Add from URL" }).click();
    for (const n of [1, 2]) {
      if (n === 2) await main.getByRole("button", { name: "Add from URL" }).click();
      await main.getByLabel("Image URL").fill(`https://cdn.example.com/lamp-${n}.png`);
      await main.getByRole("button", { name: "Add", exact: true }).click();
    }
    await main.getByLabel("Alt text for image 2").fill("Side view");
    await main.getByRole("button", { name: "Move image 2 earlier" }).click();
    await main.getByRole("button", { name: "Create product" }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(main.getByTestId("media-tile")).toHaveCount(2);
    await expect(main.getByLabel("Alt text for image 1")).toHaveValue("Side view");
    await main.getByRole("button", { name: "Remove image 1" }).click();
    await expect(main.getByTestId("media-tile")).toHaveCount(1);
  });

  test("an upload the server cannot keep says why", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    const main = page.getByRole("main");
    await page.route("**/api/admin/media/upload", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Media storage is not configured on this server: it has no writable disk. Set BLOB_READ_WRITE_TOKEN (Vercel Blob), or add the image by URL." }) }));
    await main.getByLabel("Upload product media").setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
    await expect(main.getByTestId("detail-layout").getByRole("alert")).toContainText("BLOB_READ_WRITE_TOKEN");
  });

  test("discounts: amount off specific products with a minimum, a customer limit, dates and combinations", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await shoot(page, "loop2-discount-product", "/discounts/new?type=product");
    await page.goto("/discounts/new?type=product");
    const main = page.getByRole("main");
    await main.locator("#disc-code").fill("LOOP2TEE");
    await main.getByLabel("Discount value").fill("15");
    await main.getByLabel("Search products").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await main.getByText("Minimum quantity of items").click();
    await main.getByLabel("Minimum quantity", { exact: true }).fill("2");
    await main.getByText("Limit number of times this discount can be used in total").click();
    await main.getByLabel("Total uses").fill("5");
    await main.getByText("Limit to one use per customer").click();
    await main.getByText("Order discounts").click();
    await main.getByText("Set end date").click();
    await main.getByLabel("End date and time").fill("2031-01-31T12:00");
    await expect(main.getByTestId("discount-summary")).toContainText("Minimum purchase of 2 items");
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: "LOOP2TEE" })).toBeVisible();
    await expect(main.getByTestId("picker-products")).toContainText("Heavyweight Cotton Tee");
    await expect(main.getByLabel("Minimum quantity", { exact: true })).toHaveValue("2");
    await expect(main.getByLabel("Total uses")).toHaveValue("5");
    await expect(main.getByLabel("End date and time")).toHaveValue("2031-01-31T12:00");
    await shoot(page, "loop2-discount-saved", page.url());
  });

  test("discounts: free shipping for selected countries with a rate cap, buy X get Y, amount off order", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/discounts/new?type=shipping");
    await main.locator("#disc-code").fill("LOOP2SHIP");
    await main.getByText("Selected countries").click();
    await main.getByLabel("Country codes").fill("ca, us");
    await main.getByText("Exclude shipping rates over a certain amount").click();
    await main.getByLabel("Maximum shipping rate").fill("20");
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(main.getByLabel("Country codes")).toHaveValue("CA, US");
    await expect(main.getByLabel("Maximum shipping rate")).toHaveValue("20.00");

    await page.goto("/discounts/new?type=bxgy");
    await main.locator("#disc-code").fill("LOOP2B2G1");
    await main.getByLabel("Buy quantity").fill("2");
    await main.getByLabel("Search products to buy").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await main.getByLabel("Search products to get").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(main.getByLabel("Buy quantity")).toHaveValue("2");

    await page.goto("/discounts/new?type=order");
    await main.locator("#disc-code").fill("LOOP2ORDER");
    await main.getByLabel("Discount value").fill("10");
    await main.getByText("Minimum purchase amount").click();
    await main.getByLabel("Minimum amount").fill("50");
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(main.getByLabel("Minimum amount")).toHaveValue("50.00");
  });
});
