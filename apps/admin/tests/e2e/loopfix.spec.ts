import { expect, test } from "@playwright/test";
import { addStock, engine, freshDraft, freshPaidOrder, idOf, loadFixture, proxy, shoot, signIn } from "./helpers.ts";

// LOOPFIX: the order-page loop breakers the 7 Dec dogfood run found, proven in a browser against the real engine: an order edit through the admin
// proxy, a fulfilment that stays visible with its tracking and place, a draft order that becomes an order, and the failures around them (a second
// click, a second tab, a request that never finishes). Each test makes its own order, so the spec can repeat (--repeat-each) on one database.
// The partial-refund test is gone: Commerce will have one balance rule (taxcalc4's timeline, landing with TAXCALC), and until then a partial
// refund shows as owed exactly as on m1/v1.

test.describe("LOOPFIX order flows", () => {
  test("order edit in the admin: open the edit, add an item, update, and the order then asks for the balance", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await freshPaidOrder(request, fx, 2, "B");
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/edit`);
    // The page opens an edit session through /api/admin/orders/:id/edit-sessions; the proxy refused it ('Path prefix "edit-sessions" is not allowed').
    await expect(page.getByText("New total")).toBeVisible();
    await expect(page.getByText(/is not allowed/)).toHaveCount(0);
    await page.getByRole("textbox", { name: "Add a product", exact: true }).fill("Tee");
    await page.getByRole("button", { name: /Heavyweight Cotton Tee/ }).first().click();
    await expect(page.getByText("Amount to collect")).toBeVisible();
    await page.getByRole("button", { name: "Update order", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));
    await expect(page.getByText(/Amount to collect: /)).toBeVisible();
    await expect(page.getByRole("button", { name: /payment link/i }).first()).toBeVisible();
    await shoot(page, "loopfix-order-edited", `/orders/${order.id}`);
  });

  test("a fulfilment shows its tracking and the location the engine records, and the dialog offers no location to pick (M2)", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await freshPaidOrder(request, fx, 2);
    // A second location with stock: the engine would label a shipment with it while the stock left the first (takeForFulfillment ignores locationId).
    const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/locations", { name: `Annex ${Math.random().toString(36).slice(2, 6)}`, address: { countryCode: "CA" } });
    expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
    const locationId = (made.json?.location?.id ?? made.json?.id) as string;
    const stock = await engine(request, fx.keys.owner, fx.orgId, "post", "/inventory/adjustments", { name: "available", reason: "correction", changes: [{ inventoryItemId: fx.variantAId, locationId, delta: 5 }] });
    expect(stock.status, JSON.stringify(stock.json)).toBeLessThan(300);

    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}`);
    // The card names the shop's default location (the seed calls it Warehouse), not a fixed "Shop location" label.
    await expect(page.getByRole("main").getByTestId("unfulfilled-location")).toHaveText("From Warehouse");
    await page.locator('a[data-archway-action="cm.fulfillment.create"]').first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel(/^Quantity to fulfill of/)).toBeVisible();
    await expect(dialog.getByLabel("Location")).toHaveCount(0);
    await expect(dialog.getByRole("heading", { name: "Fulfill items" })).toBeVisible();
    await dialog.getByLabel(/^Quantity to fulfill of/).fill("1");
    await dialog.getByLabel("Tracking number").fill("1Z999AA10123456784");
    await dialog.getByLabel("Shipping carrier").fill("UPS");
    await dialog.getByLabel("Tracking URL (optional)").fill("https://track.example.test/1Z999AA10123456784");
    await dialog.getByRole("button", { name: "Fulfill items" }).click();
    await expect(dialog.getByText(/Fulfilment recorded/)).toBeVisible();
    await page.goto(`/orders/${order.id}`);

    const card = page.getByTestId("fulfillment-card").first();
    await expect(card.getByRole("link", { name: "1Z999AA10123456784" })).toHaveAttribute("href", /track\.example\.test/);
    await expect(card).toContainText("UPS");
    await expect(card).toContainText("Warehouse");
    await expect(card).not.toContainText("Annex");
    // One unit is still to ship, and the timeline says what shipped, from where, and with whom.
    await expect(page.getByRole("heading", { name: "To ship" })).toBeVisible();
    const timeline = page.getByRole("region", { name: "Timeline" });
    await expect(timeline).toContainText(/Fulfilled #\d+-F1/);
    await expect(timeline).toContainText("from Warehouse");
    await expect(timeline).toContainText("UPS 1Z999AA10123456784");
    await shoot(page, "loopfix-fulfilled", `/orders/${order.id}`);
  });

  test("two rapid submits of Fulfill items make one fulfilment, and each opening of the dialog has its own Idempotency-Key (M3)", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await freshPaidOrder(request, fx, 3);
    await signIn(page, fx.keys.owner);
    const keys: (string | undefined)[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && r.url().includes(`/orders/${order.id}/fulfillments`)) keys.push(r.headers()["idempotency-key"]); });
    const shipments = async () => ((await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${order.id}`)).json?.fulfillments ?? []).length as number;

    await page.goto(`/orders/${order.id}#fulfill`);
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/^Quantity to fulfill of/).fill("1");
    // Both submits run in one browser task, before React has painted the busy state: nothing but the form's own guard and the key can stop the second.
    await page.evaluate(() => { const f = document.querySelector('[role="dialog"] form') as HTMLFormElement; f.requestSubmit(); f.requestSubmit(); });
    await expect(dialog.getByText(/Fulfilment recorded/)).toBeVisible();
    await expect.poll(shipments).toBe(1);
    await page.waitForTimeout(1500);
    expect(await shipments(), "a second submit made a second shipment").toBe(1);
    // The dialog is done: no button is left to click a second time.
    await expect(dialog.getByRole("button", { name: "Fulfill items" })).toHaveCount(0);

    // A new opening is a new form and a new key: one more unit ships, and the first key is not reused.
    await dialog.getByRole("button", { name: "Close" }).first().click();
    await expect(dialog).toHaveCount(0);
    await page.locator('a[data-archway-action="cm.fulfillment.create"]').first().click();
    await expect(dialog.getByText(/Fulfilment recorded/)).toHaveCount(0);
    await dialog.getByLabel(/^Quantity to fulfill of/).fill("1");
    await dialog.getByRole("button", { name: "Fulfill items" }).click();
    await expect(dialog.getByText(/Fulfilment recorded/)).toBeVisible();
    await expect.poll(shipments).toBe(2);
    expect(keys.length, `requests: ${keys.length}`).toBe(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[1]).not.toBe(keys[0]);
  });

  test("a draft order opens from the Drafts list and Mark as paid makes a paid order", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const { name } = await freshDraft(page, fx);
    await page.goto("/drafts");
    await page.getByRole("link", { name }).click();
    await expect(page).toHaveURL(/\/drafts\/[0-9a-f-]{36}$/);
    await expect(page.getByTestId("draft-detail-line").first()).toBeVisible();
    await expect(page.getByText(/draft\.[a-z0-9]+@example\.com/).first()).toBeVisible();
    await shoot(page, "loopfix-draft-detail", page.url().replace(/^https?:\/\/[^/]+/, ""));
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name: "Payment Paid", exact: true })).toBeVisible();
    await expect(page.getByText(/Amount to collect/)).toHaveCount(0);
  });

  test("when the order is made but Mark as paid never finishes, the page says the order waits for payment and links to it (M4)", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    await page.route("**/api/admin/orders/*/mark-as-paid", (route) => route.abort());
    await page.goto(`/drafts/${draft.id}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    const alert = page.getByTestId("draft-order-waiting");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(/Order #\d+ was created and is waiting for payment\./);
    await expect(alert).not.toContainText("..");
    const open = alert.getByRole("link", { name: /Open order #\d+/ });
    await expect(open).toBeVisible();
    // The draft page now shows what the order says (waiting), never "paid by hand".
    const completed = page.getByRole("region", { name: "Payment", exact: true }).getByTestId("draft-completed");
    await expect(completed).toContainText("is waiting for payment");
    await expect(completed).not.toContainText("paid by hand");
    await shoot(page, "loopfix-draft-waiting", `/drafts/${draft.id}`);
    // A reload shows the same, from the order.
    await page.unroute("**/api/admin/orders/*/mark-as-paid");
    await page.goto(`/drafts/${draft.id}`);
    await expect(completed).toContainText(/Order #\d+ was created and is waiting for payment\./);
    // The order page offers Mark as paid for an order that waits for a manual payment and was never edited.
    await completed.getByRole("link", { name: /order/i }).first().click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByText("This order was edited")).toHaveCount(0);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    // The panel leaves once nothing is owed; the page then reads Paid.
    await expect(page.getByRole("heading", { name: "Payment Paid", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Payment Paid", exact: true })).toBeVisible();
    await expect(page.getByText(/Amount to collect/)).toHaveCount(0);
  });

  test("when the engine refuses Mark as paid, the message names the waiting order and keeps one full stop (M4)", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    await page.route("**/api/admin/orders/*/mark-as-paid", (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The order cannot accept a manual payment in its current state." }) }));
    await page.goto(`/drafts/${draft.id}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    const alert = page.getByTestId("draft-order-waiting");
    await expect(alert).toContainText(/Order #\d+ was created and is waiting for payment\./);
    await expect(alert).toContainText("It could not be marked as paid: The order cannot accept a manual payment in its current state.");
    await expect(alert).not.toContainText("..");
  });

  test("a draft with no customer takes an email, then Create payment link makes the order and shows the link", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await addStock(page.request, fx);
  const made = await proxy(page.request, "post", "/draft-orders", { lineItems: [{ variantId: fx.variantBId, quantity: 2 }] });
    expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
    await page.goto(`/drafts/${idOf(made.json, "draftOrder", "id")}`);
    await expect(page.getByRole("button", { name: "Create payment link" })).toBeDisabled();
    const payment = page.getByRole("region", { name: "Payment", exact: true });
    await payment.getByRole("textbox", { name: "Customer email for this draft", exact: true }).fill("late.customer@example.com");
    await page.getByRole("button", { name: "Add customer" }).click();
    await expect(page.getByRole("main").getByText("late.customer@example.com", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create payment link" }).click();
    await expect(payment.getByTestId("draft-completed")).toBeVisible();
    await expect(payment.getByRole("textbox", { name: "Payment link", exact: true })).toHaveValue(/^https?:\/\//);
    // The engine reports no invoice email, so the page does not claim one and does not tell the merchant to send what is already emailed (L5).
    const status = payment.getByRole("status").filter({ hasText: /Order #\d+/ });
    await expect(status).toContainText(/Order #\d+ was created and is waiting for payment\. Copy the payment link below/);
    await expect(status).not.toContainText(/\bsent\b|emailed|\.\./i);
    await expect(page.getByRole("button", { name: "Copy payment link" })).toBeVisible();
  });

  test("a second tab clicking Create payment link on a draft the first tab completed is told so, and no link is claimed (L5)", async ({ page, context }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    const other = await context.newPage();
    await page.goto(`/drafts/${draft.id}`);
    await other.goto(`/drafts/${draft.id}`);
    await expect(other.getByRole("button", { name: "Create payment link" })).toBeEnabled();
    // Tab one completes the draft by hand.
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    // Tab two still shows the open draft and sends the link.
    await other.getByRole("button", { name: "Create payment link" }).click();
    const note = other.getByTestId("draft-already-completed");
    await expect(note).toContainText(/This draft was already completed as order #\d+\./);
    await expect(note).not.toContainText("..");
    await expect(other.getByText(/Send the payment link/)).toHaveCount(0);
    await expect(other.getByLabel("Payment link")).toHaveCount(0);
  });
});
