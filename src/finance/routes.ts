// Finance reads under /admin/v1/orgs/:orgId/finance map Shopify “View payouts” to the finance scope, owner key or shared admin token.
// Denied finance reads return 403 with { error, userErrors: [{ field: null, message, code: "ACCESS_DENIED" }] }. Dispute evidence writes require a shop owner key.
// Stripe data refreshes after five minutes (sync.ts). Disputes come from the shop's own rows.
import type { Context, Hono } from "hono";
import { refusalBody, UserError, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { withReadOnlyOrgTx, type Db } from "../db/client.ts";
import { money } from "../format.ts";
import { credentialOf } from "../governance/auth.ts";
import type { Credential } from "../governance/auth.ts";
import { toCsv } from "../importer/csv.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, servesShop } from "../ops/payments-shop.ts";
import { evidenceAccess, registerEvidence, type EvidenceDeps } from "./dispute-evidence.ts";
import { FinanceError } from "./port.ts";
import type { Amount, FinancePort } from "./port.ts";
import {
  PAYOUT_CSV_HEADERS, TRANSACTION_CSV_HEADERS, disputeCounts, disputeFilter, disputeRefOf, findPayout, getDispute, listDisputes, listPayouts, listTransactions,
  pageOf, paypalTransactions, payoutDetail, payoutFilters, payoutHighlights, payoutRefOf, payoutsCsv, periodOf, periodTotals, transactionCsvRow, transactionFilters,
} from "./read.ts";
import { cachedBalance, ensureFresh, linkOrders, syncPayoutTransactions, transactionsDue } from "./sync.ts";
import type { Freshness } from "./sync.ts";

/** Who may read the shop's finances: the shared admin token, an owner, or a key an owner granted the `finance` scope (a staff person's or an agent's). */
export const mayReadFinance = (c: Credential): boolean => c.sharedToken || (c.actor.kind === "person" && c.actor.role === "owner") || c.scopes.includes("finance");

const DAY = 86_400_000;
const freshness = (f: Freshness) => ({ configured: f.configured, stale: f.stale, syncedAt: f.syncedAt?.toISOString() ?? null, lastError: f.lastError });
const moneyOf = (a: Amount) => money(a.amountMinor, a.currency);

export function registerFinanceRoutes(app: Hono, kit: AdminKit, deps: EvidenceDeps & { finance?: FinancePort; paymentsShop?: string }): void {
  const { org, read } = kit;
  const base = `${org}/finance`;
  const dashboard = () => deps.finance?.livemode ? "https://dashboard.stripe.com" : "https://dashboard.stripe.com/test";
  const query = (c: Context) => (key: string) => c.req.query(key);

  app.use(`${base}/*`, async (c, next) => {
    if (!mayReadFinance(credentialOf(c))) {
      const denied = new UserError(403, "Finance needs the shop's owner, the shared admin token, or a key with the finance scope", { code: "ACCESS_DENIED" });
      return c.json(refusalBody(denied), 403);
    }
    if (!servesShop(deps.paymentsShop, c.req.param("orgId") ?? "")) return c.json({ error: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }, 503);
    await next();
  });

  /** A CSV download; a caller mistake is answered in JSON like every other admin route. */
  const csv = (run: (db: Db, orgId: string, c: Context) => Promise<{ filename: string; body: string }>) => async (c: Context) => {
    try {
      const { filename, body } = await run(kit.db, uuid(c.req.param("orgId"), "orgId"), c);
      return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "private, no-store" } });
    } catch (error) {
      if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
      throw error;
    }
  };

  /** The payout the path names, with its transactions listed first if no listing has run since it last changed. Stripe failing there leaves the cache as is. */
  const openPayout = async (db: Db, orgId: string, c: Context) => {
    const ref = payoutRefOf(c.req.param("payoutId") ?? "");
    const finance = deps.finance;
    const row = ref && finance ? await findPayout(db, orgId, ref) : undefined;
    if (!row || !finance) throw new UserError(404, "Payout not found", { field: "payoutId" });
    if (transactionsDue(row)) {
      try {
        await syncPayoutTransactions(db, orgId, finance, row);
        await linkOrders(db, orgId);
      } catch (error) {
        if (!(error instanceof FinanceError)) throw error;
      }
    }
    return payoutDetail(db, orgId, row);
  };

  app.get(`${base}/summary`, read(async (db, orgId, c) => {
    const period = periodOf(query(c));
    const to = period.to ?? new Date();
    const window = { from: period.from ?? new Date(to.getTime() - 30 * DAY), to };
    return withReadOnlyOrgTx(db, orgId, async () => {
      const fresh = await ensureFresh(db, orgId, deps.finance);
      const disputes = await disputeCounts(db, orgId, window);
      if (!fresh.configured) return { ...freshness(fresh), balance: [], pendingBalance: [], nextPayout: null, recentPayouts: [], totals: [], disputes };
      const [balance, highlights, totals] = await Promise.all([cachedBalance(db, orgId), payoutHighlights(db, orgId), periodTotals(db, orgId, window)]);
      return { ...freshness(fresh), balance: balance.available.map(moneyOf), pendingBalance: balance.pending.map(moneyOf), ...highlights, totals, disputes };
    });
  }));

  app.get(`${base}/payouts`, read(async (db, orgId, c) => {
    const filters = payoutFilters(query(c));
    const page = pageOf(query(c));
    return withReadOnlyOrgTx(db, orgId, async () => {
      const fresh = await ensureFresh(db, orgId, deps.finance);
      const listed = fresh.configured ? await listPayouts(db, orgId, filters, page) : { payouts: [], nextCursor: null };
      return { ...listed, ...freshness(fresh) };
    });
  }));

  // Before payouts/:payoutId, which would otherwise take "export.csv" for a payout id.
  app.get(`${base}/payouts/export.csv`, csv(async (db, orgId, c) => {
    const filters = payoutFilters(query(c));
    const fresh = await ensureFresh(db, orgId, deps.finance);
    return { filename: "payouts.csv", body: toCsv(PAYOUT_CSV_HEADERS, fresh.configured ? await payoutsCsv(db, orgId, filters) : []) };
  }));

  app.get(`${base}/payouts/:payoutId`, read((db, orgId, c) => openPayout(db, orgId, c)));

  app.get(`${base}/payouts/:payoutId/transactions.csv`, csv(async (db, orgId, c) => {
    const { payout, transactions } = await openPayout(db, orgId, c);
    return { filename: `payout-${payout.id.split("/").at(-1)}-transactions.csv`, body: toCsv(TRANSACTION_CSV_HEADERS, transactions.map(transactionCsvRow)) };
  }));

  app.get(`${base}/transactions`, read(async (db, orgId, c) => {
    if (c.req.query("provider") === "paypal") {
      const period = periodOf(query(c));
      const page = pageOf(query(c));
      return withReadOnlyOrgTx(db, orgId, () => paypalTransactions(db, orgId, period, page));
    }
    const filters = transactionFilters(query(c));
    const page = pageOf(query(c));
    return withReadOnlyOrgTx(db, orgId, async () => {
      const fresh = await ensureFresh(db, orgId, deps.finance);
      const listed = fresh.configured ? await listTransactions(db, orgId, filters, page) : { transactions: [], nextCursor: null };
      return { ...listed, ...freshness(fresh) };
    });
  }));

  registerEvidence(app, kit, deps);
  app.get(`${base}/disputes`, read((db, orgId, c) => {
    const filter = disputeFilter(query(c));
    const page = pageOf(query(c));
    return withReadOnlyOrgTx(db, orgId, () => listDisputes(db, orgId, filter, page, dashboard(), evidenceAccess(db, deps, credentialOf(c))));
  }));

  app.get(`${base}/disputes/:disputeId`, read((db, orgId, c) => {
    const ref = disputeRefOf(c.req.param("disputeId") ?? "");
    if (!ref) throw new UserError(404, "Dispute not found", { field: "disputeId" });
    return withReadOnlyOrgTx(db, orgId, () => getDispute(db, orgId, ref, dashboard(), evidenceAccess(db, deps, credentialOf(c))));
  }));
}
