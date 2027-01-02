import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { addStock, engine, freshDraft, freshPaidOrder, idOf, loadFixture, proxy, signIn, stripePaidOrder, type Fixture } from "./helpers.ts";

// LOOPFIX3: the admin never tells a merchant to retry an action whose outcome is unknown in a way that moves money twice, and never says something
// untrue after a lost answer. Every test here loses the ANSWER, not the request: `route.fetch()` sends the request on, the engine acts, and the
// browser is then given a dropped connection or a 503. (A test that aborts before the request leaves proves a different, easier thing.)
//
// An action's result is done, refused or unknown (lib/action-outcome.ts). Unknown keeps the same Idempotency-Key, re-reads the order, and says it
// could not be confirmed. Run against a production build (`next build` then `next start`) and with --repeat-each: each test makes its own order or draft.
// Each refund test makes its own Stripe-paid order: the fixture's #1001 is in an open dispute, and a disputed payment cannot be refunded (236b0f46).
// They still count refund rows before and after instead of assuming none.

type Loss = "drop" | "503";

/**
 * The first POST that matches reaches the engine, and the browser gets no answer (`drop`: the connection fails; `503`: the proxy says the engine
 * is unreachable). `reach: "never"` drops the request before it leaves. Every later POST goes straight through. Returns each Idempotency-Key seen.
 */
async function loseFirstAnswer(page: Page, glob: string, loss: Loss, reach: "engine" | "never" = "engine") {
  const keys: string[] = [];
  await page.route(glob, async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    keys.push(route.request().headers()["idempotency-key"] ?? "");
    if (keys.length > 1) return route.continue();
    if (reach === "engine") await route.fetch();
    if (loss === "drop") return route.abort("failed");
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Commerce engine is unreachable." }) });
  });
  return keys;
}

