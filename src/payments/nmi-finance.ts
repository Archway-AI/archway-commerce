import type { CallOptions } from "../checkout/stripe.ts";
import { money, negateMinor, sumMinor } from "../money/money.ts";
import type { Cursor, Movement, Payout, ProviderFinancePort, Result } from "./port.ts";
import type { nmiTransactions } from "./nmi-query.ts";
import type { nmiClient } from "./nmi-client.ts";
import { invalid, malformed } from "./gateway-wire.ts";

function day(s: string) {
  const date = new Date(s).toISOString().slice(0, 10);
  if (s !== date && !s.startsWith(date + "T")) throw new Error("Invalid date");
  return date;
}

function groupMovements(transactions: ReturnType<typeof nmiTransactions>) {
  const batches = new Map<string, Movement[]>();
  const seen = new Set<string>();
  for (const t of transactions) {
    if (seen.has(t.id)) return null;
    seen.add(t.id);
    const occurrences = new Map<string, number>();
    if (t.condition !== "complete") return null;
    for (const a of t.actions) {
      if (!a.success || !["sale", "capture", "refund"].includes(a.type)) continue;
      if (!a.date || !a.batch) return null;
      const date = a.date.slice(0, 4) + "-" + a.date.slice(4, 6) + "-" + a.date.slice(6, 8);
      const created = date + "T" + a.date.slice(8, 10) + ":" + a.date.slice(10, 12) + ":" + a.date.slice(12) + "Z";
      if (!Number.isFinite(Date.parse(created)) || new Date(created).toISOString().slice(0, 19) !== created.slice(0, 19)) return null;
      const { currency, minor } = a.amount;
      if (minor === 0n || (minor < 0n && a.type !== "refund")) return null;
      const signed = a.type === "refund" && minor > 0n ? negateMinor(minor) : minor;
      const gross = money(signed, currency);
      // The Query API can nest multiple refunds in one transaction, even within the same second.
      const key = t.id + ":" + a.type + ":" + a.date;
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      const id = key + ":" + occurrence;
      const movements = batches.get(a.batch) ?? [];
      batches.set(a.batch, movements);
      movements.push({ id, type: a.type, paymentId: t.id, payoutId: a.batch, created, gross,
        fee: null, net: null, fx: null, presentment: null });
    }
  }
  return batches;
}

// A page covers one UTC date, including empty days. Decode the entire report
// before emitting either feed, so a malformed detail cannot yield a partial batch.
export function nmiFinance(client: ReturnType<typeof nmiClient>, now = () => new Date()): ProviderFinancePort {
  async function read(p: Cursor, o: CallOptions): Result<{ payouts: Payout[]; movements: Movement[]; next: string | null }> {
    let date: string, next: string | null;
    try {
      const since = day(p.since);
      date = p.cursor === null ? since : day(p.cursor);
      const today = day(now().toISOString());
      if (date < since || date > today) return invalid();
      const following = new Date(date);
      following.setUTCDate(following.getUTCDate() + 1);
      next = date === today ? null : day(following.toISOString());
    } catch { return invalid(); }
    const compact = date.replaceAll("-", "");
    const report = await client.settlements(compact + "000000", compact + "235959", o);
    if (!report.ok) return report;
    // Discover batches by action date. Read each without date bounds and emit
    // it only on its last financial action's UTC day, keeping both feeds together.
    const discovered = groupMovements(report.value);
    if (!discovered) return malformed();
    const payouts: Payout[] = [];
    const movements: Movement[] = [];
    for (const [id, sample] of discovered) {
      const detail = await client.settlementBatch(id, o);
      if (!detail.ok) return detail;
      const rows = groupMovements(detail.value)?.get(id);
      if (!rows) return malformed();
      const ids = new Set(rows.map(row => row.id));
      if (sample.some(row => !ids.has(row.id))) return malformed();
      const currency = rows[0].gross.currency;
      if (rows.some(row => row.gross.currency !== currency)) return malformed();
      const last = rows.reduce((latest, row) => row.created > latest ? row.created : latest, "");
      if (!last.startsWith(date)) continue;
      payouts.push({ kind: "batch", id, state: "settled", created: date + "T00:00:00Z",
        amount: money(sumMinor(rows.map(row => row.gross.minor)), currency) });
      movements.push(...rows);
    }
    return { ok: true, value: { payouts, movements, next } };
  }

  return {
    async getBalance() { return { ok: true, value: null }; },
    async listPayouts(p, o) {
      const r = await read(p, o);
      return r.ok ? { ok: true, value: { rows: r.value.payouts, next: r.value.next } } : r;
    },
    async listBalanceTransactions(p, o) {
      const r = await read(p, o);
      if (!r.ok) return r;
      const rows = r.value.movements.filter(m => p.payoutId === undefined || p.payoutId === m.payoutId);
      return { ok: true, value: { rows, next: r.value.next } };
    },
  };
}
