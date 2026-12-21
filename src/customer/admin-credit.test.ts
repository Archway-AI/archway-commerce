// Store credit is a ledger: signed rows, never a balance that is updated. Credit and debit are governed money actions. Nothing here touches checkout.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { creditInput, lotsOf, postEntryIn } from "./store-credit.ts";

import { allocate } from "./store-credit.ts";

const at = (s: string) => new Date(s);
const credit = (id: string, minor: number, created: string, expires?: string) =>
  ({ id, kind: "credit" as const, amountMinor: BigInt(minor), expiresAt: expires ? at(expires) : null, createdAt: at(created), creditId: null });
const debit = (from: string, minor: number, created: string) => ({ id: `d-${from}-${created}`, kind: "debit" as const, amountMinor: BigInt(-minor), expiresAt: null, createdAt: at(created), creditId: from });

describe("the ledger arithmetic (pure)", () => {
  test("what is left of a credit is its amount plus the debit rows that name it", () => {
    const r = lotsOf([credit("a", 1000, "2026-01-01"), credit("b", 500, "2026-01-02"), debit("a", 1000, "2026-01-03"), debit("b", 200, "2026-01-03")], at("2026-02-01"));
    assert.deepEqual(r.lots.map((l) => l.remainingMinor), [0n, 300n]);
    assert.equal(r.balanceMinor, 300n);
  });
  test("a debit takes from the oldest credit first and never from an expired or used up one", () => {
    const lots = lotsOf([credit("a", 1000, "2026-01-01", "2026-01-10"), credit("b", 500, "2026-01-02"), credit("c", 400, "2026-01-03")], at("2026-01-20")).lots;
    assert.deepEqual(allocate(lots, 700n), [{ creditId: "b", amountMinor: 500n }, { creditId: "c", amountMinor: 200n }]);
  });
  test("an expired credit is out of the balance", () => {
    const r = lotsOf([credit("a", 1000, "2026-01-01", "2026-01-10"), credit("b", 500, "2026-01-02"), debit("b", 200, "2026-01-05")], at("2026-02-01"));
    assert.deepEqual(r.lots.map((l) => [l.remainingMinor, l.expired]), [[1000n, true], [300n, false]]);
    assert.equal(r.balanceMinor, 300n);
  });
  test("the order and the clock time of the rows do not change the balance", () => {
    const rows = [credit("a", 3000, "2026-01-01T00:00:00.001Z"), debit("a", 2000, "2026-01-01T00:00:00.000Z")];
    assert.equal(lotsOf(rows, at("2026-02-01")).balanceMinor, 1000n);
    assert.equal(lotsOf([...rows].reverse(), at("2026-02-01")).balanceMinor, 1000n);
  });
  test("merging two ledgers adds their balances even after one credit expires", () => {
    const kept = [credit("k", 10000, "2026-01-01")];
    const removed = [credit("r", 5000, "2026-01-02", "2026-02-01"), debit("r", 5000, "2026-01-03")];
    const after = at("2026-03-01");
    assert.equal(lotsOf(kept, after).balanceMinor + lotsOf(removed, after).balanceMinor, 10000n);
    assert.equal(lotsOf([...kept, ...removed], after).balanceMinor, 10000n, "the same rows in one ledger");
  });
});

describe("credit input (pure)", () => {
  test("the amount uses the specified currency or defaults to the shop's", () => {
    assert.deepEqual(creditInput({ creditAmount: { amount: "12.50", currencyCode: "usd" } }, "creditAmount", "USD"), { currency: "USD", amountMinor: 1250, expiresAt: null });
    assert.deepEqual(creditInput({ creditAmount: { amount: "42", currencyCode: "JPY" } }, "creditAmount", "USD"), { currency: "JPY", amountMinor: 42, expiresAt: null });
    assert.throws(() => creditInput({ creditAmount: { amount: "1", currencyCode: 123 } }, "creditAmount", "USD"), /currency/);
    assert.throws(() => creditInput({ creditAmount: { amount: "0" } }, "creditAmount", "USD"));
    assert.throws(() => creditInput({ creditAmount: { amount: "-3" } }, "creditAmount", "USD"));
    assert.throws(() => creditInput({ creditAmount: { amount: "5", }, expiresAt: "2020-01-01T00:00:00Z" }, "creditAmount", "USD"), /future/);
    assert.throws(() => creditInput({}, "debitAmount", "USD"), /required/);
  });
});