const ordersOf = (request: APIRequestContext, fx: Fixture, id: string) => engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${id}`);
async function money(request: APIRequestContext, fx: Fixture, id: string) {
  const j = (await ordersOf(request, fx, id)).json;
  const txs = ((j.paymentTransactions ?? []) as Record<string, unknown>[]).map((t) => `${t.kind}/${t.status}/${t.amountMinor}`);
  return { financialStatus: j.order.financialStatus as string, txs, refunds: txs.filter((t) => t.startsWith("refund/succeeded/")).length };
}
async function draftOf(request: APIRequestContext, fx: Fixture, id: string) {
  const d = (await engine(request, fx.keys.owner, fx.orgId, "get", `/draft-orders/${id}`)).json?.draftOrder;
  return { status: d?.status as string, orderId: (d?.orderId ?? d?.completedOrderId ?? null) as string | null, version: d?.version as number };
}
/** Orders made from one draft. The engine names the draft's order on the draft, so one draft makes one order or the engine is wrong. */
const paymentCount = async (request: APIRequestContext, fx: Fixture, orderId: string) => (await money(request, fx, orderId)).txs.filter((t) => !t.startsWith("refund/")).length;

const RAW = /in_progress|request_failed|request_rejected|Version conflict|current version is|executed_by_base|idempotency/i;

test.describe("refund: the answer is lost", () => {
  // Refunds are made on the Refund page (/orders/:id/refund); the refund dialog went in ce85d68b. A refund of an amount alone needs a reason.
  async function openRefund(page: Page, orderId: string, amount: string) {
    await page.goto(`/orders/${orderId}/refund`);
    const main = page.getByRole("main");
    await main.getByLabel("Reason for refund").fill("Return");
    await main.getByRole("textbox", { name: /^Refund amount/ }).fill(amount);
    return { amount: main.getByRole("textbox", { name: /^Refund amount/ }), button: main.locator('button[data-archway-action="cm.payment.refund"]') };
  }
  /** Presses "Refund $<amount>" and confirms it in the dialog. */
  async function sendRefund(page: Page) {
    await page.getByRole("main").locator('button[data-archway-action="cm.payment.refund"]').click();
    await page.getByRole("dialog").getByRole("button", { name: /^Refund \$/ }).click();
  }
  /** A refund the engine confirmed takes the page back to the order. */
  const backOnOrder = (page: Page, orderId: string) => expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));

  test("R1 the refund reaches the engine, the answer is dropped, the second click replays it: one refund", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const before = (await money(request, fx, order.id)).refunds;
    const keys = await loseFirstAnswer(page, `**/api/admin/orders/${order.id}/refunds`, "drop");
    const { button } = await openRefund(page, order.id, "1.00");
    await sendRefund(page);
    const first = page.getByTestId("outcome-unknown");
    await expect(first).toBeVisible();
    // The engine made the refund; the merchant is told the truth: unknown, not failed, and the retry is safe.
    expect.soft(await first.innerText()).toMatch(/could not confirm whether the refund went through/);
    expect.soft(await first.innerText()).not.toMatch(/check your connection|did not finish/i);
    await expect(button).toBeEnabled();
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect((await money(request, fx, order.id)).refunds - before, "refund rows the engine holds").toBe(1);
    expect(keys.length).toBe(2);
    expect(keys[1], "the second click used a new Idempotency-Key").toBe(keys[0]);
  });

  test("R1b the refund reaches the engine, the answer becomes a 503: still one refund after the click", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const before = (await money(request, fx, order.id)).refunds;
    const keys = await loseFirstAnswer(page, `**/api/admin/orders/${order.id}/refunds`, "503");
    await openRefund(page, order.id, "1.00");
    await sendRefund(page);
    await expect(page.getByText(/could not confirm whether the refund went through/)).toBeVisible();
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(keys[1]).toBe(keys[0]);
    expect((await money(request, fx, order.id)).refunds - before).toBe(1);
  });

  test("R1c a changed amount is not sent while the first refund is unconfirmed; after it is confirmed, a second refund is a new request", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const before = (await money(request, fx, order.id)).refunds;
    const keys = await loseFirstAnswer(page, `**/api/admin/orders/${order.id}/refunds`, "drop");
    const { amount } = await openRefund(page, order.id, "1.00");
    await sendRefund(page);
    await expect(page.getByText(/could not confirm whether the refund went through/)).toBeVisible();
    // Another amount is another refund: it waits, and nothing is sent.
    await amount.fill("2.00");
    await sendRefund(page);
    await expect(page.getByText(/Your earlier request could not be confirmed, so this one was not sent/)).toBeVisible();
    expect(keys.length, "a changed form was sent while the first outcome was unknown").toBe(1);
    expect((await money(request, fx, order.id)).refunds - before).toBe(1);
    // Back to the first request: it replays, and the refund count stays at one.
    await amount.fill("1.00");
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect((await money(request, fx, order.id)).refunds - before).toBe(1);
    // Confirmed and done: a deliberate second refund is a new request with a new key, and it is made. (The page goes back to the order on a
    // confirmed refund, so the merchant opens the Refund page again instead of pressing again in the same opening.)
    await openRefund(page, order.id, "1.00");
    await sendRefund(page);
    await expect.poll(async () => (await money(request, fx, order.id)).refunds - before).toBe(2);
    expect(keys.length).toBe(3);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

test.describe("comments: the answer is lost", () => {
  test("C1 a comment whose answer was lost is posted once when the merchant posts it again", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await freshPaidOrder(request, fx, 1);
    await signIn(page, fx.keys.owner);
    const keys = await loseFirstAnswer(page, `**/api/admin/orders/${order.id}/comments`, "drop");
    await page.goto(`/orders/${order.id}`);
    const main = page.getByRole("main");
    const note = `lost answer ${Math.random().toString(36).slice(2, 8)}`;
    await main.getByLabel("Leave a comment").fill(note);
    await main.getByRole("button", { name: "Post" }).click();
    await expect(main.getByText(/could not confirm whether the comment went through/)).toBeVisible();
    await main.getByRole("button", { name: "Post" }).click();
    await expect(main.getByText(/Comment added to order #\d+\./)).toBeVisible();
    expect(keys[1]).toBe(keys[0]);
    await expect(main.getByTestId("timeline-comment").filter({ hasText: note })).toHaveCount(1);
  });
});

test.describe("draft Mark as paid: the answer is lost", () => {
  async function markPaidOnDraft(page: Page, fx: Fixture, glob: string, loss: Loss) {
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    const keys = await loseFirstAnswer(page, glob, loss);
    await page.goto(`/drafts/${draft.id}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    return { draft, keys };
  }

  for (const [name, loss] of [["M4a the answer to Mark as paid is dropped", "drop"], ["M4b the answer to Mark as paid is a 503", "503"]] as const) {
    test(`${name}: the page says what the order says, not "waiting for payment"`, async ({ page, request }) => {
      const fx = loadFixture();
      const { draft } = await markPaidOnDraft(page, fx, "**/api/admin/orders/*/mark-as-paid", loss);
      const main = page.getByRole("main");
      // The engine recorded the payment. The page re-reads the order and says so; a red "waiting for payment" would be untrue.
      await expect(main.getByTestId("draft-completed")).toContainText(/Order #\d+ is paid\./);
      await expect(main.getByTestId("draft-order-waiting")).toHaveCount(0);
      await expect(main.getByTestId("draft-payment-unconfirmed")).toContainText(/could not confirm whether Mark as paid went through/);
      await expect(main.getByTestId("draft-payment-unconfirmed")).toContainText(/Order #\d+ is paid\./);
      const state = await draftOf(request, fx, draft.id);
      expect(state.status).toBe("completed");
      const paid = await money(request, fx, state.orderId!);
      expect(paid.financialStatus).toBe("paid");
      expect(paid.txs.length, `payments: ${paid.txs.join(", ")}`).toBe(1);
      await page.reload();
      await expect(main.getByTestId("draft-completed")).toContainText(/Order #\d+ is paid\./);
      await expect(main.getByTestId("draft-order-waiting")).toHaveCount(0);
    });
  }

  test("M4c the answer to completing the draft is dropped: the page says it could not confirm, re-reads, and offers the order", async ({ page, request }) => {
    const fx = loadFixture();
    const { draft } = await markPaidOnDraft(page, fx, "**/api/admin/draft-orders/*/complete", "drop");
    const main = page.getByRole("main");
    // The engine made the order (waiting for a manual payment). "Could not be created" and "look in the Drafts list" would be untrue.
    await expect(main.getByTestId("draft-completed")).toContainText(/Order #\d+ was created and is waiting for payment\./);
    const region = main.getByRole("region", { name: "Payment" });
    await expect(region).toContainText(/could not confirm whether making the order went through/);
    await expect(region).not.toContainText(/could not be created|Drafts list/);
    await expect(main.getByRole("button", { name: "Mark as paid" })).toHaveCount(0);
    const state = await draftOf(request, fx, draft.id);
    expect(state.status).toBe("completed");
    expect((await money(request, fx, state.orderId!)).financialStatus).toBe("pending");
    // The order page takes the payment, once.
    await main.getByTestId("draft-completed").getByRole("link", { name: /View order/ }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
    expect((await paymentCount(request, fx, state.orderId!))).toBe(1);
  });

  test("M4f a draft with nothing due says its order was created and nothing is due, whichever button made it", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    for (const button of ["Send payment link", "Mark as paid"]) {
      const tag = Math.random().toString(36).slice(2, 8);
      const made = await proxy(page.request, "post", "/draft-orders", { email: `zero.${tag}@example.com`, lineItems: [{ title: "Free sample", originalUnitPrice: "0.00", quantity: 1, requiresShipping: false }] });
      expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
      const id = idOf(made.json, "draftOrder", "id");
      await page.goto(`/drafts/${id}`);
      await page.getByRole("button", { name: button }).click();
      await expect(page.getByText(/Order #\d+ was created\. Nothing is due\./), button).toBeVisible();
      await expect(page.getByText(/already completed/), button).toHaveCount(0);
      expect((await draftOf(request, fx, id)).status).toBe("completed");
    }
  });
});

test.describe("order-level Mark as paid: the answer is lost", () => {
  async function pendingOrder(request: APIRequestContext, fx: Fixture) {
    await addStock(request, fx);
    const tag = Math.random().toString(36).slice(2, 8);
    const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { email: `m4j.${tag}@example.com`, lineItems: [{ variantId: fx.variantAId, quantity: 1 }], shippingLine: { title: "Flat rate", price: "5.00" } });
    expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
    const done = await engine(request, fx.keys.owner, fx.orgId, "post", `/draft-orders/${idOf(made.json, "draftOrder", "id")}/complete`, { expectedVersion: made.json.draftOrder.version, paymentPending: true });
    expect(done.status, JSON.stringify(done.json)).toBeLessThan(300);
    return idOf(done.json, "order", "id");
  }

  test("M4j the payment reaches the engine, the answer is dropped: the page re-reads and says paid, with no uncaught error", async ({ page, request }) => {
    const fx = loadFixture();
    const id = await pendingOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await loseFirstAnswer(page, "**/api/admin/orders/*/mark-as-paid", "drop");
    await page.goto(`/orders/${id}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
    await expect(page.getByText(/could not confirm whether the payment went through/)).toBeVisible();
    expect(errors, "an uncaught error from the click").toEqual([]);
    expect(await paymentCount(request, fx, id)).toBe(1);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
  });

  test("M4j2 the request never reaches the engine: the same click again sends the same key and records one payment", async ({ page, request }) => {
    const fx = loadFixture();
    const id = await pendingOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const keys = await loseFirstAnswer(page, "**/api/admin/orders/*/mark-as-paid", "drop", "never");
    await page.goto(`/orders/${id}`);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page.getByText(/could not confirm whether the payment went through/)).toBeVisible();
    await expect(page.getByText(/Amount to collect/)).toBeVisible();
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
    expect(keys[1], "the second click used a new Idempotency-Key").toBe(keys[0]);
    expect(await paymentCount(request, fx, id)).toBe(1);
  });
});

test.describe("draft stale tabs", () => {
  test("M4k a draft changed in another tab: Mark as paid says so with a Reload, twice the same, and works after the reload", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    await page.goto(`/drafts/${draft.id}`);
    // Another tab changes the draft after this page read it.
    const seen = await draftOf(request, fx, draft.id);
    const bump = await request.patch(`${process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751"}/admin/v1/orgs/${fx.orgId}/draft-orders/${draft.id}`, {
      data: { note: "changed in another tab", expectedVersion: seen.version }, headers: { authorization: `Bearer ${fx.keys.owner}`, "idempotency-key": `lost-answer-${Math.random().toString(36).slice(2)}` },
    });
    expect(bump.status(), await bump.text()).toBeLessThan(300);
    const region = page.getByRole("region", { name: "Payment" });
    for (const attempt of [1, 2]) {
      await page.getByRole("button", { name: "Mark as paid" }).click();
      await expect(region.getByText("This draft changed since you opened it."), `click ${attempt}`).toBeVisible();
      expect(await region.innerText(), `click ${attempt}`).not.toMatch(RAW);
    }
    await region.getByRole("button", { name: "Reload" }).click();
    await expect(region.getByText("This draft changed since you opened it.")).toHaveCount(0);
    await page.getByRole("button", { name: "Mark as paid" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
    const state = await draftOf(request, fx, draft.id);
    expect(await paymentCount(request, fx, state.orderId!)).toBe(1);
  });

  test("M4l two tabs click Mark as paid at once: one order, one payment, and neither tab shows an engine code or a false 'waiting'", async ({ page, context, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const draft = await freshDraft(page, fx);
    const other = await context.newPage();
    await page.goto(`/drafts/${draft.id}`);
    await other.goto(`/drafts/${draft.id}`);
    await Promise.all([page.getByRole("button", { name: "Mark as paid" }).click(), other.getByRole("button", { name: "Mark as paid" }).click()]);
    await expect.poll(async () => (await draftOf(request, fx, draft.id)).status).toBe("completed");
    const orderId = (await draftOf(request, fx, draft.id)).orderId!;
    await expect.poll(async () => (await money(request, fx, orderId)).financialStatus).toBe("paid");
    expect(await paymentCount(request, fx, orderId), "payments on the order").toBe(1);
    for (const tab of [page, other]) {
      const main = tab.getByRole("main");
      // Each tab settles on the order's page, or on the draft's page reading what the order says; a tab may have to be reloaded to read the final state.
      await expect.poll(() => tab.url().includes("/orders/") || main.getByTestId("draft-completed").isVisible()).toBe(true);
      if (!tab.url().includes("/orders/")) await tab.reload();
      // The page streams in: wait for what it says before reading it (lesson 23).
      await expect.poll(() => tab.locator("body").innerText()).toMatch(/Paid|is paid/);
      const text = await tab.locator("body").innerText();
      expect(text).not.toMatch(RAW);
      expect(text).not.toMatch(/\.\./);
      await expect(main.getByTestId("draft-order-waiting")).toHaveCount(0);
    }
  });
});
