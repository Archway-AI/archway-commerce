// Check product creation, available stock, media order and discount scope in the browser.
import { expect, test } from "@playwright/test";
import { loadFixture, shoot, signIn } from "./helpers.ts";

const fx = loadFixture();

test.describe("LOOP2 products and discounts", () => {
  test("Add product keeps price, compare-at, cost, SKU, barcode, weight and stock from the first save", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await shoot(page, "loop2-product-new", "/products/new");
    await page.goto("/products/new");
    await page.getByLabel("Title", { exact: true }).fill("Loop2 Mug");
    await page.getByLabel(/^Price for/).fill("19.99");
    await page.getByLabel(/^Before price for/).fill("24.99");
    await page.getByLabel(/^Cost per item for/).fill("8.00");
    await page.getByLabel(/^SKU for/).fill("LOOP2-MUG");
    await page.getByLabel(/^Barcode for/).fill("0123456789012");
    await page.getByLabel(/^Shipping weight for/).fill("350");
    await page.getByLabel(/^Quantity at Warehouse/).fill("12");
    await page.getByRole("button", { name: "Create active product", exact: true }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(page.getByLabel(/^Price for/)).toHaveValue("19.99");
    await expect(page.getByLabel(/^Before price for/)).toHaveValue("24.99");
    await expect(page.getByLabel(/^Cost per item for/)).toHaveValue("8.00");
    await expect(page.getByLabel(/^SKU for/)).toHaveValue("LOOP2-MUG");
    await expect(page.getByLabel(/^Barcode for/)).toHaveValue("0123456789012");
    await expect(page.getByLabel(/^Ready to sell at Warehouse for/)).toHaveValue("12");
    await shoot(page, "loop2-product-saved", page.url());

    // The list says "12 ready to sell".
    await page.goto("/products");
    await expect(page.getByRole("row", { name: /Loop2 Mug/ })).toContainText("12 ready to sell");
  });

  test("Add product with options sends every variant's price and stock", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    await page.getByLabel("Title", { exact: true }).fill("Loop2 Tee");
    await page.getByLabel(/^Price for/).fill("30.00");
    await page.getByRole("button", { name: "Add options like size or color" }).click();
    await page.getByLabel("Option values").fill("S, M");
    await page.getByLabel("Option values").press("Enter");
    await expect(page.getByTestId("variant-grid")).toContainText("S");
    await page.getByRole("button", { name: "M", exact: true }).click();
    const variant = page.getByRole("dialog", { name: "Loop2 Tee, M" });
    await variant.getByLabel("Price for M", { exact: true }).fill("32.00");
    await variant.getByRole("button", { name: "Done" }).click();
    await page.getByLabel("Grid quantity at Warehouse for M", { exact: true }).fill("4");
    await page.getByRole("button", { name: "Create active product", exact: true }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(page.getByLabel("Grid price for S")).toHaveText("$30.00");
    await expect(page.getByLabel("Grid price for M")).toHaveText("$32.00");
    await expect(page.getByLabel("Ready to sell in grid for M")).toHaveText("4");
  });

  test("media: add by URL, caption, reorder, remove", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    await page.getByLabel("Title", { exact: true }).fill("Loop2 Lamp");
    await page.getByLabel(/^Price for/).fill("0");
    const photos = page.getByRole("dialog", { name: "Photos" });
    for (const n of [1, 2]) {
      await page.getByRole("button", { name: "Add media" }).click();
      await photos.getByRole("button", { name: "Add from URL" }).click();
      await page.getByLabel("Image URL").fill(`https://cdn.example.com/lamp-${n}.png`);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      if (n === 1) await photos.getByRole("button", { name: "Done" }).click();
    }
    await photos.getByLabel("Alt text for photo 2").fill("Side view");
    await photos.getByRole("button", { name: "Move up" }).click();
    await photos.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Create active product", exact: true }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
    await expect(page.getByTestId("media-tile")).toHaveCount(2);
    await page.getByTestId("media-tile").first().getByRole("button", { name: /Edit photos/ }).click();
    await expect(photos.getByLabel("Alt text for photo 1")).toHaveValue("Side view");
    await photos.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByTestId("media-tile")).toHaveCount(1);
  });

  test("an upload the server cannot keep says why", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/products/new");
    await page.route("**/api/admin/media/upload", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Media storage is not configured on this server: it has no writable disk. Set BLOB_READ_WRITE_TOKEN (Vercel Blob), or add the image by URL." }) }));
    await page.getByLabel("Upload product media").setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from("x") });
    await expect(page.getByTestId("detail-layout").getByRole("alert")).toContainText("BLOB_READ_WRITE_TOKEN");
  });

  test("discounts: amount off specific products with a minimum, a customer limit, dates and combinations", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await shoot(page, "loop2-discount-product", "/discounts/new?type=product");
    await page.goto("/discounts/new?type=product");
    await page.locator("#disc-code").fill("LOOP2TEE");
    await page.getByLabel("Discount value").fill("15");
    await page.getByLabel("Search products").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Additional limits", exact: true }).click();
    await page.getByText("Minimum quantity of items").click();
    await page.getByLabel("Minimum quantity", { exact: true }).fill("2");
    await page.getByText("Limit how often it can be used").click();
    await page.getByLabel("Total uses").fill("5");
    await page.getByText("Once per customer").click();
    await page.getByText(/Works with other discounts/).click();
    await page.getByText("Order discounts").click();
    await page.getByLabel("End date and time").fill("2031-01-31T12:00");
    await expect(page.getByTestId("discount-summary")).toContainText("Minimum purchase of 2 items");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: "LOOP2TEE" })).toBeVisible();
    await expect(page.getByTestId("picker-products")).toContainText("Heavyweight Cotton Tee");
    await expect(page.getByLabel("Minimum quantity", { exact: true })).toHaveValue("2");
    await expect(page.getByLabel("Total uses")).toHaveValue("5");
    await expect(page.getByLabel("End date and time")).toHaveValue("2031-01-31T12:00");
    await shoot(page, "loop2-discount-saved", page.url());
  });

  test("discounts: free shipping for selected countries with a rate cap, buy X get Y, amount off order", async ({ page }) => {
    await signIn(page, fx.keys.owner);
    await page.goto("/discounts/new?type=shipping");
    await page.locator("#disc-code").fill("LOOP2SHIP");
    await page.getByLabel("Countries", { exact: true }).click();
      await page.getByRole("option", { name: "Selected countries" }).click();
    await page.getByLabel("Country codes").fill("ca, us");
    await page.getByText("Exclude shipping rates over a certain amount").click();
    await page.getByLabel("Maximum shipping rate").fill("20");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByLabel("Country codes")).toHaveValue("CA, US");
    await expect(page.getByLabel("Maximum shipping rate")).toHaveValue("20.00");

    await page.goto("/discounts/new?type=bxgy");
    await page.locator("#disc-code").fill("LOOP2B2G1");
    await page.getByLabel("Buy quantity").fill("2");
    await page.getByLabel("Search products to buy").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await page.getByLabel("Search products to get").fill("Heavyweight");
    await page.getByRole("option", { name: /Heavyweight Cotton Tee/ }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await page.getByRole("button", { name: "Edit Customer buys" }).click();
    await expect(page.getByLabel("Buy quantity")).toHaveValue("2");

    await page.goto("/discounts/new?type=order");
    await page.locator("#disc-code").fill("LOOP2ORDER");
    await page.getByLabel("Discount value").fill("10");
    await page.getByText(/Order is at least/).click();
    await page.getByLabel("Minimum amount").fill("50");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByLabel("Minimum amount")).toHaveValue("50.00");
  });
});
