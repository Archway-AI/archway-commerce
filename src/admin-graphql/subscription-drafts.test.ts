// CORE-SUB-1 phase 2: the subscription draft flow through the real Admin GraphQL route, against a contract made by the real checkout and Stripe
// events (FakeStripe). Expected values are written out by hand from the setup: the Tee in Large at 10.00 CAD on the weekly plan at 10 percent off
// (9.00), two of them, a shop that ships free. The Stripe subscription holds the one item the checkout session asked for.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { query } from "../customer/test-support.ts";
import { customers, orders, outbox, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: subscription drafts", () => {
  let w: World;
  let restoreLog: () => void;
  let token: string;
  let contractGid: string;
  let draftGid: string;
  /** The contract's one line as the Admin API names it before any draft. */
  let lineB: string;
  /** The Tee in Small, added by the draft. */
  let addedLine: string;

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  /** What a draft must not change: the contract, the outbox, and every Stripe product and subscription call. */
  const snapshot = async () => JSON.stringify({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)),
    outbox: await w.t.db.select({ id: outbox.id, topic: outbox.topic, payload: outbox.payload }).from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)),
    subscriptionCalls: w.stripe.subscriptionCalls, products: w.stripe.products,
  }, (_k, v) => typeof v === "bigint" ? v.toString() : v);

  const DRAFT = `id status note deliveryPrice { amount currencyCode } originalContract { id }
    lines(first: 10) { nodes { id title variantTitle quantity sellingPlanName variantId currentPrice { amount } } }
    linesAdded(first: 10) { nodes { id } } linesRemoved(first: 10) { nodes { id } }`;
  const ERRORS = "userErrors { field message code }";

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqldrafts", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    // Stripe made the subscription's items from the session's line items: one item, the Tee at 9.00, two of them, weekly.
    const items = (started.session.params.line_items ?? []).map((item, i) => ({
      id: `si_test_${i}`, object: "subscription_item", quantity: item.quantity,
      price: { id: `price_test_${i}`, product: `prod_session_${i}`, unit_amount: item.price_data!.unit_amount, currency: "cad", recurring: item.price_data!.recurring, tax_behavior: "unspecified" },
    }));
    assert.equal(items.length, 1);
    w.stripe.subscriptionObjects.set(IDS.subscription, { id: IDS.subscription, object: "subscription", status: "active", items: { object: "list", data: items, has_more: false } });
    token = (await w.signIn("ada@example.com")).tokens.access_token;
    const c = await contractRow();
    contractGid = `gid://shopify/SubscriptionContract/${c.legacyId}`;
    const read = await gql(`query($id: ID!) { subscriptionContract(id: $id) { lines(first: 5) { nodes { id } } } }`, { id: contractGid });
    lineB = read.data.subscriptionContract.lines.nodes[0].id;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("subscriptionContractUpdate opens a draft whose lines are the contract's, and changes nothing else", async () => {
    const before = await snapshot();
    const { data } = await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { ${DRAFT} } ${ERRORS} } }`, { id: contractGid });
    const out = data.subscriptionContractUpdate;
    assert.deepEqual(out.userErrors, []);
    draftGid = out.draft.id;
    assert.match(draftGid, /^gid:\/\/shopify\/SubscriptionDraft\/[0-9a-f-]{36}$/);
    assert.deepEqual({ ...out.draft, id: undefined }, {
      id: undefined, status: "ACTIVE", note: null, deliveryPrice: { amount: "0.0", currencyCode: "CAD" }, originalContract: { id: contractGid },
      lines: { nodes: [{ id: lineB, title: "Tee", variantTitle: "Large", quantity: 2, sellingPlanName: "Every week", variantId: w.shop.B.gid, currentPrice: { amount: "9.0" } }] },
      linesAdded: { nodes: [] }, linesRemoved: { nodes: [] },
    });
    const read = await gql(`query($id: ID!) { subscriptionDraft(id: $id) { id lines(first: 5) { nodes { id } } } }`, { id: draftGid });
    assert.deepEqual(read.data.subscriptionDraft, { id: draftGid, lines: { nodes: [{ id: lineB }] } });
    assert.equal(await snapshot(), before, "opening a draft changes no contract, no outbox row and nothing at Stripe");
  });

  test("each draft edit changes the draft and not the contract, Stripe or the outbox", async () => {
    const before = await snapshot();
    const note = await gql(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Leave it at the door", deliveryPrice: "4.00" }) { draft { note deliveryPrice { amount } } ${ERRORS} } }`, { d: draftGid });
    assert.deepEqual(note.data.subscriptionDraftUpdate, { draft: { note: "Leave it at the door", deliveryPrice: { amount: "4.0" } }, userErrors: [] });

    const add = await gql(`mutation($d: ID!, $v: ID!) { subscriptionDraftLineAdd(draftId: $d, input: { productVariantId: $v, quantity: 1, currentPrice: "12.50" }) {
      lineAdded { id title variantTitle quantity sellingPlanName variantId currentPrice { amount } lineDiscountedPrice { amount } } draft { linesAdded(first: 5) { nodes { id } } } ${ERRORS} } }`, { d: draftGid, v: w.shop.A.gid });
    const added = add.data.subscriptionDraftLineAdd;
    assert.deepEqual(added.userErrors, []);
    addedLine = added.lineAdded.id;
    assert.match(addedLine, /^gid:\/\/shopify\/SubscriptionLine\/[0-9a-f-]{36}$/);
    assert.deepEqual({ ...added.lineAdded, id: undefined }, {
      id: undefined, title: "Tee", variantTitle: "Small", quantity: 1, sellingPlanName: "Every week", variantId: w.shop.A.gid, currentPrice: { amount: "12.5" }, lineDiscountedPrice: { amount: "12.5" },
    });
    assert.deepEqual(added.draft.linesAdded.nodes, [{ id: addedLine }]);

    const update = await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 3 }) { lineUpdated { id quantity currentPrice { amount } } ${ERRORS} } }`, { d: draftGid, l: lineB });
    assert.deepEqual(update.data.subscriptionDraftLineUpdate, { lineUpdated: { id: lineB, quantity: 3, currentPrice: { amount: "9.0" } }, userErrors: [] });

    // A line added and then removed leaves the draft as it was, and shows in neither linesAdded nor linesRemoved.
    const extra = await gql(`mutation($d: ID!, $v: ID!) { subscriptionDraftLineAdd(draftId: $d, input: { productVariantId: $v, quantity: 2, currentPrice: "1.00" }) { lineAdded { id } ${ERRORS} } }`, { d: draftGid, v: w.shop.A.gid });
    const extraLine = extra.data.subscriptionDraftLineAdd.lineAdded.id;
    const removed = await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineRemove(draftId: $d, lineId: $l) { lineRemoved { id quantity } discountsUpdated { id } draft { ${DRAFT} } ${ERRORS} } }`, { d: draftGid, l: extraLine });
    const out = removed.data.subscriptionDraftLineRemove;
    assert.deepEqual([out.userErrors, out.lineRemoved, out.discountsUpdated], [[], { id: extraLine, quantity: 2 }, []]);
    assert.deepEqual(out.draft.lines.nodes, [
      { id: lineB, title: "Tee", variantTitle: "Large", quantity: 3, sellingPlanName: "Every week", variantId: w.shop.B.gid, currentPrice: { amount: "9.0" } },
      { id: addedLine, title: "Tee", variantTitle: "Small", quantity: 1, sellingPlanName: "Every week", variantId: w.shop.A.gid, currentPrice: { amount: "12.5" } },
    ]);
    assert.deepEqual([out.draft.note, out.draft.deliveryPrice, out.draft.linesAdded.nodes, out.draft.linesRemoved.nodes], ["Leave it at the door", { amount: "4.0", currencyCode: "CAD" }, [{ id: addedLine }], []]);

    const contract = await gql(`query($id: ID!) { subscriptionContract(id: $id) { note revisionId lines(first: 5) { nodes { id quantity } } } }`, { id: contractGid });
    assert.deepEqual(contract.data.subscriptionContract.lines.nodes, [{ id: lineB, quantity: 2 }]);
    assert.equal(contract.data.subscriptionContract.note, null);
    assert.equal(await snapshot(), before, "draft edits change no contract, no outbox row and nothing at Stripe");
  });

  test("userErrors in Shopify's shape: an unknown draft or line, a bad quantity, a line removed twice, a field a draft cannot change, a discount code", async () => {
    const before = await snapshot();
    const unknownDraft = "gid://shopify/SubscriptionDraft/00000000-0000-4000-8000-000000000000";
    const r1 = await gql(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "x" }) { draft { id } ${ERRORS} } }`, { d: unknownDraft });
    assert.deepEqual(r1.data.subscriptionDraftUpdate, { draft: null, userErrors: [{ field: ["draftId"], message: "Subscription draft does not exist", code: "INVALID" }] });
    const r2 = await gql(`mutation($d: ID!) { subscriptionDraftLineRemove(draftId: $d, lineId: "gid://shopify/SubscriptionLine/00000000-0000-4000-8000-000000000001") { lineRemoved { id } ${ERRORS} } }`, { d: draftGid });
    assert.deepEqual(r2.data.subscriptionDraftLineRemove, { lineRemoved: null, userErrors: [{ field: ["lineId"], message: "Subscription line does not exist on this draft", code: "INVALID" }] });
    const r3 = await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 0 }) { lineUpdated { id } ${ERRORS} } }`, { d: draftGid, l: lineB });
    assert.deepEqual(r3.data.subscriptionDraftLineUpdate, { lineUpdated: null, userErrors: [{ field: ["input", "quantity"], message: "Quantity must be 1 or more", code: "NOT_IN_RANGE" }] });
    // The line the last test added and removed.
    const draft = await gql(`query($id: ID!) { subscriptionDraft(id: $id) { id } }`, { id: draftGid });
    assert.equal(draft.data.subscriptionDraft.id, draftGid);
    const again = await gql(`mutation($d: ID!, $v: ID!) { subscriptionDraftLineAdd(draftId: $d, input: { productVariantId: $v, quantity: 1, currentPrice: "1.00" }) { lineAdded { id } } }`, { d: draftGid, v: w.shop.A.gid });
    const gone = again.data.subscriptionDraftLineAdd.lineAdded.id;
    await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineRemove(draftId: $d, lineId: $l) { ${ERRORS} } }`, { d: draftGid, l: gone });
    const r4 = await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineRemove(draftId: $d, lineId: $l) { lineRemoved { id } ${ERRORS} } }`, { d: draftGid, l: gone });
    assert.deepEqual(r4.data.subscriptionDraftLineRemove, { lineRemoved: null, userErrors: [{ field: ["lineId"], message: "This line was already removed from the draft", code: "ALREADY_REMOVED" }] });
    const r5 = await gql(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { paymentMethodId: "gid://shopify/CustomerPaymentMethod/1", deliveryPrice: "-1.00" }) { draft { id } ${ERRORS} } }`, { d: draftGid });
    assert.deepEqual(r5.data.subscriptionDraftUpdate, { draft: null, userErrors: [
      { field: ["input", "paymentMethodId"], message: "A contract is paid with its Stripe customer's default card; a draft cannot change it", code: "INVALID" },
      { field: ["input", "deliveryPrice"], message: "Delivery price must not be negative", code: "NOT_IN_RANGE" },
    ] });
    const r6 = await gql(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "NOPE") { appliedDiscount { id } ${ERRORS} } }`, { d: draftGid });
    assert.deepEqual(r6.data.subscriptionDraftDiscountCodeApply, { appliedDiscount: null, userErrors: [{ field: ["redeemCode"], message: "Discount code does not exist", code: "INVALID" }] });
    const r7 = await gql(`mutation($d: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: "gid://shopify/SubscriptionManualDiscount/1") { discountRemoved { __typename } ${ERRORS} } }`, { d: draftGid });
    assert.deepEqual(r7.data.subscriptionDraftDiscountRemove.userErrors, [{ field: ["discountId"], message: "This draft has no discount with this id", code: "INVALID" }]);
    assert.equal(await snapshot(), before, "refused edits change no contract, no outbox row and nothing at Stripe");
  });

  test("commit changes the contract and the Stripe subscription's items once, queues one subscription_contracts/update, and a replay changes nothing more", async () => {
    const was = await contractRow();
    const outboxBefore = await w.t.db.select({ id: outbox.id }).from(outbox).where(eq(outbox.orgId, w.shop.orgId));
    const callsBefore = w.stripe.subscriptionCalls.length;
    const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id note revisionId deliveryPrice { amount } lines(first: 5) { nodes { id title variantTitle quantity currentPrice { amount } } } } ${ERRORS} } }`;
    const first = await gql(COMMIT, { d: draftGid }, { "idempotency-key": "draft-commit-1" });
    const expected = {
      contract: {
        id: contractGid, note: "Leave it at the door", revisionId: String(was.version + 1), deliveryPrice: { amount: "4.0" },
        lines: { nodes: [
          { id: lineB, title: "Tee", variantTitle: "Large", quantity: 3, currentPrice: { amount: "9.0" } },
          { id: addedLine, title: "Tee", variantTitle: "Small", quantity: 1, currentPrice: { amount: "12.5" } },
        ] },
      },
      userErrors: [],
    };
    assert.deepEqual(first.data.subscriptionDraftCommit, expected);

    const now = await contractRow();
    assert.equal(now.version, was.version + 1);
    assert.deepEqual([now.note, now.deliveryPriceMinor], ["Leave it at the door", 400n]);
    assert.deepEqual(now.lines.map((l) => [l.variantId, l.quantity, l.unitMinor]), [[w.shop.B.id, 3, "900"], [w.shop.A.id, 1, "1250"]]);

    // Stripe: three products as the checkout names its lines and its shipping, and one change, from the next cycle, that turns the old item into
    // the first line in place (its id kept) and adds the second line and the delivery price: never more entries than items.
    assert.deepEqual(w.stripe.products.map((p) => p.params), [
      { name: "Tee", description: "Large", metadata: { variant_id: w.shop.B.id } },
      { name: "Tee", description: "Small", metadata: { variant_id: w.shop.A.id } },
      // The recurring shipping line is named after the method the subscription was bought with, as the checkout names it.
      { name: "Standard shipping" },
    ]);
    const calls = w.stripe.subscriptionCalls.slice(callsBefore);
    assert.equal(calls.length, 1);
    assert.match(calls[0].key, new RegExp(`^sub-draft-commit-${first.request}-\\d{13}$`), "the request's key, with its run's token");
    assert.deepEqual(calls[0], {
      id: IDS.subscription, kind: "update", key: calls[0].key,
      params: {
        items: [
          { id: "si_test_0", quantity: 3, price_data: { currency: "cad", product: "prod_fake_1", unit_amount: 900, recurring: { interval: "week", interval_count: 1 } } },
          { quantity: 1, price_data: { currency: "cad", product: "prod_fake_2", unit_amount: 1250, recurring: { interval: "week", interval_count: 1 } } },
          { quantity: 1, price_data: { currency: "cad", product: "prod_fake_3", unit_amount: 400, recurring: { interval: "week", interval_count: 1 } } },
        ],
        proration_behavior: "none",
      },
    });

    // One outbox row, subscription_contracts/update, rendered in Shopify's shape.
    const queued = (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).filter((r) => !outboxBefore.some((b) => b.id === r.id));
    assert.deepEqual(queued.map((r) => r.topic), ["subscription_contracts/update"]);
    const [customer] = await w.t.db.select().from(customers).where(eq(customers.id, now.customerId));
    const [origin] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, now.originOrderId!)));
    const body = await renderPayload({ db: w.t.db, orgId: w.shop.orgId, topic: "subscription_contracts/update", shopDomain: "drafts.example", metafieldNamespaces: [], at: new Date() }, queued[0].payload as Json);
    assert.deepEqual(body, {
      admin_graphql_api_id: contractGid, id: Number(now.legacyId),
      billing_policy: { interval: "week", interval_count: 1, min_cycles: null, max_cycles: null }, currency_code: "CAD",
      customer_id: Number(customer.legacyId), admin_graphql_api_customer_id: `gid://shopify/Customer/${customer.legacyId}`,
      delivery_policy: { interval: "week", interval_count: 1 }, status: "active",
      admin_graphql_api_origin_order_id: `gid://shopify/Order/${origin.legacyId}`, origin_order_id: Number(origin.legacyId), revision_id: String(was.version + 1),
    });

    // The same request again (same Idempotency-Key): the stored answer, and nothing changes.
    const settled = await snapshot();
    const replay = await gql(COMMIT, { d: draftGid }, { "idempotency-key": "draft-commit-1" });
    assert.deepEqual(replay.data.subscriptionDraftCommit, expected);
    assert.equal(await snapshot(), settled, "a replay of the commit changes nothing");
    // Another request to commit the same draft is refused.
    const second = await gql(COMMIT, { d: draftGid }, { "idempotency-key": "draft-commit-2" });
    assert.deepEqual(second.data.subscriptionDraftCommit, { contract: null, userErrors: [{ field: ["draftId"], message: "This draft is already committed", code: "COMMITTED" }] });
    assert.equal(await snapshot(), settled);
  });

  test("the Customer Account API shows the committed lines", async () => {
    const res = await query(w.c, token, `{ customer { subscriptionContracts(first: 5) { nodes { id note lines(first: 5) { nodes { id title variantTitle quantity currentPrice { amount } } } } } } }`);
    assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
    assert.deepEqual(res.json.data.customer.subscriptionContracts.nodes, [{
      id: contractGid, note: "Leave it at the door",
      lines: { nodes: [
        { id: lineB, title: "Tee", variantTitle: "Large", quantity: 3, currentPrice: { amount: "9.0" } },
        { id: addedLine, title: "Tee", variantTitle: "Small", quantity: 1, currentPrice: { amount: "12.5" } },
      ] },
    }]);
  });

  test("a draft of a contract that was paused after it was made is refused with STALE_CONTRACT, and changes nothing", async () => {
    const open = await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid });
    const draft = open.data.subscriptionContractUpdate.draft.id;
    await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 5 }) { ${ERRORS} } }`, { d: draft, l: lineB });
    const c = await contractRow();
    assert.equal((await w.admin(`/subscription-contracts/${c.id}/pause`, { by: "staff" })).status, 200);
    const before = await snapshot();
    const out = await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`, { d: draft });
    assert.deepEqual(out.data.subscriptionDraftCommit, {
      contract: null, userErrors: [{ field: ["draftId"], message: "The subscription contract changed after this draft was made: make a new draft", code: "STALE_CONTRACT" }],
    });
    assert.equal(await snapshot(), before, "a stale draft changes nothing");
    assert.deepEqual((await contractRow()).lines.map((l) => l.quantity), [3, 1]);
  });

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const STALE = { field: ["draftId"], message: "The subscription contract changed after this draft was made: make a new draft", code: "STALE_CONTRACT" };
  const COMMIT_ONE = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;
  /** A new draft of the contract whose Large tee line (lineB) has this quantity. */
  const draftWith = async (quantity: number) => {
    const open = await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid });
    const draft = open.data.subscriptionContractUpdate.draft.id as string;
    const edit = await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: ${quantity} }) { ${ERRORS} } }`, { d: draft, l: lineB });
    assert.deepEqual(edit.data.subscriptionDraftLineUpdate.userErrors, []);
    return draft;
  };
  /** What Stripe bills now: the items of the last change of items that reached it, as [quantity, unit amount]. */
  const stripeItems = () => {
    const last = [...w.stripe.subscriptionCalls].reverse().find((c) => c.params?.items);
    return (last!.params!.items ?? []).filter((i) => !i.deleted).map((i) => [i.quantity, i.price_data!.unit_amount]);
  };
  /** What the contract says Stripe bills: its lines, then its delivery price as an item of its own. */
  const contractItems = async () => {
    const c = await contractRow();
    return [...c.lines.map((l) => [l.quantity, Number(l.unitMinor)]), ...(c.deliveryPriceMinor > 0n ? [[1, Number(c.deliveryPriceMinor)]] : [])];
  };

  test("two drafts committed at once: one wins, the other is refused before Stripe is asked, and Stripe bills what the contract holds", async () => {
    const c = await contractRow();
    if (c.status === "paused") assert.equal((await w.admin(`/subscription-contracts/${c.id}/resume`, { by: "staff" })).status, 200);
    const five = await draftWith(5);
    const eight = await draftWith(8);
    // The commit of quantity 5 reaches Stripe after 60 ms, the one of 8 after 10 ms: the old code let both change Stripe, and the slower one landed last.
    w.stripe.beforeSubscriptionUpdate = async (_key, params) => {
      const quantity = params.items?.find((i) => !i.deleted && (i.quantity === 5 || i.quantity === 8))?.quantity;
      if (quantity) await delay(quantity === 5 ? 60 : 10);
    };
    const calls = w.stripe.subscriptionCalls.length;
    const products = w.stripe.products.length;
    let results;
    try {
      results = await Promise.all([gql(COMMIT_ONE, { d: five }), gql(COMMIT_ONE, { d: eight })]);
    } finally {
      w.stripe.beforeSubscriptionUpdate = null;
    }
    const won = results.filter((r) => r.data.subscriptionDraftCommit.contract);
    const lost = results.filter((r) => !r.data.subscriptionDraftCommit.contract);
    assert.equal(won.length, 1, "exactly one commit wins");
    assert.deepEqual(lost[0].data.subscriptionDraftCommit.userErrors, [STALE]);
    // Stripe was changed once, by the winner: the loser made no product and no change.
    assert.deepEqual(w.stripe.subscriptionCalls.slice(calls).map((x) => x.key.replace(/-\d{13}$/, "")), [`sub-draft-commit-${won[0].request}`]);
    assert.ok(w.stripe.products.slice(products).every((x) => x.key.startsWith(`sub-draft-${won[0].request}-`)));
    assert.deepEqual(stripeItems(), await contractItems());
    assert.ok([5, 8].includes((await contractItems())[0][0]));
  });

  test("a pause that arrives while a commit is changing Stripe waits for it: the contract is paused with the draft's lines, which Stripe bills", async () => {
    const c = await contractRow();
    assert.equal(c.status, "active");
    const draft = await draftWith(6);
    let pausing: Promise<Response> | Response | undefined;
    w.stripe.beforeSubscriptionUpdate = async (_key, params) => {
      if (!params.items || pausing) return;
      pausing = w.admin(`/subscription-contracts/${c.id}/pause`, { by: "staff" });
      await delay(100);
    };
    let out;
    try {
      out = await gql(COMMIT_ONE, { d: draft });
    } finally {
      w.stripe.beforeSubscriptionUpdate = null;
    }
    assert.deepEqual(out.data.subscriptionDraftCommit.userErrors, []);
    assert.equal((await pausing!).status, 200);
    const row = await contractRow();
    assert.deepEqual([row.status, row.version, row.lines[0].quantity], ["paused", c.version + 2, 6]);
    assert.deepEqual(stripeItems(), await contractItems());
  });

  test("a draft holds at most 20 items with the delivery price counted as one, refused at the edit and not at the commit", async () => {
    const c = await contractRow();
    assert.equal(c.deliveryPriceMinor > 0n, true, "the contract's delivery price is one of Stripe's items");
    const draft = await draftWith(4);
    const ADD = `mutation($d: ID!, $v: ID!) { subscriptionDraftLineAdd(draftId: $d, input: { productVariantId: $v, quantity: 1, currentPrice: "1.00" }) { lineAdded { id } ${ERRORS} } }`;
    const UPDATE = `mutation($d: ID!, $p: Decimal!) { subscriptionDraftUpdate(draftId: $d, input: { deliveryPrice: $p }) { draft { id } ${ERRORS} } }`;
    const TOO_MANY = "Stripe bills at most 20 items on a subscription, the delivery price included";
    for (let n = c.lines.length; n < 19; n++) {
      assert.deepEqual((await gql(ADD, { d: draft, v: w.shop.A.gid })).data.subscriptionDraftLineAdd.userErrors, [], `line ${n + 1}`);
    }
    // 19 lines and the delivery price are 20 items: a 20th line is refused now, not by the commit.
    assert.deepEqual((await gql(ADD, { d: draft, v: w.shop.A.gid })).data.subscriptionDraftLineAdd,
      { lineAdded: null, userErrors: [{ field: ["input"], message: TOO_MANY, code: "TOO_MANY_LINES" }] });
    // Without a delivery price the 20th line fits; a delivery price is then refused.
    assert.deepEqual((await gql(UPDATE, { d: draft, p: "0.00" })).data.subscriptionDraftUpdate.userErrors, []);
    assert.deepEqual((await gql(ADD, { d: draft, v: w.shop.A.gid })).data.subscriptionDraftLineAdd.userErrors, []);
    assert.deepEqual((await gql(UPDATE, { d: draft, p: "4.00" })).data.subscriptionDraftUpdate,
      { draft: null, userErrors: [{ field: ["input", "deliveryPrice"], message: TOO_MANY, code: "TOO_MANY_LINES" }] });
  });
});
