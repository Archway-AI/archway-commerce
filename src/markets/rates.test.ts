// The rates port (stub adapter on an injected transport, nothing leaves the process), the refresh that stores what it answers, and the cron route.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { recordingTransport } from "../connectors/contract.ts";
import { exchangeRates } from "../db/schema.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import type { Db } from "../db/client.ts";
import type { RatesPort } from "./rates.ts";
import { MAX_MOVE_PERCENT, REFRESH_AFTER_HOURS, fixedRates, frankfurterStub, ratesRoutes, refreshAll, refreshRates } from "./rates.ts";
import { marketWorld } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

const runtimeOf = (db: Db, rates?: RatesPort) => runtimeFor(db, standaloneGovernance(db), { rates });

describe("the rates port: stub adapter", () => {
  test("builds the request the public API documents and reads its answer", async () => {
    const t = recordingTransport(() => ({ date: "2026-12-05", rates: { CAD: 1.3712, GBP: 0.79 } }));
    const answer = await frankfurterStub(t.transport).latest("USD", ["GBP", "CAD"]);
    assert.equal(answer.ok, true);
    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0].url, "https://api.frankfurter.dev/v1/latest?base=USD&symbols=CAD,GBP");
    assert.equal(t.requests[0].method, "GET");
    if (answer.ok) {
      assert.deepEqual(answer.rates, { CAD: "1.3712", GBP: "0.79" });
      assert.equal(answer.source, "frankfurter");
      assert.equal(answer.asOf.toISOString(), "2026-12-05T16:00:00.000Z");
    }
  });

  test("with no transport wired it sends nothing, so it knows no rate", async () => {
    const answer = await frankfurterStub().latest("USD", ["CAD"]);
    assert.ok(answer.ok);
    if (answer.ok) assert.deepEqual(answer.rates, {});
  });

  test("refuses a malformed request before it sends, and passes a failing call through", async () => {
    const t = recordingTransport(() => ({ rates: {} }));
    const port = frankfurterStub(t.transport);
    assert.equal((await port.latest("usd", ["CAD"])).ok, false);
    assert.equal((await port.latest("USD", [])).ok, false);
    assert.equal((await port.latest("USD", ["USD"])).ok, false);
    assert.equal(t.requests.length, 0);
    t.failNext(503);
    assert.equal((await port.latest("USD", ["CAD"])).ok, false);
    t.failNext("throw");
    assert.equal((await port.latest("USD", ["CAD"])).ok, false);
  });

  test("leaves out a rate it cannot read, and a currency it was not asked for", async () => {
    const t = recordingTransport(() => ({ date: "2026-12-05", rates: { CAD: "abc", GBP: 0.79, EUR: 0.9 } }));
    const answer = await frankfurterStub(t.transport).latest("USD", ["CAD", "GBP"]);
    assert.ok(answer.ok && JSON.stringify(answer.rates) === JSON.stringify({ GBP: "0.79" }));
  });
});

