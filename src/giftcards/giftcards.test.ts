// Gift cards: the governed actions (registered, their levels, issue moves stored value, so it is a money action), issue and its one-time code, the code never stored,
// balance by code, update and disable, and the redeem primitive with its ledger (idempotent, never below zero, append-only).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants } from "../checkout/invariants.ts";
import { withTx } from "../db/client.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { codeHash, generateCode, normalizeCode, parseAmount, parseExpiresOn, redeemGiftCard, validCode } from "./store.ts";

describe("gift card code and amount rules", () => {
  test("a generated code has 16 characters from an alphabet without look-alikes and is never repeated", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const { normalized, display } = generateCode();
      assert.match(normalized, /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{16}$/);
      assert.equal(display.replaceAll("-", ""), normalized);
      assert.ok(validCode(normalized));
      seen.add(normalized);
    }
    assert.equal(seen.size, 500);
  });
  test("a code compares upper case, without spaces and dashes; a short one is refused", () => {
    assert.equal(normalizeCode(" abcd-efgh ijkl-2345 "), "ABCDEFGHIJKL2345");
    assert.equal(codeHash(normalizeCode("abcd-efgh-ijkl")), codeHash("ABCDEFGHIJKL"));
    assert.equal(validCode("SHORT123"), false);
    assert.equal(validCode("ABCDEFGHIJKL"), true);
    assert.equal(validCode("ABCDEFGHIJKL!"), false);
  });
  test("amounts are exact decimals in the currency's own digits, never rounded", () => {
    assert.equal(parseAmount("25", "USD", "x"), 2500);
    assert.equal(parseAmount("25.5", "USD", "x"), 2550);
    assert.equal(parseAmount("0.01", "USD", "x"), 1);
    assert.equal(parseAmount("25.500", "USD", "x"), 2550);
    assert.equal(parseAmount("500", "JPY", "x"), 500);
    for (const bad of ["0", "0.00", "-5", "1.005", "abc", "", "1e3", 0, null, undefined, "99999999999999"]) assert.throws(() => parseAmount(bad, "USD", "x"), /initial|x /i, String(bad));
    assert.throws(() => parseAmount("5.5", "JPY", "x"), /decimals/);
  });
  test("expiresOn is a real date and the card works through that day", () => {
    assert.equal(parseExpiresOn("2027-01-31", "x")?.toISOString(), "2027-02-01T00:00:00.000Z");
    assert.equal(parseExpiresOn(null, "x"), null);
    for (const bad of ["2027-02-30", "tomorrow", "2027-1-1", 5]) assert.throws(() => parseExpiresOn(bad, "x"), /date/, String(bad));
  });
});

