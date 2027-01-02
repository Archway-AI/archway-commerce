import { expect, test, type APIRequestContext, type Page, type Request, type Route } from "@playwright/test";
import { engine, freshPaidOrder, loadFixture, setRefundStatus, signIn, stripePaidOrder, type Fixture } from "./helpers.ts";

// LOOPFIX4: a lost answer is a fact about the ORDER, not about the form that sent it. The rule under test:
//   Once an action's outcome is unknown, the merchant's next try is the same request (same Idempotency-Key) however the page changed in between:
//   the dialog closed and reopened, the page reloaded, the session ended (401), or a proxy answered instead of the engine (403, 429).
//   The key is let go only when the engine answers about that request: done, or a refusal that names it.
// These are the findings of the third review (VLOOPFIX3), driven in a production build against the real engine. Every one of them makes a refund (or a
// payment) twice on the code before this round. A lost answer is made with `route.fetch()`: the request reaches the engine, the engine acts, and the browser
// is then given a dropped connection. "late" is the other half: the browser's request never leaves, and the same request (key, body, cookie) reaches
// the engine later, as a request that was slow on the network does.
// Each test makes its own order through Stripe, so it can refund it, and counts the refund rows the engine holds.

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const RAW = /in_progress|request_failed|request_rejected|Version conflict|current version is|executed_by_base|idempotency/i;

async function refundRows(request: APIRequestContext, fx: Fixture, orderId: string) {
  const j = (await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${orderId}`)).json;
  return ((j.refunds ?? []) as { amountMinor: string; status: string }[]).filter((r) => r.status !== "failed");
}

type Seen = { keys: string[]; first: Request | null; body: string | null };

/**
 * Every POST to `glob` is recorded by its Idempotency-Key. The first reaches the engine and loses its answer (`fwd`), or never leaves (`late`).
 * `then(n, route)` may answer a later POST itself (a 401 from the proxy, say); returning false lets it go through.
 */
async function interceptFirst(page: Page, glob: string, mode: "fwd" | "late", then?: (n: number, route: Route) => Promise<boolean>): Promise<Seen> {
  const seen: Seen = { keys: [], first: null, body: null };
  await page.route(glob, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    seen.keys.push(route.request().headers()["idempotency-key"] ?? "");
    const n = seen.keys.length;
    if (n === 1) {
      seen.first = route.request();
      seen.body = route.request().postData();
      if (mode === "fwd") await route.fetch();
      return route.abort("failed");
    }
    if (then && (await then(n, route))) return;
    return route.continue();
  });
  return seen;
}

/** The first request reaches the engine now, after the merchant has acted: same URL, key, body and cookie. */
async function landLate(page: Page, seen: Seen) {
  const res = await page.request.post(seen.first!.url(), {
    headers: { "content-type": "application/json", "idempotency-key": seen.keys[0] ?? "", origin: process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3751" },
    data: seen.body ?? "{}",
  });
  return res.status();
}

// Refunds are made on the Refund page (/orders/:id/refund); the refund dialog went in ce85d68b. A refund of an amount alone needs a reason.
async function openRefund(page: Page, orderId: string, amount: string) {
  await page.goto(`/orders/${orderId}/refund`);
  await fillRefund(page, amount);
}
async function fillRefund(page: Page, amount: string) {
  const main = page.getByRole("main");
  await main.getByLabel("Reason for refund").fill("Return");
  await main.getByRole("textbox", { name: /^Refund amount/ }).fill(amount);
}
/** Presses "Refund $<amount>" and confirms it in the dialog. */
async function sendRefund(page: Page) {
  await page.getByRole("main").locator('button[data-archway-action="cm.payment.refund"]').click();
  await page.getByRole("dialog").getByRole("button", { name: /^Refund \$/ }).click();
}
/** A refund the engine confirmed takes the page back to the order. */
const backOnOrder = (page: Page, orderId: string) => expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));

/** The Refund page has no dialog to close and reopen: the merchant goes back to the order and opens Refund again. The re-read is allowed to land first. */
async function leaveAndReturn(page: Page, orderId: string) {
  await page.waitForLoadState("networkidle");
  await page.getByRole("banner").getByRole("link", { name: /^Order #/ }).click();
  await expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));
  await page.getByRole("link", { name: "Refund", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/orders/${orderId}/refund$`));
}

/** Close the dialog the way a merchant does, then open it again through its #hash. The page's re-read after an unknown answer is allowed to land first. */
async function closeAndReopen(page: Page, hash: string) {
  await page.waitForLoadState("networkidle");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.evaluate((h) => { window.location.hash = h; }, hash);
  await expect(page.getByRole("dialog")).toBeVisible();
}

