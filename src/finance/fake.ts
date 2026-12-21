// A FinancePort that answers from lists a test fills in: the unit tests and the admin's Playwright engine pass one as AdminDeps.finance.
//
//   const fake = new FakeFinance({ balance, payouts, transactions });
//   fake.payouts.push(...); fake.fail = true;   // public and mutable: change what "Stripe" says between requests
//
// A transaction's `payout` names the payout it was paid out in (Stripe answers that only to a listing by payout, so it is not part of StripeBalanceTxn).
// Currencies may be given in either case ("usd"); they are answered in upper case, as the Stripe adapter answers them.
import type { CallOptions } from "../checkout/stripe.ts";
import { FinanceError } from "./port.ts";
import type { FinancePort, StripeBalance, StripeBalanceTxn, StripePayout } from "./port.ts";

export type FakeTransaction = StripeBalanceTxn & { payout?: string | null };

export class FakeFinance implements FinancePort {
  readonly livemode = false;
  balance: StripeBalance;
  payouts: StripePayout[];
  transactions: FakeTransaction[];
  /** While true every call throws a FinanceError, as when Stripe is down. */
  fail = false;
  /** One entry per call, in order: `getBalance`, `listPayouts` or `listBalanceTransactions`. */
  readonly calls: string[] = [];

  constructor(init: { balance?: StripeBalance; payouts?: StripePayout[]; transactions?: FakeTransaction[] } = {}) {
    this.balance = init.balance ?? { available: [], pending: [] };
    this.payouts = init.payouts ?? [];
    this.transactions = init.transactions ?? [];
  }

  private enter(call: string) {
    this.calls.push(call);
    if (this.fail) throw new FinanceError("Stripe is unavailable (FakeFinance.fail)");
  }

  async getBalance(_o?: CallOptions): Promise<StripeBalance> {
    this.enter("getBalance");
    const upper = (list: StripeBalance["available"]) => list.map((a) => ({ ...a, currency: a.currency.toUpperCase() }));
    return { available: upper(this.balance.available), pending: upper(this.balance.pending) };
  }

  async *listPayouts(p: { createdGte?: Date; limit?: number }, _o?: CallOptions): AsyncIterable<StripePayout> {
    this.enter("listPayouts");
    yield* newestFirst(this.payouts.filter((x) => !p.createdGte || x.created >= p.createdGte));
  }

  async *listBalanceTransactions(p: { payout?: string; createdGte?: Date; limit?: number }, _o?: CallOptions): AsyncIterable<StripeBalanceTxn> {
    this.enter("listBalanceTransactions");
    const picked = this.transactions.filter((t) => (!p.payout || t.payout === p.payout) && (!p.createdGte || t.created >= p.createdGte));
    for (const { payout: _payout, ...t } of newestFirst(picked)) yield t;
  }
}

const newestFirst = <T extends { created: Date; currency: string }>(items: T[]) =>
  [...items].sort((a, b) => b.created.getTime() - a.created.getTime()).map((x) => ({ ...structuredClone(x), currency: x.currency.toUpperCase() }));
