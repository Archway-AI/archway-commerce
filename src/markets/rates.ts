// Exchange rates: the port to a rates source, a stub adapter that builds the request a public rates API documents, the refresh that stores what
// the source answers, and the scheduler's route. No call leaves the process here: the default transport sends nothing, so a deployment with no
// source wired refreshes nothing and keeps the rates it has (set by hand with cm.exchange_rate.set).
//
// A rate is a pair's price at a time and from a source. The refresh never edits a row: it adds one, so every order can say which rate it used.
import { Hono } from "hono";
import { and, desc, eq, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import type { Db, Tx } from "../db/client.ts";
import { exchangeRates, markets, shops } from "../db/schema.ts";
import { hasBearer } from "../http/bearer.ts";
import { governed } from "../governance/run.ts";
import type { GovRuntime } from "../governance/run.ts";
import { GovernanceError } from "../governance/port.ts";
import type { Actor } from "../governance/port.ts";
import type { ConnectorResult } from "../connectors/ports.ts";
import { nullTransport, send } from "../connectors/stubs.ts";
import type { Transport } from "../connectors/stubs.ts";
import { queueSchedule, runShopSchedule } from "../ops/shop-schedule.ts";
import { formatRate, parseRate } from "./convert.ts";
import { storeRate } from "./admin.ts";

export type RatesAnswer = { source: string; asOf: Date; rates: Record<string, string> };

export interface RatesPort {
  readonly provider: string;
  /** What one unit of `base` buys in each of `quotes`, as decimal text. A quote the source does not know is left out. */
  latest(base: string, quotes: string[]): Promise<ConnectorResult<RatesAnswer>>;
}

const CODE = /^[A-Z]{3}$/;
const bad = (error: string): ConnectorResult<never> => ({ ok: false, error, retryable: false });

/** The shape of the free, key-less ECB-based rates API (api.frankfurter.dev, GET /v1/latest?base=USD&symbols=CAD,GBP) as its reference documents it; not exercised against it. */
export function frankfurterStub(transport: Transport = nullTransport): RatesPort {
  return {
    provider: "frankfurter",
    async latest(base, quotes) {
      if (!CODE.test(base) || !quotes.length || quotes.some((q) => !CODE.test(q) || q === base)) return bad("a base currency and other currencies to quote are required");
      const res = await send(transport, { url: `https://api.frankfurter.dev/v1/latest?base=${base}&symbols=${[...new Set(quotes)].sort().join(",")}`, headers: {}, method: "GET", body: null });
      if (!res.ok) return res;
      const body = res.body as { date?: string; rates?: Record<string, number | string> } | undefined;
      const rates: Record<string, string> = {};
      for (const [code, value] of Object.entries(body?.rates ?? {})) {
        const text = typeof value === "number" ? String(value) : value;
        try { if (CODE.test(code) && quotes.includes(code)) rates[code] = formatRate(parseRate(text)); } catch { /* an unreadable rate is left out */ }
      }
      return { ok: true, source: "frankfurter", asOf: body?.date ? new Date(`${body.date}T16:00:00Z`) : new Date(), rates };
    },
  };
}

/** A source that answers from a table: for tests and for a shop that keeps its rates by hand in one place. */
export function fixedRates(table: Record<string, string>, source = "fixed", asOf = () => new Date()): RatesPort {
  return {
    provider: source,
    async latest(_base, quotes) {
      return { ok: true, source, asOf: asOf(), rates: Object.fromEntries(quotes.filter((q) => table[q] !== undefined).map((q) => [q, table[q]])) };
    },
  };
}

/** A rate that moves more than this between two refreshes is held back for a person (a bad feed or a typo is worse than a day-old rate). */
export const MAX_MOVE_PERCENT = 25;
/** The refresh route runs every 15 minutes and refreshes a shop only when its newest rate is older than this. */
export const REFRESH_AFTER_HOURS = 6;

export type RefreshOutcome = { orgId: string; stored: string[]; held: { currency: string; reason: string }[]; missing: string[]; skipped?: "fresh" | "no markets" | "source failed"; error?: string };

/** The foreign currencies the shop's enabled markets sell in, and the shop's own. */
async function currenciesOf(q: Db | Tx, orgId: string) {
  const [shop] = await q.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const rows = await q.selectDistinct({ currency: markets.currency }).from(markets).where(and(eq(markets.orgId, orgId), eq(markets.enabled, true), eq(markets.isPrimary, false)));
  const base = shop?.currency.trim() ?? "";
  return { base, quotes: rows.map((r) => r.currency.trim()).filter((c) => c !== base).sort() };
}

/** Due when any pair has no rate yet, or its newest rate is older than REFRESH_AFTER_HOURS. */
async function refreshDue(db: Db, orgId: string, base: string, quotes: string[], now: Date): Promise<boolean> {
  const newest = await db.select({ quote: exchangeRates.quoteCurrency, at: sql<Date>`max(${exchangeRates.fetchedAt})` }).from(exchangeRates)
    .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.baseCurrency, base))).groupBy(exchangeRates.quoteCurrency);
  const age = new Map(newest.map((n) => [n.quote.trim(), new Date(n.at).getTime()]));
  return quotes.some((q) => !age.has(q) || now.getTime() - age.get(q)! > REFRESH_AFTER_HOURS * 3_600_000);
}

