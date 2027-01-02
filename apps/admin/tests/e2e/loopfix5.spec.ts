import { expect, test, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { engine, freshPaidOrder, loadFixture, signIn, stripePaidOrder, type Fixture } from "./helpers.ts";

// LOOPFIX5: the fifth review (VLOOPFIX4) found a way to send a refund twice and two ways to leave a merchant locked, all on the held key of an unknown outcome.
//   F1   storage full: setItem threw, getItem answered null, and the hold was read as "no hold": the next press minted a new key and refunded twice.
//   FU1  the engine refused a replay without naming a request (the order had moved on), so the tab stayed locked with no way out but a fresh tab.
//   FU2  the hold was one slot per tab: the next person to sign in inherited the banner, the amount and the key, and the body (notes included) stayed readable.
//   FU3  Return's key was made from the order NUMBER, which two shops share.
// Every test runs in a production build against the real engine and counts the refund rows the engine holds. "late" is a request that never left the
// browser and reaches the engine later; "fwd" reaches the engine and loses its answer.

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const ORIGIN = process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3751";

async function refundRows(request: APIRequestContext, fx: Fixture, orderId: string) {
  const j = (await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${orderId}`)).json;
  return ((j.refunds ?? []) as { amountMinor: string; status: string }[]).filter((r) => r.status !== "failed").map((r) => Number(r.amountMinor)).sort((a, b) => a - b);
}

type Seen = { keys: string[]; first: Request | null; body: string | null };

/** Every POST to `glob` is recorded by its Idempotency-Key; the first one is lost (reaches the engine first when `fwd`). */
async function loseFirst(page: Page, glob: string, mode: "fwd" | "late"): Promise<Seen> {
  const seen: Seen = { keys: [], first: null, body: null };
  await page.route(glob, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    seen.keys.push(route.request().headers()["idempotency-key"] ?? "");
    if (seen.keys.length === 1) {
      seen.first = route.request();
      seen.body = route.request().postData();
      if (mode === "fwd") await route.fetch();
      return route.abort("failed");
    }
    return route.continue();
  });
  return seen;
}

const landLate = async (page: Page, seen: Seen) =>
  (await page.request.post(seen.first!.url(), { headers: { "content-type": "application/json", "idempotency-key": seen.keys[0] ?? "", origin: ORIGIN }, data: seen.body ?? "{}" })).status();

// Refunds are made on the Refund page (/orders/:id/refund); the refund dialog went in ce85d68b. A refund of an amount alone needs a reason.
async function openRefund(page: Page, orderId: string, amount?: string, reason = "Return") {
  await page.goto(`/orders/${orderId}/refund`);
  const main = page.getByRole("main");
  const amountBox = main.getByRole("textbox", { name: /^Refund amount/ });
  await expect(amountBox).toBeVisible();
  await main.getByLabel("Reason for refund").fill(reason);
  if (amount !== undefined) await amountBox.fill(amount);
  return amountBox;
}
/** Presses "Refund $<amount>" and confirms it in the dialog. */
async function sendRefund(page: Page) {
  await page.getByRole("main").locator('button[data-archway-action="cm.payment.refund"]').click();
  await page.getByRole("dialog").getByRole("button", { name: /^Refund \$/ }).click();
}
/** A refund the engine confirmed takes the page back to the order. */
const backOnOrder = (page: Page, orderId: string) => expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`));
const unknown = (page: Page) => page.getByTestId("outcome-unknown");

const held = (page: Page) => page.evaluate(() => Object.entries(sessionStorage).filter(([k]) => k.startsWith("archway.held:")));

test.describe("F1 storage that is full still holds the key", () => {
  // getItem answers, setItem throws: the browser's quota is used up. `blocked`: the property itself throws (storage disabled by policy).
  const MODES = {
    full: () => { const orig = Storage.prototype.setItem; Storage.prototype.setItem = function (k: string, v: string) { if (this === window.sessionStorage) throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); return orig.call(this, k, v); }; },
    blocked: () => { Object.defineProperty(window, "sessionStorage", { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } }); },
  } as const;
  for (const mode of ["full", "blocked"] as const) {
    test(`F1 ${mode}: the refund's answer is lost, the page stays open, the merchant presses again: one key, one refund`, async ({ page, request }) => {
      const fx = loadFixture();
      const order = await stripePaidOrder(request, fx);
      await page.addInitScript(MODES[mode]);
      await signIn(page, fx.keys.owner);
      const seen = await loseFirst(page, `**/api/admin/orders/${order.id}/refunds`, "late");
      await openRefund(page, order.id, mode === "full" ? "1.11" : "1.12");
      await sendRefund(page);
      await expect(unknown(page)).toBeVisible();
      await sendRefund(page);
      await backOnOrder(page, order.id);
      expect(seen.keys.length).toBe(2);
      expect(seen.keys[1], "the second press sent the first press's key").toBe(seen.keys[0]);
      await landLate(page, seen);
      expect((await refundRows(request, fx, order.id)).length, "refund rows the engine holds").toBe(1);
    });
  }
});