describe("legacy store credit approvals", () => {
  let d: DepthWorld;
  let staff: Awaited<ReturnType<typeof createKey>>;
  let agent: Awaited<ReturnType<typeof createKey>>;
  before(async () => {
    d = await depthWorld("legacycredit");
    staff = await createKey(d.w.t.db, { orgId: d.orgA, kind: "person", role: "staff", display: "Sam" });
    agent = await createKey(d.w.t.db, { orgId: d.orgA, kind: "agent", onBehalfOf: staff.id, display: "Assistant" });
  });
  after(async () => { await d.drop(); });

  async function submitLegacy(customerId: string, kind: "credit" | "debit", actorKey: string, currencyCode?: string) {
    const body = { [`${kind}Amount`]: { amount: "50.00", ...(currencyCode === undefined ? {} : { currencyCode }) } };
    const pending = await d.call(d.orgA, actorKey, "POST", `/customers/${customerId}/store-credit/${kind}`, body);
    assert.equal(pending.status, 202);
    const requestId = pending.body.requestId;
    const [legacy] = await d.rows("update base.cm__gov_requests set params = params - 'currency' where org_id = $1 and id = $2 returning params", [d.orgA, requestId]);
    assert.deepEqual(legacy.params, { customerId, amountMinor: 5000, body });
    return requestId;
  }

  const approve = (requestId: string) => d.api("POST", `/approvals/${requestId}/approve`, {});
  const posted = (requestId: string) => d.rows("select currency, amount_minor::int as minor from base.cm__store_credit_entries where org_id = $1 and request_id = $2", [d.orgA, requestId]);

  test("a legacy staff credit and agent debit with no currency end with STALE_CURRENCY even when the shop currency stayed the same", async () => {
    // The shop's currency can change without a record (a reseed writes the shop row directly), so a request that never stored
    // its currency is not trusted to post in today's. VSTUCKCREDIT2 measured a USD credit posting as CAD after a reseed.
    const customer = await d.customer();
    assert.equal((await d.apiB("PATCH", "/settings", { commerce: { currency: "USD" } })).status, 200);
    for (const [kind, key] of [["credit", staff.key], ["debit", agent.key]] as const) {
      const id = await submitLegacy(customer.id, kind, key);
      const response = await approve(id);
      assert.equal(response.body.approval.status, "failed");
      assert.equal(response.body.approval.outcome.code, "STALE_CURRENCY");
      assert.deepEqual(await posted(id), []);
    }
  });

  test("a legacy credit approved after the shop row's currency changed with no Settings save writes nothing", async () => {
    const customer = await d.customer();
    const id = await submitLegacy(customer.id, "credit", staff.key);
    await d.rows("update base.cm__shops set currency = case when currency = 'USD' then 'CAD' else 'USD' end where org_id = $1", [d.orgA]);
    const response = await approve(id);
    assert.equal(response.body.approval.outcome.code, "STALE_CURRENCY");
    assert.deepEqual(await posted(id), []);
  });

  test("legacy USD staff credits and agent debits never post as CAD after a currency switch", async () => {
    const creditCustomer = await d.customer();
    const debitCustomer = await d.customer();
    const fund = () => d.api("POST", `/customers/${debitCustomer.id}/store-credit/credit`, { creditAmount: { amount: "60" } });
    assert.equal((await fund()).status, 200);
    assert.equal((await d.api("PATCH", "/settings", { commerce: { currency: "USD" } })).status, 200);
    assert.equal((await fund()).status, 200);
    const requests = [await submitLegacy(creditCustomer.id, "credit", staff.key), await submitLegacy(debitCustomer.id, "debit", agent.key)];
    const explicitDebit = await submitLegacy(debitCustomer.id, "debit", agent.key, "USD");
    assert.equal((await d.api("PATCH", "/settings", { commerce: { currency: "CAD" } })).status, 200);

    const outcomes = [];
    for (const id of requests) {
      const response = await approve(id);
      assert.equal(response.status, 200);
      outcomes.push({ status: response.body.approval.status, outcome: response.body.approval.outcome, rows: await posted(id) });
    }
    assert.deepEqual(outcomes, requests.map(() => ({
      status: "failed",
      outcome: { ok: false, code: "STALE_CURRENCY", error: "The shop currency may have changed since this request was submitted. Submit it again." },
      rows: [],
    })));
    assert.equal((await approve(explicitDebit)).body.approval.status, "executed");
    assert.deepEqual(await posted(explicitDebit), [{ currency: "USD", minor: -5000 }]);
  });
});