/** Fetches and stores the rates one shop's markets need. `force` ignores how fresh the stored ones are. */
export async function refreshRates(db: Db, port: RatesPort, orgId: string, opts: { force?: boolean; now?: Date } = {}): Promise<RefreshOutcome> {
  const now = opts.now ?? new Date();
  const { base, quotes } = await currenciesOf(db, orgId);
  const out: RefreshOutcome = { orgId, stored: [], held: [], missing: [] };
  if (!quotes.length) return { ...out, skipped: "no markets" };
  if (!opts.force && !(await refreshDue(db, orgId, base, quotes, now))) return { ...out, skipped: "fresh" };
  const answer = await port.latest(base, quotes);
  if (!answer.ok) return { ...out, skipped: "source failed", error: answer.error };
  for (const quote of quotes) {
    const rate: string | undefined = answer.rates[quote];
    if (rate === undefined) { out.missing.push(quote); continue; }
    const stored = await withTx(db, async (tx) => {
      const [last] = await tx.select({ rate: exchangeRates.rate }).from(exchangeRates)
        .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.baseCurrency, base), eq(exchangeRates.quoteCurrency, quote)))
        .orderBy(desc(exchangeRates.fetchedAt)).limit(1);
      if (last) {
        const was = Number(last.rate), is = Number(rate);
        const move = Math.abs(is - was) / was * 100;
        if (move > MAX_MOVE_PERCENT) return { held: `${quote} moved ${move.toFixed(1)}% since the last rate (${formatRate(parseRate(last.rate))} to ${rate}); a person has to confirm it with cm.exchange_rate.set` };
      }
      await storeRate(tx, orgId, base, quote, rate, answer.source, answer.asOf);
      return { held: null };
    }, { orgId });
    if (stored.held !== null) out.held.push({ currency: quote, reason: stored.held });
    else out.stored.push(quote);
  }
  return out;
}

/** Who the scheduler is to governance: a named system actor, never a person. Level 2 (act and notify) lets it run; a shop can tighten the rule. */
const SCHEDULER: Omit<Actor, "orgId"> = { kind: "agent", id: "system:exchange-rates", display: "Exchange-rate scheduler", role: "agent", onBehalfOf: "system:exchange-rates" };
/** One request per shop per quarter hour: the route runs every 15 minutes, and a retried tick replays the request it made. */
const TICK_MS = 15 * 60_000;

/**
 * Every shop that sells in a foreign currency, refreshed when due. The write is the governed action cm.exchange_rate.refresh, the same one the admin
 * route plans, so the shop's policy decides it and a receipt records it.
 */
export function refreshAll(rt: GovRuntime, opts: { now?: Date; orgId?: string } = {}) {
  return boundTo(opts.orgId, () => refreshAllOnce(rt, opts));
}

async function refreshAllOnce(rt: GovRuntime, opts: { now?: Date; orgId?: string }) {
  const now = opts.now ?? new Date();
  // A deployment pinned to one shop (the payments shop) refreshes only that shop's rates, as its other scheduler jobs walk only its rows.
  const orgs = await rt.db.selectDistinct({ orgId: markets.orgId }).from(markets)
    .where(and(eq(markets.enabled, true), eq(markets.isPrimary, false), opts.orgId ? eq(markets.orgId, opts.orgId) : undefined));
  const total = { shops: orgs.length, stored: 0, held: 0, failed: 0, denied: 0, waiting: 0 };
  for (const { orgId } of orgs) {
    const { base, quotes } = await currenciesOf(rt.db, orgId);
    if (!quotes.length || !(await refreshDue(rt.db, orgId, base, quotes, now))) continue;
    const slot = new Date(Math.floor(now.getTime() / TICK_MS) * TICK_MS).toISOString();
    try {
      const out = await governed(rt, { action: "cm.exchange_rate.refresh", params: {}, actor: { ...SCHEDULER, orgId }, idempotencyKey: `cm.exchange_rate.refresh:${orgId}:${slot}` });
      if (out.kind !== "executed") { total.waiting++; continue; }
      const refresh = (out.result.body as { refresh: RefreshOutcome }).refresh;
      total.stored += refresh.stored.length;
      total.held += refresh.held.length;
    } catch (error) {
      if (error instanceof GovernanceError && error.status === 403) total.denied++;
      else total.failed++;
    }
  }
  return total;
}

/** `GET|POST /internal/markets/refresh-rates`, bearer = CRON_SECRET. Without a rates source it does nothing and says so. */
export function ratesRoutes(rt: GovRuntime, port: () => RatesPort | undefined, cronSecret: string | undefined, org?: string | (() => string | undefined)): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], "/internal/markets/refresh-rates", async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    const orgId = typeof org === "function" ? org() : org;
    const source = port();
    if (!source) return c.json({ enabled: false, shops: 0, stored: 0, held: 0, failed: 0, denied: 0, waiting: 0 });
    if (orgId) return c.json({ enabled: true, ...(await refreshAll(rt, { orgId })) });
    const schedule = queueSchedule(rt.db, c.req.path, sql`exists (
      select 1 from ${markets} where ${markets.orgId} = shop.org_id and ${markets.enabled} and not ${markets.isPrimary}
    )`);
    const now = new Date();
    const batch = await runShopSchedule(schedule, orgId => refreshAll(rt, { orgId, now }));
    const total = { shops: 0, stored: 0, held: 0, failed: 0, denied: 0, waiting: 0 };
    for (const attempt of batch.attempts) {
      if ("error" in attempt) { total.failed++; continue; }
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += attempt.value[key];
    }
    return c.json({ enabled: true, ...total });
  });
  return app;
}