describe("gift card actions are governed", () => {
  test("registered, issue moves stored value and so counts as money, issue and disable need a person, an executor each", () => {
    const executors = buildExecutors({});
    const expected = { "cm.gift_card.issue": 1, "cm.gift_card.update": 2, "cm.gift_card.disable": 1 } as const;
    for (const [name, level] of Object.entries(expected) as [ActionName, number][]) {
      assert.equal(ACTIONS[name].movesMoney, name === "cm.gift_card.issue", name);
      assert.equal(DEFAULT_RULES[name].level, level, name);
      assert.equal(typeof executors[name], "function", name);
    }
  });

  describe("through the real app", () => {
    let s: MockShop;
    let agent: string;
    before(async () => {
      s = await mockShop("r_gc");
      const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Gift bot", onBehalfOf: staff.id })).key;
    });
    after(async () => { await s.dropAll(); });

    test("issue answers in Shopify's payload shape, shows the generated code once and stores only its hash", async () => {
      const made = await s.ok("POST", "/gift-cards", { initialValue: "25.00", note: "Welcome", expiresOn: "2099-12-31" }, 201);
      assert.deepEqual(made.userErrors, []);
      assert.match(made.giftCardCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
      const card = made.giftCard;
      assert.deepEqual([card.initialValue, card.balance, card.enabled, card.expiresOn, card.note], [{ amount: "25.0", currencyCode: "CAD" }, { amount: "25.0", currencyCode: "CAD" }, true, "2099-12-31", "Welcome"]);
      assert.equal(card.lastCharacters, made.giftCardCode.slice(-4));
      assert.equal(JSON.stringify(card).includes(made.giftCardCode.replaceAll("-", "")), false, "the card never carries its code");

      const row = await s.one("select code_sha256, last_characters, balance_minor::text as balance from base.cm__gift_cards where id = $1", [card.id]);
      assert.equal(row.code_sha256, codeHash(normalizeCode(made.giftCardCode)));
      assert.equal(row.balance, "2500");
      // The code is in no stored request, no outbox payload and no ledger row.
      const stored = JSON.stringify(await s.t_pool_rows("select params, outcome from base.cm__gov_requests where org_id = $1 and action = 'cm.gift_card.issue'", [s.orgId]))
        + JSON.stringify(await s.t_pool_rows("select payload from base.cm__outbox where topic like 'gift_cards/%'")) + JSON.stringify(await s.t_pool_rows("select * from base.cm__gift_card_ledger"));
      assert.equal(stored.includes(normalizeCode(made.giftCardCode)), false);
      assert.equal(stored.includes(made.giftCardCode), false);

      const detail = await s.ok("GET", `/gift-cards/${card.id}`);
      assert.deepEqual(detail.ledger.map((l: any) => [l.kind, l.amount.amount, l.balanceAfter.amount]), [["issue", "25.0", "25.0"]]);
      assert.ok((await s.topics()).includes("gift_cards/create"));
      const payload = (await s.t_pool_rows("select payload from base.cm__outbox where topic = 'gift_cards/create'"))[0].payload;
      assert.deepEqual([payload.balance, payload.currency, payload.last_characters], ["25.0", "CAD", card.lastCharacters]);
    });

    test("a code the caller chose is kept as a hash, found in any spelling, and a repeat or a short one is refused", async () => {
      const made = await s.ok("POST", "/gift-cards", { initialValue: 10, code: "Spring-Sale-2099" }, 201);
      assert.equal(made.giftCardCode, undefined);
      assert.equal(made.giftCard.lastCharacters, "2099");
      const found = await s.ok("POST", "/gift-cards/balance", { code: "spring sale 2099" });
      assert.equal(found.giftCard.id, made.giftCard.id);
      assert.equal((await s.admin("POST", "/gift-cards/balance", { code: "no-such-card-0000" })).status, 404);
      assert.equal((await s.admin("POST", "/gift-cards", { initialValue: "5", code: "SPRINGSALE2099" })).status, 409);
      assert.equal((await s.admin("POST", "/gift-cards", { initialValue: "5", code: "short" })).status, 400);
      assert.equal((await s.admin("POST", "/gift-cards", { initialValue: "0" })).status, 400);
      assert.equal((await s.admin("POST", "/gift-cards", { initialValue: "5", expiresOn: "2001-01-01" })).status, 400);
      assert.equal((await s.admin("POST", "/gift-cards", {})).status, 400);
    });

    test("update changes the note and the expiry at the version read; disable is for good and keeps the history", async () => {
      const made = await s.ok("POST", "/gift-cards", { initialValue: "40" }, 201);
      const id = made.giftCard.id;
      const updated = await s.ok("PATCH", `/gift-cards/${id}`, { expectedVersion: 1, note: "VIP", expiresOn: "2098-06-30" });
      assert.deepEqual([updated.giftCard.note, updated.giftCard.expiresOn, updated.giftCard.version], ["VIP", "2098-06-30", 2]);
      assert.equal((await s.admin("PATCH", `/gift-cards/${id}`, { expectedVersion: 1, note: "stale" })).status, 409);
      assert.equal((await s.admin("PATCH", `/gift-cards/${id}`, { expectedVersion: 2 })).status, 400);

      const off = await s.ok("POST", `/gift-cards/${id}/disable`, { expectedVersion: 2 });
      assert.deepEqual([off.giftCard.enabled, off.giftCard.balance.amount, typeof off.giftCard.deactivatedAt], [false, "40.0", "string"]);
      assert.equal((await s.admin("POST", `/gift-cards/${id}/disable`, { expectedVersion: 3 })).status, 409);
      assert.ok((await s.topics()).includes("gift_cards/update") && (await s.topics()).includes("gift_cards/disable"));
      assert.equal((await s.ok("GET", `/gift-cards/${id}`)).ledger.length, 1);
      assert.ok((await s.ok("GET", "/gift-cards?status=disabled")).giftCards.some((c: any) => c.id === id));
      assert.equal((await s.admin("GET", "/gift-cards?status=nope")).status, 400);
    });

    test("an agent's issue waits for a person and creates nothing; the person who approves is shown the code once", async () => {
      const before = Number((await s.one("select count(*)::int as n from base.cm__gift_cards")).n);
      const asked = await s.app.request(`/admin/v1/orgs/${s.orgId}/gift-cards`, {
        method: "POST", headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify({ initialValue: "15" }),
      });
      assert.equal(asked.status, 202);
      const { requestId } = (await asked.json()) as { requestId: string };
      assert.equal(Number((await s.one("select count(*)::int as n from base.cm__gift_cards")).n), before);
      const approved = await s.admin("POST", `/approvals/${requestId}/approve`, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.match(approved.json.result.body.giftCardCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
      const stored = JSON.stringify(await s.t_pool_rows("select outcome, params from base.cm__gov_requests where id = $1", [requestId]));
      assert.equal(stored.includes(approved.json.result.body.giftCardCode.replaceAll("-", "")), false);
    });

    describe("redeem", () => {
      const spend = (id: string, minor: bigint, ref: string) => withTx(s.db, (tx) => redeemGiftCard(tx, s.orgId, id, minor, { type: "checkout", id: ref }));

      test("takes money off once per cause, writes the ledger with the balance after, and never goes below zero", async () => {
        const id = (await s.ok("POST", "/gift-cards", { initialValue: "30.00" }, 201)).giftCard.id;
        assert.deepEqual(await spend(id, 1200n, "A"), { amountMinor: 1200n, balanceAfterMinor: 1800n, replayed: false });
        assert.deepEqual(await spend(id, 1200n, "A"), { amountMinor: 1200n, balanceAfterMinor: 1800n, replayed: true }, "the same cause is the same answer");
        await assert.rejects(spend(id, 1801n, "B"), /enough balance/);
        assert.deepEqual(await spend(id, 1800n, "B"), { amountMinor: 1800n, balanceAfterMinor: 0n, replayed: false });
        await assert.rejects(spend(id, 1n, "C"), /cannot be used/);
        await assert.rejects(spend(id, 0n, "D"), /more than zero/);
        const ledger = (await s.ok("GET", `/gift-cards/${id}`)).ledger.map((l: any) => [l.kind, l.amount.amount, l.balanceAfter.amount, l.ref?.id ?? null]);
        assert.deepEqual(ledger, [["issue", "30.0", "30.0", ledger[0][3]], ["redeem", "-12.0", "18.0", "A"], ["redeem", "-18.0", "0.0", "B"]]);
        assert.equal((await s.one("select balance_minor::text as b from base.cm__gift_cards where id = $1", [id])).b, "0");
      });

      test("a disabled or expired card pays nothing; two spends at once cannot overspend", async () => {
        const off = (await s.ok("POST", "/gift-cards", { initialValue: "10" }, 201)).giftCard.id;
        await s.ok("POST", `/gift-cards/${off}/disable`, { expectedVersion: 1 });
        await assert.rejects(spend(off, 100n, "X"), /cannot be used/);

        const old = (await s.ok("POST", "/gift-cards", { initialValue: "10" }, 201)).giftCard.id;
        await s.t_pool_rows("update base.cm__gift_cards set expires_at = now() - interval '1 hour' where id = $1", [old]);
        await assert.rejects(spend(old, 100n, "Y"), /cannot be used/);

        const shared = (await s.ok("POST", "/gift-cards", { initialValue: "10.00" }, 201)).giftCard.id;
        const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => spend(shared, 300n, `race-${i}`)));
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 3, "1000 minor units pay three spends of 300");
        assert.equal((await s.one("select balance_minor::text as b from base.cm__gift_cards where id = $1", [shared])).b, "100");
        assert.equal((await s.one("select (sum(amount_minor))::text as total from base.cm__gift_card_ledger where gift_card_id = $1", [shared])).total, "100", "the ledger adds up to the balance");
      });

      test("the database refuses a balance below zero or above the first value, and the ledger refuses UPDATE, DELETE and TRUNCATE", async () => {
        const id = (await s.ok("POST", "/gift-cards", { initialValue: "10" }, 201)).giftCard.id;
        await assert.rejects(s.t_pool_rows("update base.cm__gift_cards set balance_minor = -1 where id = $1", [id]), /check/i);
        await assert.rejects(s.t_pool_rows("update base.cm__gift_cards set balance_minor = initial_minor + 1 where id = $1", [id]), /check/i);
        for (const sql of [
          "update base.cm__gift_card_ledger set amount_minor = 1", "delete from base.cm__gift_card_ledger", "delete from base.cm__gift_card_ledger where false", "truncate base.cm__gift_card_ledger",
        ]) await assert.rejects(s.t_pool_rows(sql), (e: Error) => /immutable|append_only|cannot|refus/i.test(e.message), sql);
      });

      test("the invariant checker finds a balance that the ledger does not explain", async () => {
        const id = (await s.ok("POST", "/gift-cards", { initialValue: "10" }, 201)).giftCard.id;
        const checker = { query: async (text: string) => s.t_pool_rows_raw(text) };
        assert.ok(!(await checkInvariants(checker)).some((v) => v.ref === `card ${id}`), "a new card is consistent");
        await s.t_pool_rows("update base.cm__gift_cards set balance_minor = balance_minor - 1 where id = $1", [id]);
        assert.ok((await checkInvariants(checker)).some((v) => v.invariant === "gift_card_balance_equals_ledger" && v.ref === `card ${id}`));
        await s.t_pool_rows("update base.cm__gift_cards set balance_minor = initial_minor where id = $1", [id]);
      });
    });
  });
});
