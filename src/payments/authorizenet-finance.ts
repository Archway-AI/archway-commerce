import { negateMinor } from "../money/money.ts";
import type { AuthorizeNetClient } from "./authorizenet-client.ts";
import { invalid, malformed } from "./gateway-wire.ts";
import type { Cursor, Movement, ProviderFinancePort } from "./port.ts";

function windowFor(p: Cursor, now: Date) {
  const start = Date.parse(p.cursor ?? p.since);
  if (!Number.isFinite(start) || !Number.isFinite(Date.parse(p.since)) || start < Date.parse(p.since) || start > now.getTime()) return null;
  const end = Math.min(now.getTime(), start + 30 * 86400000 - 1);
  return { since: new Date(start).toISOString(), until: new Date(end).toISOString(),
    next: end < now.getTime() ? new Date(end + 1).toISOString() : null };
}

export function authorizeNetFinance(client: AuthorizeNetClient, now = () => new Date()): ProviderFinancePort {
  return {
    async getBalance() { return { ok: true, value: null }; },
    async listPayouts(p, o) {
      const window = windowFor(p, now());
      if (!window) return invalid();
      const result = await client.settledBatches(window.since, window.until, o);
      return result.ok ? { ok: true, value: { rows: result.value, next: window.next } } : result;
    },
    async listBalanceTransactions(p, o) {
      const window = windowFor(p.payoutId === undefined ? p : { ...p, cursor: null }, now());
      if (!window) return invalid();
      const batches = p.payoutId === undefined
        ? await client.settledBatches(window.since, window.until, o)
        : { ok: true as const, value: [{ id: p.payoutId }] };
      if (!batches.ok) return batches;
      const rows: Movement[] = [];
      const seen = new Set<string>();
      for (const batch of batches.value) {
        let offset = p.payoutId === undefined ? 1 : Number(p.cursor ?? 1);
        do {
          const page = await client.transactions(batch.id, offset, o);
          if (!page.ok) return page;
          for (const tx of page.value.rows) {
            const refund = tx.status === "refundSettledSuccessfully";
            if ((!refund && tx.status !== "settledSuccessfully") || tx.amount.minor <= 0n || seen.has(tx.transId)) return malformed();
            seen.add(tx.transId);
            const gross = refund ? { ...tx.amount, minor: negateMinor(tx.amount.minor) } : tx.amount;
            rows.push({ id: tx.transId, payoutId: batch.id, paymentId: refund ? null : tx.transId,
              type: refund ? "refund" : "sale", created: tx.created, presentment: null, gross, fee: null, net: null, fx: null });
          }
          if (p.payoutId !== undefined) return { ok: true, value: { rows, next: page.value.next } };
          offset = Number(page.value.next);
        } while (offset);
      }
      return { ok: true, value: { rows, next: window.next } };
    },
  };
}