test.describe("FU1 a held request the engine can no longer make has a way out", () => {
  test("R the refund never arrived; another person refunds 20.00 meanwhile: the merchant is told what the engine said, can start over, and the order is refunded once more, not twice", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await loseFirst(page, `**/api/admin/orders/${order.id}/refunds`, "late");
    await openRefund(page, order.id, "30.00");
    await sendRefund(page);
    await expect(unknown(page)).toBeVisible();
    const elsewhere = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${order.id}/refunds`, { amountMinor: 2000, reason: "requested_by_customer" });
    expect(elsewhere.status, JSON.stringify(elsewhere.json)).toBe(201);

    // The order was re-read: 30.00 no longer fits in what is left (25.00), so what the merchant sent can never be made as sent.
    // The Refund page does not fill the form back in from the hold; the merchant sets it back to what was sent, as the banner asks.
    const amount = await openRefund(page, order.id, "30.00");
    await expect(unknown(page)).toBeVisible();
    await expect(page.getByTestId("start-over"), "the page shows the held refund no longer fits").toBeVisible();

    // Pressing it anyway is refused by the engine, which has no request under the key: the sentence says so and nothing is refunded.
    await sendRefund(page);
    await expect(unknown(page)).toContainText(/left to refund/);
    const said = clean(await unknown(page).innerText());
    expect(said).toMatch(/The engine has no record of the refund from your earlier try\. Press Start over to make a new request\./);
    expect(said, "it must not call the engine's own answer someone else's").not.toMatch(/not the engine's answer/);
    expect(said).not.toMatch(/the same request is sent, so it cannot happen twice/);
    expect(seen.keys.length).toBe(2);
    expect(seen.keys[1]).toBe(seen.keys[0]);
    expect(await refundRows(request, fx, order.id)).toEqual([2000]);

    // A different amount is not sent while the held request is open, and the way out is named beside that.
    await amount.fill("25.00");
    await sendRefund(page);
    await expect(unknown(page)).toContainText(/was not sent.*Start over/);
    await expect(page.getByTestId("start-over")).toBeVisible();
    expect(seen.keys.length).toBe(2);

    // Start over lets go of the held request. The form is the order's own again; a new request gets a new key and is made once.
    await page.getByTestId("start-over").click();
    await expect(unknown(page)).toHaveCount(0);
    expect(await held(page)).toEqual([]);
    await expect(amount).toHaveValue("25.00");
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(seen.keys.length).toBe(3);
    expect(seen.keys[2]).not.toBe(seen.keys[0]);
    expect(await refundRows(request, fx, order.id)).toEqual([2000, 2500]);

    // The request that was late reaches the engine now: there is nothing left to refund, so it is refused, and no tab is locked.
    expect(await landLate(page, seen)).toBe(409);
    expect(await refundRows(request, fx, order.id)).toEqual([2000, 2500]);
    await openRefund(page, order.id);
    await expect(unknown(page)).toHaveCount(0);
    await expect(page.getByTestId("start-over")).toHaveCount(0);
  });

  test("R2 the refund never arrived; another person refunds 20.00 meanwhile and 10.00 still fits: no way out is offered, and pressing again sends the same key once", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await loseFirst(page, `**/api/admin/orders/${order.id}/refunds`, "late");
    await openRefund(page, order.id, "10.00");
    await sendRefund(page);
    await expect(unknown(page)).toBeVisible();
    expect((await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${order.id}/refunds`, { amountMinor: 2000, reason: "requested_by_customer" })).status).toBe(201);
    // The Refund page does not fill the form back in from the hold; the merchant sets it back to what was sent.
    await openRefund(page, order.id, "10.00");
    await expect(unknown(page)).toBeVisible();
    // Starting over here would make a second 10.00 while the first may still arrive: a hold that can still be made as sent has no such button.
    await expect(page.getByTestId("start-over")).toHaveCount(0);
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(seen.keys[1]).toBe(seen.keys[0]);
    await landLate(page, seen);
    expect(await refundRows(request, fx, order.id)).toEqual([1000, 2000]);
  });

  test("R3 a 429 from the front door is not the engine's answer: the key stays and no way out is offered", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    let n = 0;
    const keys: string[] = [];
    await page.route(`**/api/admin/orders/${order.id}/refunds`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().headers()["idempotency-key"] ?? "");
      n += 1;
      if (n === 1) { await route.fetch(); return route.abort("failed"); }
      if (n === 2) return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "Too many requests." }) });
      return route.continue();
    });
    await openRefund(page, order.id, "1.21");
    await sendRefund(page);
    await expect(unknown(page)).toBeVisible();
    await sendRefund(page);
    await expect(unknown(page)).toContainText(/Too many requests/);
    await expect(page.getByTestId("start-over")).toHaveCount(0);
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(new Set(keys).size).toBe(1);
    expect(await refundRows(request, fx, order.id)).toEqual([121]);
  });
});

