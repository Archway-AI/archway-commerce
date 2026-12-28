import { expect, test } from "@playwright/test";
import { freshPaidOrder, loadFixture, shoot, signIn } from "./helpers.ts";

// DEMOFIX: two things a merchant sees first on the demo, proven in a browser against the real engine.
// The fixture's orders come from the default checkout path (a Stripe checkout.session.completed webhook), so their address is Stripe's nested shape.

test.describe("DEMOFIX", () => {
  test("an order made by the checkout shows its whole shipping and billing address, not only a name", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${fx.plainOrder.id}`);
    // Shipping has a state; the fixture's billing address (Stripe's customer_details) has none.
    const shipping = page.getByRole("complementary", { name: "Details" }).getByTestId("order-shipping-address");
    await expect(shipping.getByText("Ship to", { exact: true })).toBeVisible();
    await expect(shipping.locator("address")).toHaveText("Ada Lovelace, 1 Main St, Toronto, ON M5V 1A1, Canada");
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Billing address" }).click();
    const billing = page.locator("#billing-address");
    await expect(billing.getByRole("heading", { name: "Billing address" })).toBeVisible();
    for (const line of ["Ada Lovelace", "1 Main St", "Toronto, M5V 1A1", "Canada"]) {
      await expect(billing.locator("address").getByText(line, { exact: true })).toBeVisible();
    }
    await shoot(page, "demofix-order-address", `/orders/${fx.plainOrder.id}`);
  });

  test("the products list adds up what can be sold: on hand minus committed", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    // An unshipped order of the test's own commits 2 of the first variant: the shared #1001 may already be fulfilled (adminfix1.spec fulfils it).
    await freshPaidOrder(request, fx, 2, "A");

    // The Inventory page is the engine's own account of stock.
    await page.goto("/inventory");
    await expect(page.getByRole("columnheader", { name: "Ready to sell" })).toBeVisible();
    const headers = await page.getByRole("columnheader").allInnerTexts();
    const stockOf = async (sku: string) => {
      const row = page.getByRole("row").filter({ hasText: sku });
      await expect(row).toBeVisible();
      const c = (await row.getByRole("cell").allInnerTexts()).map((x) => x.trim());
      const count = (label: string) => {
        const value = c[headers.indexOf(label)];
        expect(value).toMatch(/^\d+$/);
        return Number(value);
      };
      return { committed: count("For orders"), available: count("Ready to sell"), onHand: count("In stock") };
    };
    const a = await stockOf("TEE-S-BLK");
    const b = await stockOf("TEE-L-BLK");
    expect(a.committed).toBeGreaterThan(0);
    expect(a.available).toBeLessThan(a.onHand);

    await page.goto("/products");
    await expect(page.getByText(`${a.available + b.available} ready to sell`)).toBeVisible();
    await expect(page.getByText(`${a.onHand + b.onHand} ready to sell`)).toHaveCount(0);
    await shoot(page, "demofix-products", "/products");

    // The editor's grid labels the typed count On hand and shows Available beside it.
    await page.goto(`/products/${fx.productId}`);
    const grid = page.getByTestId("variant-grid");
    await expect(grid.getByRole("columnheader", { name: "In stock" })).toBeVisible();
    await expect(grid.getByRole("columnheader", { name: "Ready to sell" })).toBeVisible();
    await shoot(page, "demofix-product-editor", `/products/${fx.productId}`);
  });
});
