import assert from "node:assert/strict";
import test from "node:test";
import { braintreeFinance } from "./braintree-finance.ts";
import { FakeBraintree } from "./fake-braintree.ts";
import type { Result, Route } from "./port.ts";

const route: Route = { orgId: "org", paymentProvider: "braintree", accountId: "parent", merchantAccountId: "child", live: false };
const options = { timeoutMs: 500, retries: 0 } as const;
const page = { since: "2024-02-29", cursor: null };
function unwrap<T>(result: Awaited<Result<T>>) {
  assert.equal(result.ok, true);
  return result.value;
}

test("Braintree batches contain settled gross by method and kind, exclude voids and expose no bank balance", async () => {
  const fake = new FakeBraintree();
  fake.now = new Date(page.since);
  const finance = braintreeFinance(route, fake);
  assert.deepEqual(await finance.getBalance(options), { ok: true, value: null });
  const sale = {
    merchantAccountId: fake.merchantAccountId, orderId: "order", amount: "21.15",
    paymentMethodNonce: fake.nonce("card"), options: { submitForSettlement: true },
  };
  const tx = (await fake.transaction.sale(sale)).transaction!;
  assert.equal((await fake.transaction.sale(sale)).success, false);
  assert.equal((await fake.transaction.refund(tx.id, "5.00")).success, false);
  assert.deepEqual(unwrap(await finance.listPayouts(page, options)).rows, []);
  fake.settle(tx.id);
  assert.equal((await fake.transaction.void(tx.id)).success, false);
  const credit = (await fake.transaction.refund(tx.id, "1.15")).transaction!;
  assert.equal((await fake.transaction.refund(tx.id, "20.01")).success, false);
  fake.settle(credit.id);
  const wallet = (await fake.transaction.sale({ ...sale, orderId: "wallet", paymentMethodNonce: fake.nonce("paypal") })).transaction!;
  fake.settle(wallet.id);
  const canceled = (await fake.transaction.sale({ ...sale, orderId: "canceled", paymentMethodNonce: fake.nonce("venmo") })).transaction!;
  assert.ok((await fake.transaction.void(canceled.id)).success);
  assert.throws(() => fake.settle(canceled.id));

  const { rows, next } = unwrap(await finance.listPayouts(page, options));
  assert.equal(next, "2024-03-01");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "batch");
  assert.deepEqual(rows[0].amount, { currency: "USD", minor: 4115n });
  const movements = unwrap(await finance.listBalanceTransactions({ ...page, payoutId: rows[0].id }, options)).rows;
  assert.deepEqual(movements.map((r) => r.gross.minor), [2115n, -115n, 2115n]);
  assert.equal(new Set(movements.map((r) => r.id)).size, 3);
  for (const row of movements) {
    assert.equal(row.paymentId, null);
    assert.equal(row.net, null);
    assert.equal(row.fee, null);
    assert.equal(row.presentment, null);
  }
  assert.deepEqual(unwrap(await finance.listBalanceTransactions({ ...page, payoutId: "missing" }, options)).rows, []);
  assert.deepEqual(unwrap(await finance.listBalanceTransactions(page, options)).rows, movements);
  assert.deepEqual(unwrap(await finance.listPayouts({ ...page, cursor: next }, options)).rows, []);
});

test("Braintree reports retain exact decimals, scope to the external merchant and reject a malformed page atomically", async () => {
  const fake = new FakeBraintree("external");
  const finance = braintreeFinance(route, fake);
  const sale = { merchantAccountId: "external", amountSettled: "90071992547409.93", kind: "sale", cardType: "Visa" };
  const records = [
    sale,
    { ...sale, amountSettled: "0.01" },
    { ...sale, merchantAccountId: "child" },
    { ...sale, currencyIsoCode: "JPY", amountSettled: "25" },
  ];
  fake.reports.set(page.since, records);
  const totals = unwrap(await finance.listPayouts(page, options)).rows;
  assert.deepEqual(totals.map((r) => r.amount), [{ minor: 9007199254740994n, currency: "USD" }, { minor: 25n, currency: "JPY" }]);
  records.reverse();
  const movements = unwrap(await finance.listBalanceTransactions(page, options)).rows;
  assert.equal(movements.length, 2);
  for (const batch of totals) assert.deepEqual(movements.find((m) => m.payoutId === batch.id)?.gross, batch.amount);
  records.push({ ...sale, amountSettled: "0.001" });
  assert.deepEqual(await finance.listPayouts(page, options), { ok: false, error: { kind: "provider", code: "malformed", unknown: false } });
  assert.equal((await finance.listPayouts({ ...page, cursor: "2024-02-30" }, options)).ok, false);
  assert.throws(() => braintreeFinance({ ...route, live: true }, fake));
  fake.timeoutNext = true;
  assert.deepEqual(await finance.listPayouts(page, { ...options, timeoutMs: 10 }),
    { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unsent" } });
});
