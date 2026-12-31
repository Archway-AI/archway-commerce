// ADMINPARITY3 verification proofs: register items 22 (Draft Orders: create, payment link, convert) and 24 (Returns: create, approve and decline,
// receive, restock, fees, exchange, amounts after reload). Equivalent fixtures come from the e2e engine (scripts/e2e-engine.mjs). Screens at 1440 and 1280.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ENGINE, addStock, engine, idOf, loadFixture, SHOTS_DIR, signIn, type Fixture } from "./helpers.ts";

async function shots(page: Page, slug: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

const usd = (minor: string | number) => `$${(Number(minor) / 100).toFixed(2)}`;
const tag = () => Math.random().toString(36).slice(2, 7);

async function put(request: APIRequestContext, fx: Fixture, p: string, data: unknown) {
  const res = await request.put(`${ENGINE}/admin/v1/orgs/${fx.orgId}${p}`, { headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" }, data });
  return { status: res.status(), json: await res.json().catch(() => null) };
}

test.describe("ADMINPARITY3 item 22: Draft Orders", () => {
  test("create with no destination: lines, shipping and totals match the engine, and survive a reload", async ({ page, request }) => {
    const fx = loadFixture();
    const t = tag();
    await signIn(page, fx.keys.owner);
    await page.goto("/drafts/new");
    await page.getByLabel("Customer email").fill(`nodest.${t}@example.com`);
    await page.getByLabel("Quantity for line 1").fill("2");
    await page.getByLabel("Shipping name").fill("Flat rate");
    await page.getByLabel("Shipping price").fill("5.00");
    await page.getByRole("button", { name: "Create draft order" }).click();
    await expect(page).toHaveURL(/\/drafts\/[0-9a-f-]{36}$/);
    const draftId = page.url().split("/").pop()!;
    const d = (await engine(request, fx.keys.owner, fx.orgId, "get", `/draft-orders/${draftId}`)).json.draftOrder as { totals: Record<string, string>; lines: { quantity: number }[]; shippingAddress: unknown };
    expect(d.lines[0]!.quantity).toBe(2);
    expect(d.shippingAddress).toBeNull();
    for (const p of [page, null]) {
      if (!p) await page.reload();
      const payment = page.getByRole("region", { name: "Payment" });
      await expect(payment).toContainText(`Subtotal${usd(d.totals.subtotalMinor!)}`);
      await expect(payment).toContainText("Flat rate");
      await expect(payment).toContainText(usd(d.totals.shippingMinor!));
      await expect(payment).toContainText(`Total${usd(d.totals.totalMinor!)}`);
      await expect(page.getByRole("complementary", { name: "Details" }).getByTestId("order-shipping-address").getByText("No address provided", { exact: true })).toBeVisible();
    }
    await shots(page, "22-draft-no-destination");
  });

  test("payment link: blocked until the draft has an email, then makes an order waiting for payment", async ({ page, request }) => {
    const fx = loadFixture();
    await addStock(request, fx);
    const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { lineItems: [{ variantId: fx.variantBId, quantity: 1 }], shippingLine: { title: "Flat rate", price: "5.00" } });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const id = idOf(made.json, "draftOrder", "id");
    await signIn(page, fx.keys.owner);
    await page.goto(`/drafts/${id}`);
    const send = page.getByRole("button", { name: "Create payment link" });
    await expect(send).toBeDisabled();
    await expect(page.getByRole("button", { name: "Mark as paid" })).toBeDisabled();
    const add = page.getByRole("button", { name: "Add customer" });
    await expect(add).toBeDisabled();
    await page.getByLabel("Customer email for this draft").fill(`link.${tag()}@example.com`);
    await expect(add).toBeEnabled();
    await shots(page, "22-draft-needs-email");
    await add.click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByTestId("draft-completed")).toBeVisible();
    await expect(page.getByLabel("Payment link")).toHaveValue(/^https?:\/\//);
    await expect(page.getByRole("button", { name: "Copy payment link" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("main").getByText("Converted", { exact: true })).toBeVisible();
    const view = page.getByRole("link", { name: /Open order #\d+/ });
    await expect(view).toBeVisible();
    await shots(page, "22-draft-link-sent");
    await view.click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByText(/Payment pending/i).first()).toBeVisible();
    await shots(page, "22-draft-link-order");
  });

  test("stock: a draft above available stock is refused at conversion, naming the product, and stays open", async ({ page, request }) => {
    const fx = loadFixture();
    // A product of its own with 2 units at the warehouse, so the draft can ask for more than there is.
    const places = await engine(request, fx.keys.owner, fx.orgId, "get", "/locations");
    const warehouse = (places.json.locations as { id: string; name: string }[]).find((l) => l.name === "Warehouse")!;
    const t = tag();
    const product = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", { title: `Scarce ${t}`, handle: `scarce-${t}`, status: "active", variants: [{ priceMinor: 1500, inventoryTracked: true, inventoryQuantities: [{ locationId: warehouse.id, availableQuantity: 2 }] }] });
    expect(product.status, JSON.stringify(product.json)).toBe(201);
    const variantId = (product.json.variants as string[])[0]!;
    const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { email: `stock.${t}@example.com`, lineItems: [{ variantId, quantity: 5 }], shippingLine: { title: "Flat rate", price: "5.00" } });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const draftId = idOf(made.json, "draftOrder", "id");
    await signIn(page, fx.keys.owner);
    await page.goto(`/drafts/${draftId}`);
    await expect(page.getByTestId("draft-detail-line").first()).toContainText("× 5");
    // Draft lines omit availability before conversion.
    await expect(page.getByTestId("draft-detail-line").first()).not.toContainText(/available/i);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    const refusal = page.getByRole("alert").filter({ hasText: "not enough stock" });
    await expect(refusal).toContainText(`"Scarce ${t}"`);
    await expect(refusal).not.toContainText(variantId);
    await expect(page).toHaveURL(new RegExp(`/drafts/${draftId}$`));
    await shots(page, "22-draft-over-stock-refused");
    await page.reload();
    await expect(page.getByText("Open").first()).toBeVisible();
  });

  test("convert: Mark as paid makes a paid order that reads back after reload", async ({ page, request }) => {
    const fx = loadFixture();
    await addStock(request, fx);
    const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { email: `convert.${tag()}@example.com`, lineItems: [{ variantId: fx.variantBId, quantity: 1 }], shippingLine: { title: "Flat rate", price: "5.00" } });
    expect(made.status).toBe(201);
    const draftId = idOf(made.json, "draftOrder", "id");
    await signIn(page, fx.keys.owner);
    await page.goto(`/drafts/${draftId}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await page.reload();
    await expect(page.getByText(/^Paid$/).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "History", exact: true }).first()).toBeVisible();
    await shots(page, "22-draft-converted-order");
    await page.goto(`/drafts/${draftId}`);
    await expect(page.getByRole("main").getByText("Converted", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: /Open order #\d+/ })).toBeVisible();
  });
});

async function paidFulfilledOrder(request: APIRequestContext, fx: Fixture, quantity = 2) {
  await addStock(request, fx);
  const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { email: `ret.${tag()}@example.com`, lineItems: [{ variantId: fx.variantBId, quantity }], shippingLine: { title: "Flat rate", price: "5.00" } });
  expect(made.status).toBe(201);
  const done = await engine(request, fx.keys.owner, fx.orgId, "post", `/draft-orders/${idOf(made.json, "draftOrder", "id")}/complete`, { expectedVersion: made.json.draftOrder.version, paymentPending: true });
  expect(done.status, JSON.stringify(done.json)).toBeLessThan(300);
  const id = idOf(done.json, "order", "id");
  const paid = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${id}/mark-as-paid`, {});
  expect(paid.status, JSON.stringify(paid.json)).toBeLessThan(300);
  const ful = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${id}/fulfillments`, {});
  expect(ful.status, JSON.stringify(ful.json)).toBeLessThan(300);
  return { id, number: done.json.order.number as number };
}

test.describe("ADMINPARITY3 item 24: Returns", () => {
  let policy: Record<string, unknown> | null = null;

  test.beforeAll(async ({ request }) => {
    const fx = loadFixture();
    policy = (await engine(request, fx.keys.owner, fx.orgId, "get", "/return-policy")).json.returnPolicy;
    const set = await put(request, fx, "/return-policy", { restockingFeePercent: 10, freeReturnShipping: false, returnShippingFeeMinor: 200, expectedVersion: policy!.version });
    expect(set.status, JSON.stringify(set.json)).toBeLessThan(300);
  });

  test.afterAll(async ({ request }) => {
    const fx = loadFixture();
    const now = (await engine(request, fx.keys.owner, fx.orgId, "get", "/return-policy")).json.returnPolicy;
    await put(request, fx, "/return-policy", { restockingFeePercent: policy?.restockingFeePercent ?? 0, freeReturnShipping: policy?.freeReturnShipping ?? true, returnShippingFeeMinor: Number(policy?.returnShippingFeeMinor ?? 0), expectedVersion: now.version });
  });

  test("request, decline dialog, approve, receive, restock: fees and line amounts hold after reload", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await paidFulfilledOrder(request, fx);
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/return`);
    await page.getByRole("checkbox").first().click();
    const summary = page.getByRole("region", { name: "Return summary" });
    await expect(summary).toContainText("Restocking fee (10%)");
    await expect(summary).toContainText("Return shipping-$2.00");
    await shots(page, "24-return-create");
    await page.getByRole("button", { name: "Request return" }).click();
    await expect(page).toHaveURL(/\/returns\/[0-9a-f-]{36}/);
    const returnUrl = page.url();
    await expect(page.getByText("Requested", { exact: true }).first()).toBeVisible();

    // Decline opens a dialog with a destructive confirm; Escape cancels it and nothing changes.
    await page.getByRole("button", { name: "Decline" }).click();
    const decline = page.getByRole("dialog", { name: "Decline return request" });
    await expect(decline).toBeVisible();
    await expect(decline).toContainText("may appear in the customer email");
    await expect(decline.getByRole("textbox")).toHaveAttribute("maxlength", "1000");
    await expect(decline.getByRole("button", { name: "Decline request" })).toBeVisible();
    await shots(page, "24-return-decline-dialog");
    await page.keyboard.press("Escape");
    await expect(decline).toBeHidden();
    await expect(page.getByRole("button", { name: "Decline" })).toBeFocused();
    await expect(page.getByText("Requested", { exact: true }).first()).toBeVisible();

    await page.getByRole("button", { name: /Approve return/ }).click();
    await expect(page.getByText("Open", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Mark received" }).click();
    await page.getByRole("dialog", { name: "Mark return received?" }).getByRole("button", { name: "Mark received" }).click();
    await expect(page.getByText(/marked as received/i)).toBeVisible();
    await page.getByRole("button", { name: "Restock items" }).click();
    await page.getByRole("dialog", { name: "Restock items?" }).getByRole("button", { name: "Restock items" }).click();
    await expect(page.getByText("Received items restocked to inventory.")).toBeVisible();

    const read = async () => (await engine(request, fx.keys.owner, fx.orgId, "get", `/returns/${returnUrl.split("/").pop()!.split("?")[0]}`)).json as { financialSummary: Record<string, string>; returnLineItems: { restockingFee?: { amountMinor: string } }[] };
    const r = await read();
    await page.reload();
    const sum = page.getByRole("region", { name: "Summary" });
    await expect(sum).toContainText(`-${usd(r.financialSummary.restockingFeeMinor!)}`);
    await expect(sum).toContainText(`-${usd(r.financialSummary.returnShippingFeeMinor!)}`);
    const lineFee = r.returnLineItems[0]!.restockingFee?.amountMinor;
    if (lineFee) await expect(page.getByRole("region", { name: "Return items" })).toContainText(`Restocking fee (10%): ${usd(lineFee)}`);
    await shots(page, "24-return-received-restocked");

    await page.goto("/returns");
    await expect(page.getByRole("link", { name: new RegExp(`#${order.number}-R`) }).first()).toBeVisible();
    await shots(page, "24-returns-list");
  });

  test("a closed return can reopen, but cancellation is confirmed and final", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await paidFulfilledOrder(request, fx, 1);
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/return`);
    await page.getByRole("checkbox").first().click();
    await page.getByRole("button", { name: "Create return" }).click();
    await expect(page).toHaveURL(/\/returns\//);
    const actions = page.getByTestId("page-actions");
    const more = actions.getByRole("button", { name: "More", exact: true });
    const menu = page.getByRole("menu");
    await more.click();
    await menu.getByRole("menuitem", { name: "Close return", exact: true }).click();
    const reopen = page.getByRole("button", { name: "Reopen return", exact: true });
    await reopen.click();
    const cancel = menu.getByRole("menuitem", { name: "Cancel return", exact: true });
    const dialog = page.getByRole("dialog", { name: /^Cancel return .+\?$/ });
    const openCancellation = async () => {
      await more.click();
      await cancel.click();
      await expect(dialog).toBeVisible();
    };
    await openCancellation();
    await dialog.getByRole("button", { name: "Keep return open" }).click();
    await expect(dialog).toBeHidden();
    await expect(more).toBeFocused();
    await openCancellation();
    // Another operator closes and reopens the return while this confirmation is on screen.
    const path = `/returns/${new URL(page.url()).pathname.split("/").pop()}`;
    for (const action of ["close", "reopen"]) {
      const result = await engine(request, fx.keys.owner, fx.orgId, "post", `${path}/${action}`, {});
      expect(result.status).toBe(200);
    }
    await dialog.getByRole("button", { name: "Cancel return" }).click();
    await expect(page.getByText("This return changed since you opened it.")).toBeVisible();
    await page.reload();
    await openCancellation();
    await dialog.getByRole("button", { name: "Cancel return" }).click();
    const timeline = page.getByRole("region", { name: "Timeline" });
    await expect(timeline).toContainText("Return canceled");
    await page.reload();
    await expect(timeline).toContainText("Return approved");
    await expect(timeline).toContainText("Return canceled");
    await expect(page.getByRole("region", { name: "Summary" })).toContainText("No refund or payment is due");
    await expect(reopen).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(cancel).toHaveCount(0);
    await expect(actions.getByRole("button", { name: "Cancel return" })).toHaveCount(0);
    await page.goto("/returns?status=canceled");
    const row = page.getByRole("row").filter({ hasText: `#${order.number}-R` });
    await expect(row).toContainText("Canceled");
    await expect(row).toContainText("No balance");
  });

  test("decline with a reason ends the request", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await paidFulfilledOrder(request, fx, 1);
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/return`);
    await page.getByRole("checkbox").first().click();
    await page.getByRole("button", { name: "Request return" }).click();
    await expect(page).toHaveURL(/\/returns\//);
    await page.getByRole("button", { name: "Decline" }).click();
    const decline = page.getByRole("dialog", { name: "Decline return request" });
    await decline.getByPlaceholder("Say why this return cannot be accepted").fill("Outside the return window");
    await decline.getByRole("button", { name: "Decline request" }).click();
    await expect(page.getByText("Declined").first()).toBeVisible();
    await page.reload();
    await expect(page.getByText("Declined").first()).toBeVisible();
    await shots(page, "24-return-declined");
  });

  test("exchange: not offered while the engine refuses it, and the card says so", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await paidFulfilledOrder(request, fx, 1);
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/return`);
    await page.getByRole("checkbox").first().click();
    // The engine refuses exchanges for now (src/orders/fence.ts), so none is offered; the card says why instead of a silent disabled button.
    await expect(page.getByRole("button", { name: "Add exchange item" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Exchange items" }).getByTestId("exchange-note")).toHaveText("Exchanges are unavailable for this order. Creating a return does not issue a refund.");
    await expect(page.getByRole("button", { name: "Create return" })).toBeEnabled();
    await shots(page, "24-exchange-unavailable");
  });
});
