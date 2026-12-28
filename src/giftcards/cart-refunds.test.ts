import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { createApp } from "../server.ts";
import { deliver, FakeStripe, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { codeHash, disableGiftCard, lockCard } from "./store.ts";
import { createKey } from "../governance/keys.ts";
import { refundOrder, RefundError } from "../orders/refund.ts";
import { adminGid } from "../admin-graphql/gids.ts";
import { finishTender, postGiftEntry } from "./tender.ts";
import { GIFT_CARD_IN_TEXT, responseWithoutUuids, ADMIN_KEY, cartFixture } from "./cart-test-support.ts";

describe("gift cards on a cart", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let stripe: FakeStripe;
  const { setup, create, card, line } = cartFixture();
  beforeEach(async () => { ({ t, shop, app, stripe } = await setup()); });

  describe("a refund to a gift card that is disabled or expired", () => {
    const place = async (gift: number) => {
      const issued = await card(gift, "CHECKOUT-CARD-00013");
      const due = 1500 - Math.min(gift, 1500);
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: due,
        paymentIntent: due ? "pi_dead_card" : null, paymentStatus: due ? "paid" : "no_payment_required" }));
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const [order] = (await t.pool.query("select * from base.cm__orders where org_id=$1", [shop.orgId])).rows;
      return { order, issued };
    };
    const refund = async (orderId: string, amountMinor: number) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${orderId}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() }, body: JSON.stringify({ amountMinor, reason: "Return" }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const cards = async () => (await t.pool.query("select id, balance_minor, initial_minor, currency from base.cm__gift_cards where org_id=$1 order by legacy_id", [shop.orgId])).rows;

    test("a disabled card's share goes to Stripe as far as Stripe can refund, and the rest to a replacement card, shown in the result", async () => {
      const { order, issued } = await place(1200);
      await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
      const done = await refund(order.id, 1400);
      assert.equal(done.status, 201, JSON.stringify(done.body));
      assert.deepEqual(done.body.allocation.map((a: any) => [a.tender, a.amountMinor]), [["replacement_gift_card", "1100"], ["stripe", "300"]]);
      assert.deepEqual([done.body.redirected.length, done.body.redirected[0].reason, done.body.redirected[0].lastCharacters], [1, "disabled", issued.lastCharacters]);
      assert.match(done.body.redirected[0].decision, /replacement gift card/);
      assert.match(done.body.giftCardCode, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/, "the replacement card's code is shown once, to the caller");
      assert.deepEqual(stripe.refundCalls.map(c => c.params.amount), [300]);
      const [original, replacement] = await cards();
      assert.deepEqual([original.balance_minor, replacement.balance_minor, replacement.initial_minor, replacement.currency], ["0", "1100", "1100", "CAD"]);
      const [row] = (await t.pool.query("select refunded_minor, financial_status from base.cm__orders where id=$1", [order.id])).rows;
      assert.deepEqual([row.refunded_minor, row.financial_status], ["1400", "partially_refunded"]);
      const stored = (await t.pool.query("select result from base.cm__refund_plans where org_id=$1", [shop.orgId])).rows[0].result;
      assert.equal(stored.giftCardCode, undefined, "the stored answer never holds the code");
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    describe("a refund that would make a replacement gift card, asked for by an agent key without customer_pii (CORRECT6)", () => {
      const asKey = async (key: string, path: string, body: unknown = {}, idempotencyKey: string = randomUUIDv7()) => {
        const r = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
          method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": idempotencyKey }, body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as any };
      };
      const agentKey = async (scopes: string[] = []) => {
        const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam" });
        const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id });
        if (scopes.length) await t.pool.query("update base.cm__gov_keys set scopes = $3 where org_id = $1 and id = $2", [shop.orgId, agent.id, scopes]);
        return agent.key;
      };
      const disabledCardOrder = async () => {
        const placed = await place(1200);
        await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, placed.issued.id, (await lockCard(tx, shop.orgId, placed.issued.id)).version));
        return placed;
      };
      const untouched = async (orderId: string) => {
        assert.equal((await cards()).length, 1, "no replacement card was made");
        assert.equal(stripe.refundCalls.length, 0, "Stripe was asked for nothing");
        assert.equal((await t.pool.query("select 1 from base.cm__refund_plans where org_id = $1", [shop.orgId])).rowCount, 0, "no plan, no credit");
        assert.equal((await t.pool.query("select 1 from base.cm__refunds where org_id = $1 and order_id = $2", [shop.orgId, orderId])).rowCount, 0, "no refund row");
        const [row] = (await t.pool.query("select refunded_minor, financial_status from base.cm__orders where id = $1", [orderId])).rows;
        assert.deepEqual([row.refunded_minor, row.financial_status], ["0", "paid"], "the order's money is as it was");
        assert.deepEqual(await checkInvariants(t.pool), []);
      };

      test("the admin route refuses it, says a person must make it, and nothing is made or moved; a person makes the same refund and sees the code once", async () => {
        const { order } = await disabledCardOrder();
        const agent = await agentKey();
        const refused = await asKey(agent, `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" });
        assert.equal(refused.status, 403, JSON.stringify(refused.body));
        assert.match(refused.body.error, /a person must make this refund/);
        assert.equal(refused.body.userErrors[0].code, "ACCESS_DENIED");
        assert.doesNotMatch(responseWithoutUuids(refused.body), GIFT_CARD_IN_TEXT);
        await untouched(order.id);
        // a refund that Stripe alone can take is still the agent's to make
        const small = await asKey(agent, `/orders/${order.id}/refunds`, { amountMinor: 200, reason: "Return" });
        assert.deepEqual([small.status, small.body.allocation.map((a: any) => a.tender)], [201, ["stripe"]], JSON.stringify(small.body));
        stripe.refundCalls.length = 0;
        // a person makes the refund the agent was refused: the code is shown to them, once
        const idem = randomUUIDv7();
        const person = await asKey(ADMIN_KEY, `/orders/${order.id}/refunds`, { amountMinor: 1200, reason: "Return" }, idem);
        assert.equal(person.status, 201, JSON.stringify(person.body));
        assert.deepEqual(person.body.allocation.map((a: any) => a.tender), ["replacement_gift_card", "stripe"]);
        assert.match(person.body.giftCardCode, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/, "the code is shown to the person");
        const again = await asKey(ADMIN_KEY, `/orders/${order.id}/refunds`, { amountMinor: 1200, reason: "Return" }, idem);
        assert.equal(again.body.giftCardCode, undefined, "and only once");
        assert.equal((await cards()).length, 2, "one replacement card");
      });

      test("an agent key that holds customer_pii is a reader of personal data and gets the code, as a person does", async () => {
        const { order } = await disabledCardOrder();
        const done = await asKey(await agentKey(["customer_pii"]), `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" });
        assert.equal(done.status, 201, JSON.stringify(done.body));
        assert.match(done.body.giftCardCode, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
      });

      test("the executor refuses it again before any money moves (a request the route let through, or one held and approved later)", async () => {
        const { order } = await disabledCardOrder();
        const input = { idOrNumber: order.id, amountMinor: 1400, reason: "Return" };
        await assert.rejects(refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), input, false), (e: any) => e instanceof RefundError && e.status === 403 && /a person must make this refund/.test(e.message));
        await untouched(order.id);
        const ok = await refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), input, true);
        assert.equal(ok.status, 201);
        assert.match(String(ok.once?.giftCardCode), /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
      });

      test("Admin GraphQL refundCreate refuses it with the same message and a code, and moves nothing", async () => {
        const { order } = await disabledCardOrder();
        const key = await agentKey();
        const id = adminGid("Order", order.legacy_id);
        const res = await app.request("/admin/api/2026-10/graphql.json", {
          method: "POST", headers: { "x-shopify-access-token": key, "content-type": "application/json" },
          body: JSON.stringify({ query: `mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } } }`,
            variables: { key: randomUUIDv7(), input: { orderId: id, transactions: [{ orderId: id, gateway: "stripe", kind: "REFUND", amount: "14.00" }] } } }),
        });
        const body = (await res.json()) as any;
        assert.equal(body.errors, undefined, JSON.stringify(body.errors));
        assert.equal(body.data.refundCreate.refund, null);
        assert.match(body.data.refundCreate.userErrors[0].message, /a person must make this refund/);
        assert.equal(body.data.refundCreate.userErrors[0].code, "ACCESS_DENIED");
        await untouched(order.id);
      });

      const refundOnGraphql = async (key: string, order: { legacy_id: string }, amount: string) => {
        const id = adminGid("Order", order.legacy_id);
        const res = await app.request("/admin/api/2026-10/graphql.json", {
          method: "POST", headers: { "x-shopify-access-token": key, "content-type": "application/json" },
          body: JSON.stringify({ query: `mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } } }`,
            variables: { key: randomUUIDv7(), input: { orderId: id, transactions: [{ orderId: id, gateway: "stripe", kind: "REFUND", amount }] } } }),
        });
        const body = (await res.json()) as any;
        assert.equal(body.errors, undefined, JSON.stringify(body.errors));
        return body.data.refundCreate as { refund: { id: string } | null; userErrors: { field: string[] | null; message: string; code: string }[] };
      };

      test("Admin GraphQL refundCreate by a person is refused too, because its answer has no field for the code: the message names the admin route, nothing moves, and the route then shows the code once (CORRECT7)", async () => {
        const { order } = await disabledCardOrder();
        const refused = await refundOnGraphql(ADMIN_KEY, order, "14.00");
        assert.equal(refused.refund, null);
        assert.equal(refused.userErrors.length, 1, JSON.stringify(refused));
        assert.match(refused.userErrors[0].message, new RegExp(`POST /admin/v1/orgs/${shop.orgId}/orders/${order.id}/refunds`));
        assert.match(refused.userErrors[0].message, /new gift card/);
        assert.equal(refused.userErrors[0].code, "CONFLICT");
        assert.doesNotMatch(responseWithoutUuids(refused), GIFT_CARD_IN_TEXT);
        await untouched(order.id);
        // a refund that Stripe alone can take is still made on GraphQL
        const small = await refundOnGraphql(ADMIN_KEY, order, "2.00");
        assert.deepEqual(small.userErrors, []);
        assert.ok(small.refund?.id);
        stripe.refundCalls.length = 0;
        // the admin route makes the refund GraphQL refused, and the person sees the code
        const done = await asKey(ADMIN_KEY, `/orders/${order.id}/refunds`, { amountMinor: 1200, reason: "Return" });
        assert.equal(done.status, 201, JSON.stringify(done.body));
        assert.match(done.body.giftCardCode, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
      });

      test("the executor refuses a GraphQL refund that would make a card even for a person, before any money moves (a card disabled between the route's check and the run)", async () => {
        const { order } = await disabledCardOrder();
        const input = { idOrNumber: order.id, amountMinor: 1400, reason: "Return" };
        await assert.rejects(refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), input, true, true), (e: any) => e instanceof RefundError && e.status === 409 && e.message.includes(`/admin/v1/orgs/${shop.orgId}/orders/${order.id}/refunds`) && e.once === undefined);
        await untouched(order.id);
        // an agent without customer_pii gets the same refusal on GraphQL, as a refusal of access
        await assert.rejects(refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), input, false, true), (e: any) => e instanceof RefundError && e.status === 403 && e.message.includes("/admin/v1/orgs/"));
        await untouched(order.id);
        // not on GraphQL, the same person makes it
        assert.equal((await refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), input, true)).status, 201);
      });
    });

    test("a small refund goes to Stripe alone; the next one takes what Stripe has left and a replacement card the rest", async () => {
      const { order, issued } = await place(1200);
      await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
      const first = await refund(order.id, 200);
      assert.deepEqual([first.status, first.body.allocation.map((a: any) => [a.tender, a.amountMinor])], [201, [["stripe", "200"]]]);
      const second = await refund(order.id, 1100);
      assert.deepEqual(second.body.allocation.map((a: any) => [a.tender, a.amountMinor]), [["replacement_gift_card", "1000"], ["stripe", "100"]]);
      assert.deepEqual(stripe.refundCalls.map(c => c.params.amount), [200, 100]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    /** The replacement card a refund made, and whether `code` opens it. */
    const opens = async (code: string) => {
      const [, replacement] = (await t.pool.query("select id, code_sha256, last_characters, balance_minor from base.cm__gift_cards where org_id=$1 order by legacy_id", [shop.orgId])).rows;
      return { replacement, opens: replacement.code_sha256 === codeHash(code.replace(/-/g, "")) && replacement.last_characters === code.slice(-4) };
    };
    const keyed = async (orderId: string, key: string, amountMinor = 1400) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${orderId}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ amountMinor, reason: "Return" }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    test("a Stripe timeout before the end does not lose the replacement card's code: the run that finishes shows it, once", async () => {
      const { order, issued } = await place(1200);
      await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
      const key = randomUUIDv7();
      stripe.refundFault = "timeout_after";
      const first = await keyed(order.id, key);
      assert.equal(first.status, 502);
      assert.equal(first.body.giftCardCode, undefined);
      const second = await keyed(order.id, key);
      assert.equal(second.status, 201, JSON.stringify(second.body));
      const shown = await opens(second.body.giftCardCode);
      assert.ok(shown.opens, "the code shown opens the replacement card");
      assert.equal(shown.replacement.balance_minor, "1100");
      const listed = second.body.allocation.find((a: any) => a.tender === "replacement_gift_card");
      assert.equal(listed.lastCharacters, shown.replacement.last_characters);
      const third = await keyed(order.id, key);
      assert.deepEqual([third.status, third.body.giftCardCode], [201, undefined], "shown once");
      assert.equal(third.body.allocation.find((a: any) => a.tender === "replacement_gift_card").lastCharacters, shown.replacement.last_characters);
      assert.deepEqual(stripe.refundCalls.map(c => c.params.amount), [300]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("Stripe refusing its share still shows the code of the replacement card the request made", async () => {
      const { order, issued } = await place(1200);
      await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
      stripe.refundFault = "rejected";
      const refused = await keyed(order.id, randomUUIDv7());
      assert.equal(refused.status, 409);
      const shown = await opens(refused.body.giftCardCode);
      assert.ok(shown.opens);
      assert.equal(shown.replacement.balance_minor, "1100");
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    /** A CAD 15.00 order paid through Stripe alone. */
    const plain = async () => {
      const { cart } = await create({ lines: [line(shop.B)] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 1500, paymentIntent: "pi_plain" }));
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const [order] = (await t.pool.query("select * from base.cm__orders where org_id=$1", [shop.orgId])).rows;
      return { order };
    };

    test("a re-run that cannot list Stripe's refunds stops with an unknown outcome instead of asking Stripe again", async () => {
      const { order } = await plain();
      const key = randomUUIDv7();
      stripe.refundFault = "timeout_before";
      assert.equal((await keyed(order.id, key, 500)).status, 502);
      const status = async () => (await t.pool.query("select refunded_minor, financial_status from base.cm__orders where id=$1", [order.id])).rows[0];
      assert.deepEqual(await status(), { refunded_minor: "0", financial_status: "paid" }, "nothing is refunded yet, so the order is still paid");
      stripe.failListRefunds = true;
      const blind = await keyed(order.id, key, 500);
      assert.equal(blind.status, 502);
      assert.equal(stripe.refundCalls.length, 0, "Stripe is not asked again while the list cannot be read");
      stripe.failListRefunds = false;
      assert.equal((await keyed(order.id, key, 500)).status, 201);
      assert.deepEqual(stripe.refundCalls.map(c => c.params.amount), [500]);
      assert.deepEqual(await status(), { refunded_minor: "500", financial_status: "partially_refunded" });
    });

    test("Stripe refusing a refund that is all Stripe leaves the order paid", async () => {
      const { order } = await plain();
      stripe.refundFault = "rejected";
      assert.equal((await keyed(order.id, randomUUIDv7(), 500)).status, 409);
      const [row] = (await t.pool.query("select refunded_minor, financial_status from base.cm__orders where id=$1", [order.id])).rows;
      assert.deepEqual([row.refunded_minor, row.financial_status], ["0", "paid"]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("an expired card on an order Stripe took no part in is refunded to a replacement card", async () => {
      const { order, issued } = await place(2000);
      await t.pool.query("update base.cm__gift_cards set expires_at = now() - interval '1 day' where id=$1", [issued.id]);
      const done = await refund(order.id, 1000);
      assert.equal(done.status, 201, JSON.stringify(done.body));
      assert.deepEqual(done.body.allocation.map((a: any) => [a.tender, a.amountMinor]), [["replacement_gift_card", "1000"]]);
      assert.equal(done.body.redirected[0].reason, "expired");
      assert.deepEqual(stripe.refundCalls, []);
      const [, replacement] = await cards();
      assert.equal(replacement.balance_minor, "1000");
      const [row] = (await t.pool.query("select refunded_minor from base.cm__orders where id=$1", [order.id])).rows;
      assert.equal(row.refunded_minor, "1000");
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  });

  describe("a hold ends once", () => {
    const hold = async () => {
      const issued = await card(500, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      return { card: issued, session, checkoutId: session.key };
    };
    /** Postgres' unique violation on the hold's one closing entry (drizzle puts the driver's error in `cause`). */
    const closedOnce = (e: unknown) => (e as { cause?: { code?: string; constraint?: string } }).cause?.constraint === "cm__gift_card_ledger_closed_once";
    const sameKind = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code === "23505";
    const post = (cardId: string, kind: "commit" | "release", checkoutId: string) => withTx(t.db, async (tx) => {
      const row = await lockCard(tx, shop.orgId, cardId);
      await postGiftEntry(tx, row, kind, kind === "commit" ? 0n : 500n, "checkout", checkoutId);
    });

    test("a committed hold cannot be released or committed again", async () => {
      const { card: issued, session, checkoutId } = await hold();
      const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId, orgId: shop.orgId, sessionId: session.id, amountTotal: 1000, paymentIntent: "pi_once", paymentStatus: "paid" }));
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      await assert.rejects(post(issued.id, "release", checkoutId), closedOnce);
      await assert.rejects(post(issued.id, "commit", checkoutId), sameKind);
      const [{ balance_minor }] = (await t.pool.query("select balance_minor from base.cm__gift_cards where id=$1", [issued.id])).rows;
      assert.equal(balance_minor, "0", "the refused release did not give the money back");
    });

    test("two closers that both read the hold as open end it once, and the one that waited succeeds with nothing to do", async () => {
      const { card: issued, checkoutId } = await hold();
      let second: Promise<bigint> | undefined;
      await withTx(t.db, async (tx) => {
        await finishTender(tx, shop.orgId, checkoutId);
        second = withTx(t.db, (other) => finishTender(other, shop.orgId, checkoutId));
        await new Promise((r) => setTimeout(r, 200));
      });
      await second;
      const rows = (await t.pool.query("select kind from base.cm__gift_card_ledger where org_id=$1 and gift_card_id=$2 order by id", [shop.orgId, issued.id])).rows;
      assert.deepEqual(rows.map(r => r.kind), ["issue", "pending", "release"]);
    });

    test("a released hold cannot be committed", async () => {
      const { card: issued, session, checkoutId } = await hold();
      const expired = stripeEvent("checkout.session.expired", sessionObject({ checkoutId, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000 }));
      assert.equal((await deliver(app, shop.orgId, expired)).status, 200);
      await assert.rejects(post(issued.id, "commit", checkoutId), closedOnce);
      await assert.rejects(post(issued.id, "release", checkoutId), sameKind);
    });
  });

  test("an expired session releases its gift hold exactly once", async () => {
    await card(500, "CHECKOUT-CARD-00013");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    const session = stripe.last();
    const expired = stripeEvent("checkout.session.expired", sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000 }));
    for (let i=0; i<2; i++) assert.equal((await deliver(app, shop.orgId, expired)).status, 200);
    const rows = (await t.pool.query("select kind, amount_minor from base.cm__gift_card_ledger where org_id=$1 order by id", [shop.orgId])).rows;
    assert.deepEqual(rows.map(r => [r.kind, r.amount_minor]), [["issue","500"],["pending","-500"],["release","500"]]);
  });
});