const sameKey = (keys: string[]) => new Set(keys).size === 1;

test.describe("a refusal that is not the engine's answer does not free the key (finding 1)", () => {
  test("F1a the session ends after a lost refund answer: the next click is told it is still unconfirmed, and after signing in again it is one refund", async ({ page, context, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await interceptFirst(page, `**/api/admin/orders/${order.id}/refunds`, "fwd");
    await openRefund(page, order.id, "1.53");
    await sendRefund(page);
    await expect(page.getByTestId("outcome-unknown")).toBeVisible();
    // The session ends (expiry, or a sign-out in another tab). The proxy answers 401; the engine is not asked.
    await context.clearCookies();
    await sendRefund(page);
    await expect(page.getByText(/Not signed in/)).toBeVisible();
    await expect.soft(page.getByTestId("outcome-unknown"), "a 401 is not an answer about the refund: it stays unconfirmed").toBeVisible({ timeout: 3000 });
    // The merchant signs in again in another tab, and presses the button in the first one.
    const tab2 = await context.newPage();
    await signIn(tab2, fx.keys.owner);
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect.soft(sameKey(seen.keys), `every click sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
    expect((await refundRows(request, fx, order.id)).length, "refund rows the engine holds").toBe(1);
  });

  for (const status of [403, 429]) {
    test(`F1b a ${status} from the proxy after a lost refund answer: the same key is sent again, one refund`, async ({ page, request }) => {
      const fx = loadFixture();
      const order = await stripePaidOrder(request, fx);
      await signIn(page, fx.keys.owner);
      const seen = await interceptFirst(page, `**/api/admin/orders/${order.id}/refunds`, "fwd", async (n, route) => {
        if (n !== 2) return false;
        await route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: status === 429 ? "Too many requests." : "Cross-site write refused." }) });
        return true;
      });
      await openRefund(page, order.id, "1.37");
      await sendRefund(page);
      await expect(page.getByTestId("outcome-unknown")).toBeVisible();
      await sendRefund(page);
      await expect.soft(page.getByTestId("outcome-unknown"), "a proxy's refusal is not an answer about the refund: it stays unconfirmed").toContainText(status === 429 ? /Too many requests/ : /Cross-site write refused/, { timeout: 3000 });
      await sendRefund(page);
      await backOnOrder(page, order.id);
      expect(seen.keys.length).toBe(3);
      expect.soft(sameKey(seen.keys), `every click sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
      expect((await refundRows(request, fx, order.id)).length, "refund rows the engine holds").toBe(1);
    });
  }
});

test.describe("an unknown outcome belongs to the order, not to the dialog (findings 2, 3 and 4)", () => {
  // "close-reopen": the Refund page has no dialog to close, so the merchant leaves the page for the order and opens Refund again.
  for (const arm of ["close-reopen", "reload"] as const) {
    test(`F2 ${arm}: the refund's request is late; the merchant tries again; the late request arrives: one refund`, async ({ page, request }) => {
      const fx = loadFixture();
      const order = await stripePaidOrder(request, fx);
      await signIn(page, fx.keys.owner);
      const seen = await interceptFirst(page, `**/api/admin/orders/${order.id}/refunds`, "late");
      await openRefund(page, order.id, "1.37");
      await sendRefund(page);
      await expect(page.getByTestId("outcome-unknown")).toBeVisible();
      if (arm === "close-reopen") {
        await leaveAndReturn(page, order.id);
      } else {
        await page.reload();
      }
      await fillRefund(page, "1.37");
      await expect.soft(page.getByTestId("outcome-unknown"), "the earlier try is still unconfirmed when the page opens again").toContainText(/could not be confirmed/, { timeout: 3000 });
      await sendRefund(page);
      await backOnOrder(page, order.id);
      // The request the browser thought it had lost now reaches the engine: it finds the refund the second try made.
      await landLate(page, seen);
      expect.soft(sameKey(seen.keys), `both tries sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
      expect((await refundRows(request, fx, order.id)).length, "refund rows the engine holds").toBe(1);
    });
  }

  test("F4 the refund was made and its answer lost; the merchant closes the dialog, opens it again and presses the button: one refund", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await interceptFirst(page, `**/api/admin/orders/${order.id}/refunds`, "fwd");
    await openRefund(page, order.id, "1.41");
    await sendRefund(page);
    await expect(page.getByTestId("outcome-unknown")).toBeVisible();
    await expect.poll(async () => (await refundRows(request, fx, order.id)).length, { message: "the engine made the refund" }).toBe(1);
    // The Refund page has no dialog to close: the merchant leaves for the order and opens Refund again.
    await leaveAndReturn(page, order.id);
    await fillRefund(page, "1.41");
    await expect.soft(page.getByTestId("outcome-unknown"), "the earlier try is still unconfirmed when the page opens again").toBeVisible({ timeout: 3000 });
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect.soft(sameKey(seen.keys), `both tries sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
    expect((await refundRows(request, fx, order.id)).length, "refund rows the engine holds").toBe(1);
  });

  test("F2c Cancel and Return keep their key across close and reopen too", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    // Cancel uses "late" (not yet applied on engine): once an order is cancelled on the engine, the page hides the Cancel panel by design.
    const cancelled = await freshPaidOrder(request, fx, 1);
    const cancelKeys = await interceptFirst(page, `**/api/admin/orders/${cancelled.id}/cancel`, "late");
    await page.goto(`/orders/${cancelled.id}#cancel`);
    let dialog = page.getByRole("dialog");
    await dialog.locator('button[data-archway-action="cm.order.cancel"]').click();
    await expect(dialog.getByTestId("outcome-unknown")).toBeVisible();
    await closeAndReopen(page, "cancel");
    dialog = page.getByRole("dialog");
    await expect.soft(dialog.getByTestId("outcome-unknown")).toBeVisible({ timeout: 3000 });
    const secondCancel = page.waitForResponse((r) => r.url().includes(`/orders/${cancelled.id}/cancel`) && r.request().method() === "POST");
    await dialog.locator('button[data-archway-action="cm.order.cancel"]').click();
    expect((await secondCancel).status()).toBe(200);
    await expect.poll(() => cancelKeys.keys.length).toBe(2);
    expect.soft(sameKey(cancelKeys.keys), `Cancel sent one key: ${cancelKeys.keys.map((k) => k.slice(-8))}`).toBe(true);
    await landLate(page, cancelKeys);
    const afterCancel = (await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${cancelled.id}`)).json.order;
    expect(afterCancel.status).toBe("cancelled");

    // Return lives on its own page (/orders/:id/return): leave to the order and open Return again, as Refund does.
    const returned = await freshPaidOrder(request, fx, 1);
    const returnKeys = await interceptFirst(page, `**/api/admin/orders/${returned.number}/returns`, "fwd");
    await page.goto(`/orders/${returned.id}/return`);
    const main = page.getByRole("main");
    await main.getByRole("checkbox", { name: /^Return / }).click();
    await main.locator('button[data-archway-action="cm.return.request"]').click();
    await expect(main.getByTestId("outcome-unknown")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByRole("banner").getByRole("link", { name: `#${returned.number}` }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${returned.id}$`));
    await page.goto(`/orders/${returned.id}/return`);
    await expect.soft(main.getByTestId("outcome-unknown")).toBeVisible({ timeout: 3000 });
    await main.getByRole("checkbox", { name: /^Return / }).click();
    const secondReturn = page.waitForResponse((r) => r.url().includes(`/orders/${returned.number}/returns`) && r.request().method() === "POST");
    await main.locator('button[data-archway-action="cm.return.request"]').click();
    expect((await secondReturn).status()).toBeLessThan(300);
    await expect.poll(() => returnKeys.keys.length).toBe(2);
    expect.soft(sameKey(returnKeys.keys), `Return sent one key: ${returnKeys.keys.map((k) => k.slice(-8))}`).toBe(true);
    const orderReturns = ((await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${returned.id}`)).json.returns ?? []) as unknown[];
    expect(orderReturns.length, "return rows the engine holds").toBe(1);
  });

  test("F3 a page reload after a lost Archive request still holds the key, and says so", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const order = await freshPaidOrder(request, fx, 1);
    const seen = await interceptFirst(page, `**/api/admin/orders/${order.id}/close`, "late");
    await page.goto(`/orders/${order.id}#archive`);
    let dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Archive order" }).click();
    await expect(dialog.getByTestId("outcome-unknown")).toBeVisible();
    await page.reload();
    dialog = page.getByRole("dialog");
    await expect.soft(dialog.getByTestId("outcome-unknown")).toContainText(/could not be confirmed/, { timeout: 3000 });
    await dialog.getByRole("button", { name: "Archive order" }).click();
    await expect(dialog.getByText(/Order #\d+ archived/)).toBeVisible();
    expect(seen.keys.length).toBe(2);
    expect.soft(sameKey(seen.keys), `both tries sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
  });
});

test.describe("a refund the engine has not settled is shown, and taken off what can be refunded (multi-tab, finding 3)", () => {
  test("F3m a second tab that opens the order after the first tab's refund is pending sees it, and Refundable is net of it", async ({ page, context, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    await setRefundStatus(request, "pending");
    try {
      await openRefund(page, order.id, "12.00");
      await expect(page.getByRole("main").getByText("$45.00 available for refund")).toBeVisible();
      await sendRefund(page);
      // A refund still pending at the provider stays on the refund page with its recovery panel instead of redirecting away.
      await expect(page.getByRole("region", { name: "Pending provider refund" })).toBeVisible();
    } finally {
      await setRefundStatus(request, "succeeded");
    }
    const rows = await refundRows(request, fx, order.id);
    expect(rows.map((r) => `${r.status}/${r.amountMinor}`), "the engine's order view carries the refund while it is pending").toEqual(["pending/1200"]);
    // Another tab (another device, in effect: its own sessionStorage) opens the order.
    const tab2 = await context.newPage();
    await tab2.goto(`/orders/${order.id}`);
    await expect(tab2.getByRole("main").getByTestId("refund-pending")).toContainText("$12.00");
    // The Refund page names no settling refund itself; the order page's "Refund pending" row above is where the merchant sees it.
    await tab2.goto(`/orders/${order.id}/refund`);
    await expect(tab2.getByRole("main").getByText("$33.00 available for refund")).toBeVisible();
  });
});

test.describe("the edit commit (finding 5)", () => {
  test("F5 the commit reaches the engine and its answer is lost: no uncaught error, the page says it could not confirm and never prints an engine code, and the order is edited once", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const order = await freshPaidOrder(request, fx, 2, "B");
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const seen = await interceptFirst(page, "**/api/admin/edit-sessions/*/commit", "fwd");
    await page.goto(`/orders/${order.id}/edit`);
    const main = page.getByRole("main");
    await expect(main.getByText("New total")).toBeVisible();
    await main.getByLabel("Add a product").fill("Tee");
    await main.getByRole("button", { name: /Heavyweight Cotton Tee/ }).first().click();
    await expect(main.getByText("Amount to collect")).toBeVisible();
    await main.getByRole("button", { name: "Update order" }).click();
    await expect.soft(page.getByTestId("outcome-unknown")).toContainText(/could not confirm whether the order update went through/, { timeout: 3000 });
    // The next click sends the same request. The engine looks the key up before it reads the edit's terms (LOOPFIX5 FU1), so it recognises the retry of a
    // commit that already ran and answers with that commit: the page moves on to the edited order, with no conflict to explain.
    await page.getByRole("button", { name: "Update order" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));
    expect.soft(sameKey(seen.keys), `both clicks sent one key: ${seen.keys.map((k) => k.slice(-8))}`).toBe(true);
    expect(clean(await page.locator("main").innerText())).not.toMatch(RAW);
    expect(errors, "no uncaught error").toEqual([]);
    await expect(page.getByText(/Order edited by/)).toBeVisible();
    const edits = (await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${order.id}`)).json.edits as unknown[];
    expect(edits.length, "edits the engine holds").toBe(1);
  });
});

test.describe("one key per action (finding 6)", () => {
  test("F6 Archive's answer is lost and the dialog now offers Unarchive: Unarchive is its own request, with its own key", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const order = await freshPaidOrder(request, fx, 1);
    const sent: { path: string; key: string }[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && /\/orders\/[^/]+\/(open|close)$/.test(r.url())) sent.push({ path: r.url().split("/").pop()!, key: r.headers()["idempotency-key"] ?? "" }); });
    await interceptFirst(page, `**/api/admin/orders/${order.id}/close`, "fwd");
    await page.goto(`/orders/${order.id}#archive`);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Archive order" }).click();
    await expect(dialog.getByTestId("outcome-unknown")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Unarchive order" })).toBeVisible();
    await dialog.getByRole("button", { name: "Unarchive order" }).click();
    await expect(dialog.getByText(/Order #\d+ unarchived/)).toBeVisible();
    expect(sent.map((s) => s.path)).toEqual(["close", "open"]);
    expect.soft(sent[1]!.key, "Unarchive used the Archive key").not.toBe(sent[0]!.key);
    expect.soft(sent[1]!.key).toMatch(/^ui-open-/);
    expect(clean(await dialog.innerText())).not.toMatch(RAW);
    const closedAt = (await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${order.id}`)).json.order.closedAt ?? null;
    expect(closedAt, "the order is open again").toBeNull();
  });
});