test.describe("FU2 a hold belongs to the person who made it", () => {
  const NOTE = "customer said the card was stolen";

  test("X staff B signs in in the same tab after the owner's refund was lost: B sees no hold, sends no owner key, and the note is not left readable", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await loseFirst(page, `**/api/admin/orders/${order.id}/refunds`, "fwd");
    await openRefund(page, order.id, "10.00", NOTE);
    await sendRefund(page);
    await expect(unknown(page)).toBeVisible();
    expect(await held(page), "the owner's hold is kept while the owner is signed in").toHaveLength(1);

    // The owner leaves; staff B signs in in the same tab.
    await signIn(page, fx.keys.staff);
    for (const [, value] of await held(page)) expect(value, "no readable body or note outlives the sign-out").not.toMatch(/stolen|amountMinor/);
    const amount = await openRefund(page, order.id);
    await expect(unknown(page)).toHaveCount(0);
    // The page offers what is left after the owner's 10.00 (the dialog used to fill it in as the amount; the page says it beside the field).
    await expect(page.getByText("$35.00 available for refund")).toBeVisible();
    await amount.fill("1.00");
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(seen.keys.length, "the owner's first try and B's press").toBe(2);
    expect(seen.keys[1], "B did not send the owner's key").not.toBe(seen.keys[0]);
    expect(await refundRows(request, fx, order.id)).toEqual([100, 1000]);

    // The owner signs in again in the same tab: the request is still held for the owner, and sending it again finds it. One refund of 10.00.
    await signIn(page, fx.keys.owner);
    await openRefund(page, order.id, "10.00", NOTE);
    await expect(unknown(page)).toBeVisible();
    await sendRefund(page);
    await backOnOrder(page, order.id);
    expect(seen.keys[2]).toBe(seen.keys[0]);
    expect(await refundRows(request, fx, order.id)).toEqual([100, 1000]);
  });

  test("X2 the owner signs back in and cannot remember what was sent: the earlier try says so, and Start over is offered only then", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);
    await signIn(page, fx.keys.owner);
    const seen = await loseFirst(page, `**/api/admin/orders/${order.id}/refunds`, "fwd");
    await openRefund(page, order.id, "10.00", NOTE);
    await sendRefund(page);
    await expect(unknown(page)).toBeVisible();
    await signIn(page, fx.keys.owner);
    const amount = await openRefund(page, order.id);
    await expect(unknown(page)).toBeVisible();
    await expect(page.getByTestId("start-over"), "nothing says the held request is settled").toHaveCount(0);
    // A different amount is not sent: the earlier try is still open, and its details are no longer on the screen.
    await amount.fill("9.00");
    await sendRefund(page);
    await expect(unknown(page)).toContainText(/was not sent/);
    await expect(page.getByTestId("start-over")).toBeVisible();
    expect(seen.keys.length).toBe(1);
    expect(await refundRows(request, fx, order.id)).toEqual([1000]);
  });
});

test.describe("FU3 the keys of a Return are made from the order's id", () => {
  test("F3r Return's Idempotency-Key and its hold are named by the order's id, not its number", async ({ page, request }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const order = await freshPaidOrder(request, fx, 1);
    const seen = await loseFirst(page, `**/api/admin/orders/${order.number}/returns`, "late");
    await page.goto(`/orders/${order.id}/return`);
    const main = page.getByRole("main");
    await main.getByRole("checkbox", { name: /^Return / }).click();
    await main.locator('button[data-archway-action="cm.return.request"]').click();
    await expect(main.getByTestId("outcome-unknown")).toBeVisible();
    expect(seen.keys[0]).toMatch(new RegExp(`^ui-return-${order.id}-`));
    const slots = (await held(page)).map(([k]) => k);
    expect(slots, "the hold is kept per order id").toHaveLength(1);
    expect(slots[0]).toMatch(new RegExp(`ui-return-${order.id}$`));
  });
});