describe("the refresh", () => {
  let w: MarketWorld;
  // The fixture's hand-set rates are stamped with the real clock, so the refresh clock starts there too.
  const T0 = new Date();
  const rows = async (quote: string) => (await w.db.select().from(exchangeRates).where(and(eq(exchangeRates.orgId, w.shop.orgId), eq(exchangeRates.quoteCurrency, quote)))).length;
  before(async () => { w = await marketWorld("rates"); });
  after(async () => { await w.done(); });

  test("stores a new row for each market currency, with its source and the time the source gave", async () => {
    const asOf = new Date(T0.getTime() - 3_600_000);
    const out = await refreshRates(w.db, fixedRates({ CAD: "1.37", GBP: "0.80" }, "unit-test", () => asOf), w.shop.orgId, { force: true, now: T0 });
    assert.deepEqual(out.stored.sort(), ["CAD", "GBP"]);
    const [row] = await w.db.select().from(exchangeRates).where(and(eq(exchangeRates.orgId, w.shop.orgId), eq(exchangeRates.quoteCurrency, "CAD"), eq(exchangeRates.source, "unit-test")));
    assert.equal(row.baseCurrency, "USD");
    assert.equal(Number(row.rate), 1.37);
    assert.equal(row.fetchedAt.toISOString(), asOf.toISOString());
    assert.equal(await rows("CAD"), 2, "the hand-set rate is kept: a refresh adds a row and edits none");
    assert.ok((await w.events("exchange_rates/update")).length >= 3);
  });

  test("does nothing while the newest rate is fresh, and refreshes when it is older than the limit", async () => {
    const port = fixedRates({ CAD: "1.38", GBP: "0.81" }, "later", () => new Date(T0.getTime() + 3_600_000 * (REFRESH_AFTER_HOURS + 1)));
    const fresh = await refreshRates(w.db, port, w.shop.orgId, { now: new Date(T0.getTime() + 3_600_000) });
    assert.equal(fresh.skipped, "fresh");
    assert.equal(await rows("CAD"), 2);
    const due = await refreshRates(w.db, port, w.shop.orgId, { now: new Date(T0.getTime() + 3_600_000 * (REFRESH_AFTER_HOURS + 1)) });
    assert.deepEqual(due.stored.sort(), ["CAD", "GBP"]);
    assert.equal(await rows("CAD"), 3);
  });

  test("holds back a rate that jumps, and a rate the source did not give", async () => {
    const jump = (100 + MAX_MOVE_PERCENT + 10) / 100;
    const out = await refreshRates(w.db, fixedRates({ CAD: String(1.38 * jump) }, "wild", () => new Date(T0.getTime() + 86_400_000)), w.shop.orgId, { force: true });
    assert.deepEqual(out.stored, []);
    assert.equal(out.held[0].currency, "CAD");
    assert.match(out.held[0].reason, /cm\.exchange_rate\.set/);
    assert.deepEqual(out.missing, ["GBP"]);
    assert.equal(await rows("CAD"), 3, "nothing was stored for the held rate");
  });

  test("a failing source stores nothing and says so", async () => {
    const down = { provider: "down", latest: async () => ({ ok: false as const, error: "503", retryable: true }) };
    const out = await refreshRates(w.db, down, w.shop.orgId, { force: true });
    assert.equal(out.skipped, "source failed");
    assert.equal(out.error, "503");
  });

  test("a shop with only its primary market has nothing to refresh", async () => {
    const all = await refreshAll(runtimeOf(w.db, fixedRates({})), { now: T0 });
    assert.equal(all.shops, 1);
  });
});

describe("the refresh route", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("ratesroute"); });
  after(async () => { await w.done(); });
  const ask = (app: Hono, secret?: string) => app.request("/internal/markets/refresh-rates", { method: "POST", headers: secret ? { authorization: `Bearer ${secret}` } : {} });

  test("needs the cron secret", async () => {
    const app = ratesRoutes(runtimeOf(w.db), () => undefined, "s3cret");
    assert.equal((await ask(app)).status, 401);
    assert.equal((await ask(app, "wrong")).status, 401);
  });

  test("with no rates source wired it does nothing and says so", async () => {
    const body = await (await ask(ratesRoutes(runtimeOf(w.db), () => undefined, "s3cret"), "s3cret")).json() as Record<string, unknown>;
    assert.deepEqual(body, { enabled: false, shops: 0, stored: 0, held: 0, failed: 0, denied: 0, waiting: 0 });
  });

  test("with a source it refreshes the shops that sell in other currencies", async () => {
    // A rate row cannot be aged (it is immutable), so a pair with no rate is the due case.
    await w.t.pool.query("delete from base.cm__exchange_rates where org_id = $1", [w.shop.orgId]);
    const port = fixedRates({ CAD: "1.37", GBP: "0.80" }, "route-test");
    const body = await (await ask(ratesRoutes(runtimeOf(w.db, port), () => port, "s3cret"), "s3cret")).json() as Record<string, number | boolean>;
    assert.equal(body.enabled, true);
    assert.equal(body.stored, 2);
    assert.equal(body.failed, 0);
  });
});