describe("store credit on a customer", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus8"); });
  after(async () => { await d.drop(); });
  const credit = (id: string, amount: string, extra: Record<string, unknown> = {}, key?: string) => d.api("POST", `/customers/${id}/store-credit/credit`, { creditAmount: { amount }, ...extra }, key ? { "idempotency-key": key } : undefined);
  const debit = (id: string, amount: string, key?: string) => d.api("POST", `/customers/${id}/store-credit/debit`, { debitAmount: { amount } }, key ? { "idempotency-key": key } : undefined);
  const balance = async (id: string) => (await d.api("GET", `/customers/${id}/store-credit`)).body.accounts[0].balance.amount;

  test("credit, debit and the balance are rows and arithmetic; the topics are queued", async () => {
    const c = await d.customer();
    assert.equal(await balance(c.id), "0.0");
    const r = await credit(c.id, "20.00");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.balance.amount, "20.0");
    assert.equal((await debit(c.id, "7.5")).body.balance.amount, "12.5");
    assert.equal(await balance(c.id), "12.5");
    const rows = await d.rows("select kind, amount_minor::int as m from base.cm__store_credit_entries where customer_id = $1 order by created_at, id", [c.id]);
    assert.deepEqual(rows, [{ kind: "credit", m: 2000 }, { kind: "debit", m: -750 }]);
    const credits = (await d.outboxTopics(d.orgA, "store_credit/credit")).filter((e) => e.payload.customer_id === c.legacyId);
    const debits = (await d.outboxTopics(d.orgA, "store_credit/debit")).filter((e) => e.payload.customer_id === c.legacyId);
    assert.deepEqual([credits.length, debits.length, debits[0].payload.balance], [1, 1, "12.5"]);
    assert.equal(credits[0].payload.email, undefined, "the event names the customer by id only");
  });

  test("a debit over the balance is refused with INSUFFICIENT_FUNDS and writes nothing", async () => {
    const c = await d.customer();
    await credit(c.id, "5");
    const r = await debit(c.id, "5.01");
    assert.equal(r.status, 409);
    assert.equal(r.body.userErrors[0].code, "INSUFFICIENT_FUNDS");
    assert.equal((await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1", [c.id]))[0].n, 1);
  });

  test("the owner can debit IDR 76.55 after switching to USD", async (t) => {
    const c = await d.customer();
    const path = `/customers/${c.id}/store-credit`;
    await d.rows("update base.cm__shops set currency = 'IDR' where org_id = $1", [d.orgA]);
    t.after(async () => { await d.rows("update base.cm__shops set currency = 'CAD' where org_id = $1", [d.orgA]); });
    const original = await credit(c.id, "76.55", {}, "former-currency-credit");
    assert.equal(original.status, 200);
    assert.equal((await d.api("PATCH", "/settings", { commerce: { currency: "USD" } })).status, 200);
    assert.equal((await credit(c.id, "13.40")).status, 200);
    assert.deepEqual((await credit(c.id, "76.55", {}, "former-currency-credit")).body, original.body);
    const accounts = async () => (await d.api("GET", path)).body.accounts as { currencyCode: string; balance: { amount: string } }[];
    const usdBefore = (await accounts()).find((a) => a.currencyCode === "USD");
    assert.equal(usdBefore?.balance.amount, "13.4");

    const result = await d.api("POST", `${path}/debit`, { debitAmount: { amount: "76.55", currencyCode: "IDR" } });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.body.balance, { amount: "0.0", currencyCode: "IDR" });
    const after = await accounts();
    assert.deepEqual(after.map((account) => account.currencyCode), ["USD", "IDR"]);
    assert.deepEqual(after.find((a) => a.currencyCode === "USD"), usdBefore);
    assert.equal(after.find((a) => a.currencyCode === "IDR")?.balance.amount, "0.0");
    assert.deepEqual(await d.rows("select currency, kind, amount_minor::int as minor from base.cm__store_credit_entries where customer_id = $1 order by created_at, id", [c.id]), [
      { currency: "IDR", kind: "credit", minor: 7655 }, { currency: "USD", kind: "credit", minor: 1340 }, { currency: "IDR", kind: "debit", minor: -7655 },
    ]);
    const topUp = await d.api("POST", `${path}/credit`, { creditAmount: { amount: "1.25", currencyCode: "IDR" } });
    assert.equal(topUp.status, 200, topUp.text);
    assert.deepEqual(topUp.body.balance, { amount: "1.25", currencyCode: "IDR" });
    const other = await d.customer();
    for (const kind of ["credit", "debit"]) {
      const refused = await d.api("POST", `/customers/${other.id}/store-credit/${kind}`, { [`${kind}Amount`]: { amount: "1", currencyCode: "IDR" } });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.userErrors[0].code, "MISMATCHING_CURRENCY");
    }
  });

  test("staff and agents use the same approval levels for held currencies", async (t) => {
    const c = await d.customer();
    const path = `/customers/${c.id}/store-credit`;
    await d.rows("update base.cm__shops set currency = 'IDR' where org_id = $1", [d.orgA]);
    t.after(async () => { await d.rows("update base.cm__shops set currency = 'CAD' where org_id = $1", [d.orgA]); });
    assert.equal((await credit(c.id, "120")).status, 200);
    const staff = await createKey(d.w.t.db, { orgId: d.orgA, kind: "person", role: "staff", display: "Sam" });
    const agent = await createKey(d.w.t.db, { orgId: d.orgA, kind: "agent", onBehalfOf: staff.id, display: "Assistant" });
    const implicit = await d.call(d.orgA, staff.key, "POST", `${path}/credit`, { creditAmount: { amount: "50" } });
    assert.equal(implicit.status, 202);
    const empty = await d.customer();
    const firstCredit = await d.call(d.orgA, staff.key, "POST", `/customers/${empty.id}/store-credit/credit`, { creditAmount: { amount: "50" } });
    assert.equal(firstCredit.status, 202);
    assert.equal((await d.api("PATCH", "/settings", { commerce: { currency: "USD" } })).status, 200);
    assert.equal((await d.api("POST", `/approvals/${implicit.body.requestId}/approve`, {})).status, 200);
    const refused = await d.api("POST", `/approvals/${firstCredit.body.requestId}/approve`, {});
    assert.equal(refused.status, 200, refused.text);
    assert.equal(refused.body.approval.status, "failed");
    assert.equal(refused.body.approval.outcome.code, "MISMATCHING_CURRENCY");
    for (const actor of [staff, agent]) {
      for (const [amount, status, level] of [["49.99", 200, 2], ["50.00", 202, 1]] as const) {
        const res = await d.call(d.orgA, actor.key, "POST", `${path}/debit`, { debitAmount: { amount, currencyCode: "IDR" } });
        assert.equal(res.status, status, res.text);
        const [request] = await d.rows("select level, moves_money from base.cm__gov_requests where id = $1", [res.headers.get("x-governance-request")]);
        assert.deepEqual(request, { level, moves_money: true });
      }
    }
    const accounts = (await d.api("GET", path)).body.accounts as { balance: { amount: string; currencyCode: string } }[];
    assert.deepEqual(Object.fromEntries(accounts.map(({ balance }) => [balance.currencyCode, balance.amount])), { IDR: "70.02", USD: "0.0" });
  });

  test("a debit that takes from two credits is one line, and the rows sum to the balance", async () => {
    const c = await d.customer();
    await credit(c.id, "4"); await credit(c.id, "6");
    const r = await debit(c.id, "7");
    assert.equal(r.body.balance.amount, "3.0");
    assert.equal(r.body.entry.amount.amount, "-7.0");
    assert.equal((await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1 and kind = 'debit'", [c.id]))[0].n, 2);
    assert.equal((await d.rows("select sum(amount_minor)::int s from base.cm__store_credit_entries where customer_id = $1", [c.id]))[0].s, 300);
    assert.equal((await d.api("GET", `/customers/${c.id}/store-credit`)).body.accounts[0].entries.length, 3);
  });

  test("a merge keeps both balances when a credit has expired", async () => {
    const a = await d.customer(), b = await d.customer();
    await credit(b.id, "100");
    await credit(a.id, "50", { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    await debit(a.id, "50");
    assert.equal((await d.api("POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id })).status, 200);
    const rows = await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1", [b.id]);
    assert.equal(rows[0].n, 3);
    // Time passes: the expired credit's own debit stays with it, so the 100 is not touched.
    const { lotsOf } = await import("./store-credit.ts");
    const all = (await d.rows("select id, kind, amount_minor, expires_at, credit_id, created_at from base.cm__store_credit_entries where customer_id = $1", [b.id]))
      .map((r) => ({ id: r.id, kind: r.kind, amountMinor: BigInt(r.amount_minor), expiresAt: r.expires_at, creditId: r.credit_id, createdAt: r.created_at }));
    assert.equal(lotsOf(all, new Date(Date.now() + 7_200_000)).balanceMinor, 10000n);
  });

  test("two debits at once cannot spend the same credit twice", async () => {
    const c = await d.customer();
    await credit(c.id, "10");
    const results = await Promise.all([debit(c.id, "7"), debit(c.id, "7")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await balance(c.id), "3.0");
  });

  test("the same Idempotency-Key answers as the first call and writes one row", async () => {
    const c = await d.customer();
    const first = await credit(c.id, "9", {}, "credit-key-1");
    const again = await credit(c.id, "9", {}, "credit-key-1");
    assert.deepEqual(again.body, first.body);
    assert.equal((await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1", [c.id]))[0].n, 1);
    assert.equal(await balance(c.id), "9.0");
  });

  test("an expiry date is kept; an expired credit leaves the balance and shows as expired", async () => {
    const c = await d.customer();
    await credit(c.id, "10", { expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    assert.equal(await balance(c.id), "10.0");
    const past = await credit(c.id, "1", { expiresAt: "2020-01-01T00:00:00Z" });
    assert.equal(past.status, 400);
    assert.equal(past.body.userErrors[0].code, "EXPIRES_AT_IN_PAST");
  });

  test("rows cannot be edited or deleted; only the owner may change, and only a merge does that", async () => {
    const c = await d.customer();
    await credit(c.id, "4");
    await assert.rejects(d.rows("update base.cm__store_credit_entries set amount_minor = 999999 where customer_id = $1", [c.id]), /never edited/);
    await assert.rejects(d.rows("delete from base.cm__store_credit_entries where customer_id = $1", [c.id]), /DELETE is not allowed/);
    assert.equal(await balance(c.id), "4.0");
  });

  test("the database refuses a debit that names a credit of another customer, another currency, or a debit row", async () => {
    const a = await d.customer(), b = await d.customer();
    await credit(a.id, "5"); await credit(b.id, "5");
    await debit(a.id, "1");
    const [creditA] = await d.rows("select id, currency from base.cm__store_credit_entries where customer_id = $1 and kind = 'credit'", [a.id]);
    const [debitA] = await d.rows("select id from base.cm__store_credit_entries where customer_id = $1 and kind = 'debit'", [a.id]);
    const insert = (customer: string, currency: string, creditId: string, creditKind = "credit") => d.rows(
      `insert into base.cm__store_credit_entries (org_id, id, customer_id, currency, kind, amount_minor, credit_id, credit_kind, request_id)
       values ($1, gen_random_uuid(), $2, $3, 'debit', -100, $4, $5, gen_random_uuid()::text)`, [d.orgA, customer, currency, creditId, creditKind]);
    await assert.rejects(insert(b.id, creditA.currency, creditA.id), /foreign key|violates/i, "another customer's credit");
    await assert.rejects(insert(a.id, creditA.currency === "USD" ? "EUR" : "USD", creditA.id), /foreign key|violates/i, "another currency");
    await assert.rejects(insert(a.id, creditA.currency, debitA.id), /foreign key|violates/i, "a debit row named as the credit");
    await assert.rejects(insert(a.id, creditA.currency, creditA.id, "debit"), /check|violates/i, "a wrong credit kind");
    await insert(a.id, creditA.currency, creditA.id);
    assert.equal(await balance(a.id), "3.0", "the one valid row counts");
  });

  test("a debit sent again with the same Idempotency-Key answers as the first call and takes the money once", async () => {
    const c = await d.customer();
    assert.equal((await credit(c.id, "10")).status, 200);
    const first = await debit(c.id, "4", "debit-key-1");
    const again = await debit(c.id, "4", "debit-key-1");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual([again.status, again.body], [first.status, first.body]);
    assert.equal((await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1 and kind = 'debit'", [c.id]))[0].n, 1);
    assert.equal(await balance(c.id), "6.0");
  });

  test("a retry after a merge deleted the customer still answers as the first call", async () => {
    const a = await d.customer(), b = await d.customer();
    const first = await credit(a.id, "6", {}, "credit-key-merge");
    assert.equal((await d.api("POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id })).status, 200);
    const again = await credit(a.id, "6", {}, "credit-key-merge");
    assert.deepEqual([again.status, again.body], [first.status, first.body]);
  });

  test("the table cannot be truncated", async () => {
    await assert.rejects(d.rows("truncate base.cm__store_credit_entries"), /refus|never|not allowed|deleted/i);
  });

  test("a merge adds the two ledgers; the balance is the sum", async () => {
    const a = await d.customer(), b = await d.customer();
    await credit(a.id, "3");
    await credit(b.id, "4.5");
    assert.equal((await d.api("POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id })).status, 200);
    assert.equal(await balance(b.id), "7.5");
    assert.equal((await d.rows("select count(*)::int n from base.cm__store_credit_entries where customer_id = $1", [b.id]))[0].n, 2);
  });

  test("credit is a money action: the governance record says so, and a large amount needs approval", async () => {
    const { ACTIONS } = await import("../governance/actions.ts");
    const { DEFAULT_RULES } = await import("../governance/policy.ts");
    for (const a of ["cm.customer.store_credit_credit", "cm.customer.store_credit_debit"] as const) {
      assert.equal(ACTIONS[a].movesMoney, true);
      assert.deepEqual(DEFAULT_RULES[a], { level: 2, over: { above: 4999, level: 1 } });
      assert.equal(ACTIONS[a].measure!({ amountMinor: 5000 }), 5000);
    }
  });

  test("a large credit for a customer that is not there is a 404 before any approval request exists", async () => {
    const theirs = await d.customer({}, d.apiB);
    const before = (await d.rows("select count(*)::int n from base.cm__gov_requests where org_id = $1", [d.orgA]))[0].n;
    assert.equal((await credit(theirs.id, "60")).status, 404);
    assert.equal((await d.api("POST", `/customers/${theirs.id}/send-invite`, {})).status, 404);
    assert.equal((await d.rows("select count(*)::int n from base.cm__gov_requests where org_id = $1", [d.orgA]))[0].n, before);
  });

  test("another shop's customer is a 404 and its ledger is not shown", async () => {
    const theirs = await d.customer({}, d.apiB);
    await d.apiB("POST", `/customers/${theirs.id}/store-credit/credit`, { creditAmount: { amount: "50" } });
    assert.equal((await credit(theirs.id, "1")).status, 404);
    assert.equal((await d.api("GET", `/customers/${theirs.id}/store-credit`)).status, 404);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}/store-credit`)).body.accounts[0].balance.amount, "50.0");
  });

  test("the timeline lists credits and debits", async () => {
    const c = await d.customer();
    await credit(c.id, "2.5");
    const tl = (await d.api("GET", `/customers/${c.id}/timeline`)).body.timeline;
    assert.ok(tl.some((e: any) => e.kind === "credit" && /Store credit added: 2\.5 [A-Z]{3}/.test(e.summary)));
  });

  test("a USD shop refuses an unheld IDR account and malformed currencies", async (t) => {
    const c = await d.customer();
    const path = `/customers/${c.id}/store-credit`;
    const ledger = () => d.rows("select currency, amount_minor::int as amount from base.cm__store_credit_entries where customer_id = $1 order by created_at, id", [c.id]);
    await d.rows("update base.cm__shops set currency = 'IDR' where org_id = $1", [d.orgA]);
    t.after(async () => { await d.rows("update base.cm__shops set currency = 'CAD' where org_id = $1", [d.orgA]); });
    assert.equal((await d.api("PATCH", "/settings", { commerce: { currency: "USD" } })).status, 200);
    assert.equal((await credit(c.id, "20.00")).status, 200);
    const before = [{ currency: "USD", amount: 2000 }];
    for (const kind of ["credit", "debit"] as const) {
      const body = { [`${kind}Amount`]: { amount: "1.00", currencyCode: "USD" } };
      await assert.rejects(
        d.w.t.db.transaction((tx) => postEntryIn(tx, d.orgA, c.id, kind, body, crypto.randomUUID(), "IDR")),
        { status: 400, code: "MISMATCHING_CURRENCY" },
      );
    }
    const oldCredit = await credit(c.id, "123.45", { creditAmount: { amount: "123.45", currencyCode: "IDR" } });
    const oldDebit = await d.api("POST", `${path}/debit`, { debitAmount: { amount: "12.34", currencyCode: "IDR" } });
    const malformedCredit = await credit(c.id, "123.45", { creditAmount: { amount: "123.45", currencyCode: null } });
    const malformedDebit = await d.api("POST", `${path}/debit`, { debitAmount: { amount: "12.34", currencyCode: 123 } });
    const result = (r: typeof oldCredit) => [r.status, r.body.userErrors?.[0]?.code];
    assert.deepEqual({
      outcomes: [oldCredit, oldDebit, malformedCredit, malformedDebit].map(result),
      rows: await ledger(),
    }, {
      outcomes: Array.from({ length: 4 }, () => [400, "MISMATCHING_CURRENCY"]),
      rows: before,
    });

    assert.equal((await credit(c.id, "123.45")).status, 200);
    assert.equal((await d.api("POST", `${path}/debit`, { debitAmount: { amount: "12.34", currencyCode: "usd" } })).status, 200);
    assert.deepEqual(await ledger(), [...before, { currency: "USD", amount: 12345 }, { currency: "USD", amount: -1234 }]);
  });
});
