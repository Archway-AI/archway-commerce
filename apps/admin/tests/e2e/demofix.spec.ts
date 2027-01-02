import { expect, test } from "@playwright/test";
import { freshPaidOrder, loadFixture, shoot, signIn } from "./helpers.ts";

// DEMOFIX: two things a merchant sees first on the demo, proven in a browser against the real engine.
// The fixture's orders come from the default checkout path (a Stripe checkout.session.completed webhook), so their address is Stripe's nested shape.

test.describe("DEMOFIX", () => {
  test("an order made by the checkout shows its whole shipping and billing address, not only a name", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${fx.plainOrder.id}`);
    const main = page.getByRole("main");
    // Shipping has a state; the fixture's billing address (Stripe's customer_details) has none.
    for (const [title, region] of [["Shipping address", "Toronto, ON M5V 1A1"], ["Billing address", "Toronto, M5V 1A1"]] as const) {
      const card = main.getByText(title, { exact: true }).locator("xpath=following-sibling::address");
      await expect(card.getByText("Ada Lovelace", { exact: true })).toBeVisible();
      await expect(card.getByText("1 Main St", { exact: true })).toBeVisible();
      await expect(card.getByText(region, { exact: true })).toBeVisible();
      await expect(card.getByText("Canada", { exact: true })).toBeVisible();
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
    const stockOf = async (sku: string) => {
      const row = page.getByRole("row").filter({ hasText: sku });
      await expect(row).toBeVisible();
      const c = (await row.getByRole("cell").allInnerTexts()).map((x) => x.trim());
      return { committed: Number(c.at(-3)), available: Number(c.at(-2)), onHand: Number(c.at(-1)) };
    };
    const a = await stockOf("TEE-S-BLK");
    const b = await stockOf("TEE-L-BLK");
    expect(a.committed).toBeGreaterThan(0);
    expect(a.available).toBeLessThan(a.onHand);

    await page.goto("/products");
    const main = page.getByRole("main");
    await expect(main.getByText(`${a.available + b.available} in stock`)).toBeVisible();
    await expect(main.getByText(`${a.onHand + b.onHand} in stock`)).toHaveCount(0);
    await shoot(page, "demofix-products", "/products");

    // The editor's grid labels the typed count On hand and shows Available beside it.
    await page.goto(`/products/${fx.productId}`);
    const grid = page.getByRole("main").getByTestId("variant-grid");
    await expect(grid.getByRole("columnheader", { name: "On hand" })).toBeVisible();
    await expect(grid.getByRole("columnheader", { name: "Available" })).toBeVisible();
    await shoot(page, "demofix-product-editor", `/products/${fx.productId}`);
  });
});
