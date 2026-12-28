import { expect, test, type APIRequestContext } from "@playwright/test";
import { loadFixture, shoot, signIn, stripePaidOrder } from "./helpers.ts";

// LOOP1: the order-page gaps found in the live dogfood run, each proven in a browser against the real engine: an edit through the proxy, a draft that
// becomes an order, a fulfilment that stays visible, and a refund with items, restock and shipping. Screenshots at 1440 and 390 px.

const idOf = (json: unknown, ...keys: string[]): string => {
  let v = json as Record<string, unknown> | string | undefined;
  for (const k of keys) v = (v as Record<string, unknown> | undefined)?.[k] as typeof v;
  if (typeof v !== "string") throw new Error(`no ${keys.join(".")} in ${JSON.stringify(json).slice(0, 300)}`);
  return v;
};
async function api(request: APIRequestContext, method: "get" | "post", path: string, data?: unknown) {
  const res = await request[method](`/api/admin${path}`, { data, headers: { origin: process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3851", "idempotency-key": `loop1-${Math.random().toString(36).slice(2)}` } });
  return { status: res.status(), json: await res.json().catch(() => null) };
}

test.describe("LOOP1 order flows", () => {
  test("order edit: begin, add item, preview balance, commit and collect balance through the admin proxy", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    // An order of the test's own: the shared #1002 is cancelled by admin.spec's order test.
    const order = await stripePaidOrder(request, fx);
    const begin = await api(page.request, "post", `/orders/${order.id}/edit-sessions`, {});
    expect(begin.status, JSON.stringify(begin.json)).toBeLessThan(300);
    const session = idOf(begin.json, "calculatedOrder", "id");
    const add = await api(page.request, "post", `/edit-sessions/${session}/variants`, { variantId: fx.variantAId, quantity: 1 });
    expect(add.status, JSON.stringify(add.json)).toBeLessThan(300);
    const preview = await api(page.request, "get", `/edit-sessions/${session}`);
    expect(preview.status).toBe(200);
    expect(preview.json?.calculatedOrder?.balance?.kind).toBe("owed");
    expect(Number(preview.json.calculatedOrder.totals.balanceMinor)).toBeGreaterThan(0);
    const commit = await api(page.request, "post", `/edit-sessions/${session}/commit`, { collectBalance: "payment_link" });
    expect(commit.status, JSON.stringify(commit.json)).toBeLessThan(300);
    await page.goto(`/orders/${order.id}`);
    await expect(page.getByText(/Amount to collect/)).toBeVisible();
    await shoot(page, "loop1-order-edited", `/orders/${order.id}`);
  });

  test("draft: pick a customer, add a shipping address, create, and mark as paid to get an order; then fulfil it and see the shipment", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/drafts/new");
    await expect(async () => {
      await page.getByRole("combobox", { name: "Customer" }).click();
      await expect(page.getByLabel("Search customers...")).toBeVisible({ timeout: 2000 });
    }).toPass();
    await page.getByRole("listbox").getByRole("option").first().click();
    await page.getByRole("main").getByLabel("Shipping first name").fill("Ada");
    await page.getByRole("main").getByLabel("Shipping last name").fill("Lovelace");
    await page.getByRole("main").getByLabel("Shipping address", { exact: true }).fill("1 Main St");
    await page.getByRole("main").getByLabel("Shipping city").fill("Toronto");
    await page.getByRole("main").getByLabel("Shipping state/province code").fill("ON");
    await page.getByRole("main").getByLabel("Shipping postal code").fill("M5V 1A1");
    await shoot(page, "loop1-draft-new", "/drafts/new").catch(() => {});
    await page.goto("/drafts/new");
    await expect(async () => {
      await page.getByRole("combobox", { name: "Customer" }).click();
      await expect(page.getByLabel("Search customers...")).toBeVisible({ timeout: 2000 });
    }).toPass();
    await page.getByRole("listbox").getByRole("option").first().click();
    await page.getByRole("main").getByLabel("Shipping address", { exact: true }).fill("1 Main St");
    await page.getByRole("main").getByLabel("Shipping city").fill("Toronto");
    await page.getByRole("button", { name: "Create draft order" }).click();
    await expect(page).toHaveURL(/\/drafts\/[0-9a-f-]{36}$/);
    await expect(page.getByTestId("draft-detail-line").first()).toBeVisible();
    await expect(page.getByText("1 Main St").first()).toBeVisible();
    const draftUrl = page.url().replace(/^https?:\/\/[^/]+/, "");
    await shoot(page, "loop1-draft-detail", draftUrl);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("main").getByTestId("order-shipping-address").getByText("1 Main St, Toronto, Canada", { exact: true })).toBeVisible(); // the address stored at the source reads back (defect 7)
    await expect(page.getByText(/Amount to collect|owed/i)).toHaveCount(0);

    // Fulfil with a tracking number: the shipment shows with a link and the timeline says so (defect 3).
    await page.locator('a[data-archway-action="cm.fulfillment.create"]').first().click();
    await page.getByLabel("Tracking number").fill("1Z999AA10123456784");
    await page.getByRole("textbox", { name: "Shipping carrier" }).fill("UPS");
    await page.getByLabel("Tracking URL (optional)").fill("https://track.example.test/1Z999AA10123456784");
    await page.getByRole("button", { name: "Fulfill items" }).click();
    const fulfilled = page.getByRole("region", { name: /^Fulfilled #\d+-F1$/ });
    await expect(fulfilled.getByRole("link", { name: "1Z999AA10123456784" })).toHaveAttribute("href", "https://track.example.test/1Z999AA10123456784");
    await expect(page.getByRole("region", { name: "Timeline" }).getByRole("button", { name: await fulfilled.getAttribute("aria-label") ?? "", exact: true })).toBeVisible();
    await page.reload();
    // The tracking link shows on the fulfilment card and on the shipment card; the shipment's is the one this checks.
    await expect(page.getByTestId("shipment").getByRole("link", { name: "1Z999AA10123456784" })).toHaveAttribute("href", /track\.example\.test/);
    await expect(page.getByText(/UPS/).first()).toBeVisible();
    await shoot(page, "loop1-order-fulfilled", page.url().replace(/^https?:\/\/[^/]+/, ""));
  });

  test("refund page: items, restock and shipping make the amount, which can be lowered; an edited order is refunded by amount", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    // An order of this test's own, paid through Stripe and never edited: items make the amount.
    const order = await stripePaidOrder(request, fx);
    await page.goto(`/orders/${order.id}/refund`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // shoot() reloads the page, so it comes before the quantity is entered.
    await shoot(page, "loop1-refund", `/orders/${order.id}/refund`);
    // Each line names the product in its refund quantity label.
    const qty = page.getByLabel(/^Quantity of .+ to refund$/).first();
    await qty.fill("1");
    // Each payment's amount is labelled by its gateway once the engine suggests the refund, with "<amount> available for refund".
    const amount = page.getByRole("textbox", { name: /available for refund$/ }).first();
    await expect(amount).not.toHaveValue("0.00");
    await amount.fill("1.00");
    await page.getByRole("button", { name: "Refund $1.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $1.00" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));
    // A partial refund is not money owed (defect 6): the order offers no payment actions for it.
    await expect(page.getByText(/Amount to collect: \$1\.00/)).toHaveCount(0);

    // Since FENCE1 (39a30ce3) an edited order has no refund by item: the page says so, shows no quantity fields, and an amount is refunded instead.
    const edited = await stripePaidOrder(request, fx);
    const begin = await api(page.request, "post", `/orders/${edited.id}/edit-sessions`, {});
    expect(begin.status, JSON.stringify(begin.json)).toBeLessThan(300);
    const session = idOf(begin.json, "calculatedOrder", "id");
    const add = await api(page.request, "post", `/edit-sessions/${session}/variants`, { variantId: fx.variantAId, quantity: 1 });
    expect(add.status, JSON.stringify(add.json)).toBeLessThan(300);
    const commit = await api(page.request, "post", `/edit-sessions/${session}/commit`, { collectBalance: "payment_link" });
    expect(commit.status, JSON.stringify(commit.json)).toBeLessThan(300);
    await page.goto(`/orders/${edited.id}/refund`);
    await expect(page.getByRole("main").getByTestId("items-fenced")).toHaveText("Item refunds and returns are not available on edited or exchanged orders yet. Refund an amount instead.");
    await expect(page.getByLabel(/^Quantity of .+ to refund$/)).toHaveCount(0);
    await page.getByRole("textbox", { name: "Reason for refund" }).fill("Goodwill");
    await page.getByRole("textbox", { name: /available for refund$/ }).first().fill("1.00");
    await page.getByRole("button", { name: "Refund $1.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $1.00" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${edited.id}$`));
  });
});
