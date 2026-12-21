// M7 (SECURITY-REVIEW.md): a checkout session id is the key to its receipt, so it never reaches a log line, whatever wrote the line and
// whether or not the request was a recovery request.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import { logger, runInScope, setLogSink } from "./log.ts";
import { onServerError, requestLogging } from "./http.ts";

const SESSION = "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ";

class Unreachable extends FakeStripe {
  override async retrieveSession(id: string): Promise<never> { throw new Error(`No such checkout.session: '${id}'`); }
}

describe("session ids stay out of logs (M7)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let lines: string[];
  let restore: () => void;
  before(async () => { t = await testDatabase("sesslog"); shop = await seedShop(t.db, { stockA: 5 }); });
  after(async () => { restore?.(); await t.drop(); });
  const capture = () => { lines = []; restore?.(); restore = setLogSink((line) => { lines.push(line); }); };

  test("fields and text of any log line, in or out of a request, are scrubbed", () => {
    capture();
    logger.warn("some.worker", { sessionId: SESSION, reason: `Stripe said: No such session '${SESSION}'` });
    logger.error("some.job", new Error(`failed for ${SESSION}`), { checkoutId: "c1" });
    runInScope({ requestId: "r1" }, () => logger.info("in.a.request", { note: `see ${SESSION}_secret_abcdef` }));
    assert.equal(lines.length, 3);
    for (const line of lines) assert.equal(line.includes("cs_test_"), false, line);
    assert.match(lines[0], /"checkoutId"|"reason"/);
    assert.match(lines[1], /"checkoutId":"c1"/, "the internal checkout id still correlates");
  });

  test("a failed session lookup on the thank-you page logs no session id, and the request line does not either", async () => {
    capture();
    const ok = new FakeStripe();
    const started = await beginCheckout(new Hono().route("/", checkoutRoutes(t.db, fakeDeps(ok))), shop, ok, [{ variant: shop.B, quantity: 1 }]);
    const broken = new Unreachable();
    const app = new Hono();
    app.use("*", requestLogging());
    app.onError(onServerError);
    app.route("/", checkoutRoutes(t.db, fakeDeps(broken)));
    capture();
    const res = await app.request(`/orders/thanks?session_id=${started.sessionId}`);
    assert.ok([200, 404, 503].includes(res.status), String(res.status));
    assert.ok(lines.some((l) => l.includes("checkout.thanks.session_lookup_failed")), "the failure was logged");
    for (const line of lines) assert.equal(line.includes(started.sessionId), false, line);
  });

  test("the sweep logs a failure with the checkout id and no session id", async () => {
    capture();
    const ok = new FakeStripe();
    const app = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(ok)));
    const started = await beginCheckout(app, shop, ok, [{ variant: shop.B, quantity: 1 }]);
        await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 minute' where id = $1", [started.checkout.id]);
    capture();
    await sweepExpiredCheckouts(t.db, { stripe: new Unreachable() }).catch(() => {});
    assert.ok(lines.some((l) => l.includes("checkout.sweep") || l.includes("checkout.close")), `the sweep logged its failure: ${lines.join("\n")}`);
    for (const line of lines) assert.equal(line.includes(started.sessionId), false, line);
  });
});
