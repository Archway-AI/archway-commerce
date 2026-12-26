// SUB-APP-OWNERSHIP1 (db/0807): an app with write_own_subscription_contracts changes the subscription contracts it owns, and nothing else. Through the
// real Admin GraphQL route, the real checkout, Stripe events (FakeStripe) and standalone governance, with Base (FakeBase) for a billing attempt:
//   - a checkout of plans of one app's group makes a contract that app owns; a plan of the shop's or of another app leaves the contract the shop's;
//   - the owning app runs the portal's whole lifecycle; another app, or any app on the shop's contract, is refused INVALID with no governance request,
//     nothing handed to Base and no Stripe call;
//   - a draft is refused once its contract is given to another app or back to the shop (lesson 19), and an app deleted gives its contracts back;
//   - only an owner chooses a contract's app; an agent key that is not an app stays refused every person-only subscription action.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, count, eq } from "drizzle-orm";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { fakeDeps, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import {
  apps, customerPaymentMethods, customers, govRequests, sellingPlanGroups, sellingPlans, shippingRates, shippingZones, subscriptionContracts, subscriptionDrafts,
} from "../db/schema.ts";
import { baseGovernance } from "../governance/base.ts";
import { buildExecutors } from "../governance/executors.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { createKey } from "../governance/keys.ts";
import { SUBSCRIPTION_PERSON_ONLY } from "../governance/person-only.ts";
import { DEFAULT_RULES, evaluate } from "../governance/policy.ts";
import type { Actor } from "../governance/port.ts";
import { GovernanceError } from "../governance/port.ts";
import { governed, runApproved } from "../governance/run.ts";
import type { GovRuntime } from "../governance/run.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { createGroup, deleteGroup, updateGroup } from "../subscriptions/plans.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, gqlTime, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const NOT_OWNER = "The app does not own this subscription contract";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const second = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);

describe("subscription contracts an app owns (db/0807)", () => {
  let w: World;
  let restoreLog: () => void;
  let base: FakeBase;
  let baseApp: Awaited<ReturnType<typeof createApp>>;
  type App = { id: string; token: string; actor: Actor };
  let appA: App;
  let appB: App;
  let appC: App;
  let ownerKeyId: string;
  let staffKey: string;
  let agentKey: string;
  let shopPlan: string;
  let planA: string;
  let planB: string;
  let groupA: string;
  /** The contracts the checkouts made: App A's, the shop's, and one of mixed plans. */
  const contract: Record<"a" | "shop" | "mixed", { id: string; gid: string }> = {} as never;
  let ada: { id: string; gid: string };
  let card: string;

  const ERRORS = "userErrors { field message code }";
  const post = (document: string, variables: Json, token: string, app = () => w.app) => app().request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query: document, variables }),
  });
  const gql = async (document: string, variables: Json, token = ADMIN_TOKEN, app = () => w.app) => {
    const res = await post(document, variables, token, app);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const UPDATE = `mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`;
  const DRAFT_UPDATE = `mutation($d: ID!, $i: SubscriptionDraftInput!) { subscriptionDraftUpdate(draftId: $d, input: $i) { draft { id status } ${ERRORS} } }`;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id status nextBillingDate
    deliveryMethod { ... on SubscriptionDeliveryMethodShipping { address { city } } } } ${ERRORS} } }`;
  const SKIP = `mutation($id: ID!, $index: Int = 1) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: $index } }) { billingCycle { skipped } ${ERRORS} } }`;
  const UNSKIP = `mutation($id: ID!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } ${ERRORS} } }`;
  const SET_DATE = `mutation($id: ID!, $date: DateTime!) { subscriptionContractSetNextBillingDate(contractId: $id, date: $date) { contract { nextBillingDate } ${ERRORS} } }`;
  const BILL = `mutation($id: ID!, $input: SubscriptionBillingAttemptInput!) { subscriptionBillingAttemptCreate(subscriptionContractId: $id, subscriptionBillingAttemptInput: $input) {
    subscriptionBillingAttempt { id ready } ${ERRORS} } }`;
  const CREATE = `mutation($input: SubscriptionContractCreateInput!) { subscriptionContractCreate(input: $input) { draft { id } ${ERRORS} } }`;
  const ATOMIC = `mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { id } ${ERRORS} } }`;
  const VANCOUVER = { firstName: "Ada", lastName: "Lovelace", address1: "55 King St", city: "Vancouver", provinceCode: "BC", countryCode: "CA", zip: "V6B 1A1" };

  const rowOf = async (id: string) => (await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.id, id))))[0];
  const draftRow = async (gid: string) => (await w.t.db.select().from(subscriptionDrafts)
    .where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, gid.split("/").pop()!))))[0];
  const govCount = async () => (await w.t.db.select({ n: count() }).from(govRequests).where(eq(govRequests.orgId, w.shop.orgId)))[0].n;
  const json = (v: unknown) => JSON.stringify(v, (_k, x) => typeof x === "bigint" ? x.toString() : x);
  /** What a refusal must leave as it was: every contract and draft, the governance ledger, Base's requests and every Stripe write. */
  const snapshot = async () => json({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)).orderBy(subscriptionContracts.legacyId),
    drafts: await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.orgId, w.shop.orgId)).orderBy(subscriptionDrafts.createdAt, subscriptionDrafts.id),
    gov: await govCount(), base: base.requests.size,
    stripe: [w.stripe.subscriptionCalls.length, w.stripe.payCalls.length, w.stripe.createdSubscriptions.length, w.stripe.products.length],
  });
  const refusedAll = (out: { userErrors: { message: string; code: string }[] }) => assert.deepEqual(out.userErrors.map((e) => [e.code, e.message]), [["INVALID", NOT_OWNER]]);

  /** An app installed with these scopes: its token, and the actor its requests are recorded under. */
  const install = async (title: string, scopes: string[]): Promise<App> => withTx(w.t.db, async (tx) => {
    const made = await createShopApp(tx, w.shop.orgId, { title, kind: "custom", scopes }, "test");
    // Installed by an owner: an offline token acts for the person who installed it.
    const { installation, token } = await installApp(tx, w.shop.orgId, made.id, scopes, { display: "Owner two", keyId: ownerKeyId }, { merge: false });
    const actor: Actor = { kind: "agent", id: installation.id, display: title, role: "agent", orgId: w.shop.orgId, onBehalfOf: ownerKeyId,
      app: { appId: made.id, installationId: installation.id, title, clientId: made.clientId } };
    return { id: made.id, token: token!.token, actor };
  });
  /** A checkout of these lines completed by Stripe: the contract it made. */
  const checkout = async (lines: { variant: { gid: string }; plan: string }[], subscription: string, invoice: string) => {
    const started = await startCheckout(w, await planCart(w.shop, lines.map((l) => ({ ...l, quantity: 1 })), "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com", subscription, invoice }))).status, 200);
    const [row] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, subscription)));
    return { row, checkoutId: started.checkout.id };
  };
  const planGid = async (groupId: string, name: string) => {
    const [plan] = await w.t.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, w.shop.orgId), eq(sellingPlans.groupId, groupId), eq(sellingPlans.name, name)));
    return `gid://shopify/SellingPlan/${plan.legacyId}`;
  };
  const group = (name: string, plan: string, appId?: string | null) => ({
    name, options: ["Delivery every"], productIds: [w.product.id], ...(appId === undefined ? {} : { appId }),
    plans: [{ name: plan, options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, adjustment: { type: "percentage", value: 10 } }],
  });
  const assign = (contractId: string, appId: string | null, token = ADMIN_TOKEN) => w.admin(`/subscription-contracts/${contractId}/app`, { appId }, "POST", token);
  const newContractInput = (over: Json = {}) => ({
    customerId: ada.gid, nextBillingDate: second(Date.now() + 10 * DAY).toISOString(), currencyCode: "CAD",
    contract: { paymentMethodId: card, billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: "0.00",
      deliveryMethod: { shipping: { address: VANCOUVER, shippingOption: { title: "Courier" } } } }, ...over,
  });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subappown", { flatShippingMinor: 0n });
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 0n });
    ownerKeyId = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner two" })).id;
    staffKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
    agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops agent", onBehalfOf: ownerKeyId })).key;
    const write = ["read_own_subscription_contracts", "write_own_subscription_contracts", "read_customer_payment_methods"];
    appA = await install("Archway Subscriptions", write);
    appB = await install("Other subscriptions", write);
    appC = await install("Read only", ["read_own_subscription_contracts"]);

    // The shop's group, App A's and App B's, each made by the owner through the REST route.
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const madeA = await w.admin("/selling-plan-groups", group("App A plans", "A weekly", appA.id));
    assert.equal(madeA.status, 201, await madeA.clone().text());
    groupA = ((await madeA.json()) as { id: string; appId: string }).id;
    assert.equal((await w.admin("/selling-plan-groups", group("App B plans", "B weekly", appB.id))).status, 201);
    const groups = await w.t.db.select().from(sellingPlanGroups).where(eq(sellingPlanGroups.orgId, w.shop.orgId));
    assert.deepEqual(groups.map((g) => [g.name, g.appId]).sort(), [["App A plans", appA.id], ["App B plans", appB.id], ["Subscribe and save", null]]);
    shopPlan = await planGid(groups.find((g) => g.appId === null)!.id, "Every week");
    planA = await planGid(groupA, "A weekly");
    planB = await planGid(groups.find((g) => g.appId === appB.id)!.id, "B weekly");

    // App A's contract: Stripe's subscription is created and its first invoice paid (cycle 0).
    const a = await checkout([{ variant: w.shop.B, plan: planA }], IDS.subscription, IDS.firstInvoice);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", a.checkoutId))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, a.checkoutId, { id: IDS.firstInvoice, reason: "subscription_create", total: 900 })))).status, 200);
    const shop = await checkout([{ variant: w.shop.B, plan: shopPlan }], "sub_shop", "in_shop");
    const mixed = await checkout([{ variant: w.shop.B, plan: planA }, { variant: w.shop.A, plan: shopPlan }], "sub_mixed", "in_mixed");
    for (const [k, c] of [["a", a.row], ["shop", shop.row], ["mixed", mixed.row]] as const) contract[k] = { id: c.id, gid: `gid://shopify/SubscriptionContract/${c.legacyId}` };

    const [row] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, a.row.customerId)));
    ada = { id: row.id, gid: `gid://shopify/Customer/${row.legacyId}` };
    const cardObject = { id: "pm_card_ada", object: "payment_method", type: "card", created: 1_900_000_000, customer: IDS.customer, billing_details: { name: "Ada Lovelace" },
      card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2031 } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_method.attached", cardObject, "evt_pm_ada"))).status, 200);
    const [method] = await w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId));
    card = `gid://shopify/CustomerPaymentMethod/${method.id}`;

    base = await new FakeBase().start();
    base.setRule(w.shop.orgId, "cm.subscription.billing_attempt_create", { level: 2 });
    baseApp = await createApp(w.t.db, fakeDeps(w.stripe), {
      admin: {}, outbox: outboxDepsFromEnv({}), email: w.c.deps.email, customer: w.c.deps,
      governance: baseGovernance(w.t.db, { url: base.url, key: base.agentKey, timeoutMs: 2000 }),
    });
  });
  after(async () => {
    restoreLog();
    await base?.stop();
    await w.t.drop();
  });

  test("a checkout's contract is the app's whose group holds every plan it bills; a plan of the shop's or of two owners leaves it the shop's", async () => {
    assert.deepEqual([(await rowOf(contract.a.id)).appId, (await rowOf(contract.shop.id)).appId, (await rowOf(contract.mixed.id)).appId], [appA.id, null, null]);
    // A and B's plans together: still the shop's.
    const both = await checkout([{ variant: w.shop.B, plan: planA }, { variant: w.shop.A, plan: planB }], "sub_both", "in_both");
    assert.equal(both.row.appId, null);
    // The REST read names the owner.
    const read = await w.admin(`/subscription-contracts/${contract.a.id}`, {}, "GET");
    assert.equal(((await read.json()) as { appId: string }).appId, appA.id);
  });

  test("App A runs the portal's lifecycle on its own contract: draft (address, date, pause, resume) and commit, skip and unskip, next billing date", async () => {
    const id = contract.a.gid;
    const open = async () => {
      const out = (await gql(UPDATE, { id }, appA.token)).subscriptionContractUpdate;
      assert.deepEqual(out.userErrors, []);
      assert.equal((await draftRow(out.draft.id)).appId, appA.id, "the draft is App A's");
      return out.draft.id as string;
    };
    const commitWith = async (input: Json) => {
      const d = await open();
      assert.deepEqual((await gql(DRAFT_UPDATE, { d, i: input }, appA.token)).subscriptionDraftUpdate.userErrors, []);
      const out = (await gql(COMMIT, { d }, appA.token)).subscriptionDraftCommit;
      assert.deepEqual(out.userErrors, []);
      return out.contract;
    };
    const date = second(Date.now() + 20 * DAY);
    const moved = await commitWith({ deliveryMethod: { shipping: { address: VANCOUVER } }, nextBillingDate: gqlTime(date) });
    // The payload's address is personal data, which App A (no read_customers) is shown empty; the contract has it.
    assert.deepEqual([moved.deliveryMethod.address.city, moved.nextBillingDate, moved.status], [null, gqlTime(date), "ACTIVE"]);
    assert.equal((await rowOf(contract.a.id)).deliveryMethod?.address?.city, "Vancouver");
    assert.equal((await commitWith({ status: "PAUSED" })).status, "PAUSED");
    assert.equal((await commitWith({ status: "ACTIVE" })).status, "ACTIVE");

    assert.deepEqual((await gql(SKIP, { id }, appA.token)).subscriptionBillingCycleSkip, { billingCycle: { skipped: true }, userErrors: [] });
    assert.deepEqual((await gql(UNSKIP, { id }, appA.token)).subscriptionBillingCycleUnskip, { billingCycle: { skipped: false }, userErrors: [] });
    const soon = second(Date.now() + 12 * HOUR);
    assert.deepEqual((await gql(SET_DATE, { id, date: gqlTime(soon) }, appA.token)).subscriptionContractSetNextBillingDate,
      { contract: { nextBillingDate: gqlTime(soon) }, userErrors: [] });
    assert.equal((await rowOf(contract.a.id)).appId, appA.id, "the contract stays App A's");
  });

  test("App A bills its own contract: standalone runs the attempt; in base mode the request goes to Base", async () => {
    // Stripe's period now ends in 12 hours: the next cycle is due then.
    const soon = Math.floor(Date.now() / 1000) + 12 * 3600;
    const checkoutId = (await rowOf(contract.a.id)).checkoutId;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", checkoutId, { current_period_end: soon }))).status, 200);
    const pays = w.stripe.payCalls.length;
    const billed = (await gql(BILL, { id: contract.a.gid, input: { idempotencyKey: "app-a-1" } }, appA.token)).subscriptionBillingAttemptCreate;
    assert.deepEqual(billed.userErrors, []);
    assert.ok(billed.subscriptionBillingAttempt.id, "a claim of the cycle due within 24 hours");
    assert.equal(w.stripe.payCalls.length, pays, "the cycle has no invoice yet: nothing is paid now");
    const seen = base.requests.size;
    const inBase = (await gql(BILL, { id: contract.a.gid, input: { idempotencyKey: "app-a-base" } }, appA.token, () => baseApp)).subscriptionBillingAttemptCreate;
    assert.equal(inBase.subscriptionBillingAttempt, null);
    assert.match(inBase.userErrors[0].message, /^PENDING_APPROVAL: this action moves money, which Base runs/);
    assert.equal(base.requests.size, seen + 1, "Base has App A's request");
  });

  test("App A makes contracts of its own (subscriptionContractCreate and AtomicCreate) and then changes them", async () => {
    const created = (await gql(CREATE, { input: newContractInput() }, appA.token)).subscriptionContractCreate;
    assert.deepEqual(created.userErrors, []);
    assert.equal((await draftRow(created.draft.id)).appId, appA.id);
    const line = { productVariantId: w.shop.B.gid, quantity: 1, currentPrice: "9.00", sellingPlanId: planA };
    const added = await gql(`mutation($d: ID!, $l: SubscriptionLineInput!) { subscriptionDraftLineAdd(draftId: $d, input: $l) { ${ERRORS} } }`, { d: created.draft.id, l: line }, appA.token);
    assert.deepEqual(added.subscriptionDraftLineAdd.userErrors, []);
    const committed = (await gql(COMMIT, { d: created.draft.id }, appA.token)).subscriptionDraftCommit;
    assert.deepEqual(committed.userErrors, []);
    const atomic = (await gql(ATOMIC, { input: { ...newContractInput(), lines: [{ line }] } }, appA.token)).subscriptionContractAtomicCreate;
    assert.deepEqual(atomic.userErrors, []);
    for (const gid of [committed.contract.id, atomic.contract.id]) {
      const legacy = BigInt(gid.split("/").pop()!);
      const [row] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.legacyId, legacy)));
      assert.equal(row.appId, appA.id, gid);
      // Nothing billed yet: the next cycle is cycle 0.
      assert.deepEqual((await gql(SKIP, { id: gid, index: 0 }, appA.token)).subscriptionBillingCycleSkip.userErrors, [], "App A changes the contract it made");
      refusedAll((await gql(UPDATE, { id: gid }, appB.token)).subscriptionContractUpdate);
    }
    // A person's new contract is the shop's.
    const byOwner = (await gql(ATOMIC, { input: { ...newContractInput(), lines: [{ line }] } })).subscriptionContractAtomicCreate;
    assert.deepEqual(byOwner.userErrors, []);
    const [mine] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.legacyId, BigInt(byOwner.contract.id.split("/").pop()!)));
    assert.equal(mine.appId, null);
  });

  test("the shop's contract: an app holding the scope is refused every write, before a governance request, Base or Stripe", async () => {
    const id = contract.shop.gid;
    // An open draft of the shop's contract, a person's, which no app may edit or commit either.
    const personDraft = (await gql(UPDATE, { id })).subscriptionContractUpdate.draft.id;
    const held = await snapshot();
    for (const token of [appA.token, appB.token]) {
      refusedAll((await gql(UPDATE, { id }, token)).subscriptionContractUpdate);
      refusedAll((await gql(DRAFT_UPDATE, { d: personDraft, i: { note: "x" } }, token)).subscriptionDraftUpdate);
      refusedAll((await gql(COMMIT, { d: personDraft }, token)).subscriptionDraftCommit);
      refusedAll((await gql(SKIP, { id }, token)).subscriptionBillingCycleSkip);
      refusedAll((await gql(SET_DATE, { id, date: gqlTime(second(Date.now() + 9 * DAY)) }, token)).subscriptionContractSetNextBillingDate);
      refusedAll((await gql(BILL, { id, input: { idempotencyKey: randomUUID() } }, token)).subscriptionBillingAttemptCreate);
      refusedAll((await gql(BILL, { id, input: { idempotencyKey: randomUUID() } }, token, () => baseApp)).subscriptionBillingAttemptCreate);
    }
    assert.equal(await snapshot(), held, "no request, no Base request, no Stripe call, nothing written");
    // A draft id that is not a draft's uuid is refused before governance too.
    const malformed = (await gql(DRAFT_UPDATE, { d: "gid://shopify/SubscriptionDraft/12", i: { note: "x" } }, appA.token)).subscriptionDraftUpdate;
    assert.deepEqual([malformed.draft, malformed.userErrors.map((e: { code: string }) => e.code)], [null, ["INVALID"]]);
    assert.equal(await snapshot(), held, "nor is a malformed id");
    // Unskip: a cycle the owner skipped, which no app may give back.
    assert.deepEqual((await gql(SKIP, { id })).subscriptionBillingCycleSkip.userErrors, []);
    const skipped = await snapshot();
    refusedAll((await gql(UNSKIP, { id }, appA.token)).subscriptionBillingCycleUnskip);
    assert.equal(await snapshot(), skipped);
    // The REST contract routes take no app token at all.
    for (const verb of ["pause", "resume", "cancel", "skip", "app"]) {
      assert.equal((await w.admin(`/subscription-contracts/${contract.shop.id}/${verb}`, { appId: appA.id }, "POST", appA.token)).status, 401, verb);
    }
    assert.equal(await snapshot(), skipped);
  });

  test("the actions themselves refuse an app that does not own the contract, whatever reached them (a request stored before, or replayed)", async () => {
    const rt: GovRuntime = { db: w.t.db, gov: standaloneGovernance(w.t.db), executors: buildExecutors({ stripe: w.stripe }) };
    const held = { contract: json(await rowOf(contract.shop.id)), stripe: json([w.stripe.subscriptionCalls.length, w.stripe.payCalls.length]) };
    for (const action of ["cm.subscription.pause", "cm.subscription.resume", "cm.subscription.cancel", "cm.subscription.skip", "cm.subscription.draft_open",
      "cm.subscription.set_next_billing_date", "cm.subscription.unskip", "cm.subscription.billing_attempt_create"] as const) {
      const params = { contractId: contract.shop.id, customerId: null, by: "app", date: second(Date.now() + 9 * DAY).toISOString(), skippedAt: new Date().toISOString(), idempotencyKey: randomUUID() };
      await assert.rejects(governed(rt, { action, params, actor: appA.actor, idempotencyKey: randomUUIDv7() }), (e: Error) => e.message === NOT_OWNER, action);
    }
    assert.deepEqual({ contract: json(await rowOf(contract.shop.id)), stripe: json([w.stripe.subscriptionCalls.length, w.stripe.payCalls.length]) }, held);
    // An app may not run a person's approved request (it would act on the person's contracts), nor another app's.
    const asked = await rt.gov.submit({ action: "cm.subscription.draft_open", params: { contractId: contract.shop.id }, actor: { ...appB.actor, app: undefined, kind: "person", role: "owner" }, idempotencyKey: randomUUIDv7() });
    await assert.rejects(runApproved(rt, w.shop.orgId, asked.id, appA.actor), (e: unknown) => e instanceof GovernanceError && e.code === "person_only");
  });

  test("App B is refused App A's contract, App A's open draft and App A's selling plan group", async () => {
    const d = (await gql(UPDATE, { id: contract.a.gid }, appA.token)).subscriptionContractUpdate.draft.id;
    const held = await snapshot();
    refusedAll((await gql(UPDATE, { id: contract.a.gid }, appB.token)).subscriptionContractUpdate);
    refusedAll((await gql(DRAFT_UPDATE, { d, i: { note: "B was here" } }, appB.token)).subscriptionDraftUpdate);
    refusedAll((await gql(COMMIT, { d }, appB.token)).subscriptionDraftCommit);
    refusedAll((await gql(SKIP, { id: contract.a.gid }, appB.token)).subscriptionBillingCycleSkip);
    refusedAll((await gql(BILL, { id: contract.a.gid, input: { idempotencyKey: randomUUID() } }, appB.token)).subscriptionBillingAttemptCreate);
    assert.equal(await snapshot(), held);
    // The owner opened this one: App A may not touch a person's draft either.
    const ownerDraft = (await gql(UPDATE, { id: contract.a.gid })).subscriptionContractUpdate.draft.id;
    refusedAll((await gql(DRAFT_UPDATE, { d: ownerDraft, i: { note: "A" } }, appA.token)).subscriptionDraftUpdate);

    // Groups: App B can change neither App A's group nor give its own away; an app's new group is its own.
    const [a] = await w.t.db.select().from(sellingPlanGroups).where(eq(sellingPlanGroups.id, groupA));
    await withTx(w.t.db, async (tx) => {
      await assert.rejects(updateGroup(tx, w.shop.orgId, groupA, a.version, { name: "Mine now" }, { app: appB.id, owner: false }), { status: 403, message: "The app does not own this selling plan group" });
      await assert.rejects(deleteGroup(tx, w.shop.orgId, groupA, a.version, appB.id), { status: 403, message: "The app does not own this selling plan group" });
      await assert.rejects(updateGroup(tx, w.shop.orgId, groupA, a.version, { appId: null }, { app: appA.id, owner: false }), { status: 403, message: "An app can only assign a selling plan group to itself" });
      const input = { name: "B's own", options: [], plans: [{ name: "Weekly", description: undefined, options: [], position: 0, trialDays: 0, billing: { interval: "WEEK" as const, intervalCount: 1 }, terms: null, adjustment: { type: "none" as const, value: 0 } }] };
      await assert.rejects(createGroup(tx, w.shop.orgId, { ...input, appId: appA.id }, { app: appB.id, owner: false }), { status: 403, message: "An app can only assign a selling plan group to itself" });
      assert.equal((await createGroup(tx, w.shop.orgId, input, { app: appB.id, owner: false })).appId, appB.id);
      throw new Error("rollback");
    }).catch((e: Error) => assert.equal(e.message, "rollback"));
    // Only an owner gives a group to an app: a staff person and an agent key are refused by the route, before governance stores a request that could
    // never run (a group's app owns the contracts its checkouts make). Naming the owner the group already has is no choice and is not refused here.
    for (const token of [staffKey, agentKey]) {
      const gov = await govCount();
      const res = await w.admin("/selling-plan-groups", group("Staff plans", "S weekly", appB.id), "POST", token);
      assert.equal(res.status, 403, await res.clone().text());
      assert.equal(((await res.json()) as { code?: string }).code, "owner_only");
      assert.equal((await w.t.db.select().from(sellingPlanGroups).where(eq(sellingPlanGroups.name, "Staff plans"))).length, 0);
      const patched = await w.admin(`/selling-plan-groups/${groupA}`, { appId: null, expectedVersion: a.version }, "PATCH", token);
      assert.equal(patched.status, 403, await patched.clone().text());
      assert.equal(await govCount(), gov, "no pending request is stored");
    }
    assert.equal((await w.t.db.select().from(sellingPlanGroups).where(eq(sellingPlanGroups.id, groupA)))[0].appId, appA.id);
    // The owner names only an app of the shop.
    assert.equal((await w.admin(`/selling-plan-groups/${groupA}`, { appId: randomUUID(), expectedVersion: a.version }, "PATCH")).status, 422);
  });

  test("lesson 19: once the owner gives the contract to App B or back to the shop, App A's open draft is refused, with no Stripe call", async () => {
    const d = (await gql(UPDATE, { id: contract.a.gid }, appA.token)).subscriptionContractUpdate.draft.id;
    assert.deepEqual((await gql(DRAFT_UPDATE, { d, i: { status: "PAUSED" } }, appA.token)).subscriptionDraftUpdate.userErrors, []);
    for (const to of [appB.id, null]) {
      const res = await assign(contract.a.id, to);
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(((await res.json()) as { appId: string | null }).appId, to);
      const held = await snapshot();
      refusedAll((await gql(DRAFT_UPDATE, { d, i: { status: "ACTIVE" } }, appA.token)).subscriptionDraftUpdate);
      refusedAll((await gql(COMMIT, { d }, appA.token)).subscriptionDraftCommit);
      assert.equal(await snapshot(), held, "contract untouched, no request, no Stripe call");
    }
    // The action refuses it under the lock too, for a request that got past the first check.
    const rt: GovRuntime = { db: w.t.db, gov: standaloneGovernance(w.t.db), executors: buildExecutors({ stripe: w.stripe }) };
    const draftId = d.split("/").pop()!;
    await assert.rejects(governed(rt, { action: "cm.subscription.draft_edit", params: { draftId, op: "update", body: { note: "late" } }, actor: appA.actor, idempotencyKey: randomUUIDv7() }),
      (e: Error) => e.message === NOT_OWNER);
    // Given back to App A: each change of owner made the contract a new version, so the old draft is stale and a new one commits.
    assert.equal((await assign(contract.a.id, appA.id)).status, 200);
    assert.deepEqual((await gql(COMMIT, { d }, appA.token)).subscriptionDraftCommit.userErrors.map((e: { code: string }) => e.code), ["STALE_CONTRACT"]);
    const fresh = (await gql(UPDATE, { id: contract.a.gid }, appA.token)).subscriptionContractUpdate.draft.id;
    assert.deepEqual((await gql(DRAFT_UPDATE, { d: fresh, i: { status: "PAUSED" } }, appA.token)).subscriptionDraftUpdate.userErrors, []);
    assert.deepEqual((await gql(COMMIT, { d: fresh }, appA.token)).subscriptionDraftCommit.userErrors, []);
    assert.equal((await rowOf(contract.a.id)).status, "paused");
  });

  test("only an owner chooses a contract's app: staff, an agent key and an app are refused; a deleted app's contracts go back to the shop", async () => {
    const before = await rowOf(contract.shop.id);
    const owned = (await snapshot());
    assert.equal((await assign(contract.shop.id, appA.id, staffKey)).status, 403);
    assert.equal((await assign(contract.shop.id, appA.id, agentKey)).status, 403);
    assert.equal((await assign(contract.shop.id, appA.id, appA.token)).status, 401);
    const viaGraphql = (await gql(UPDATE, { id: contract.shop.gid }, appA.token)).subscriptionContractUpdate;
    refusedAll(viaGraphql);
    assert.equal(await snapshot(), owned);
    assert.equal((await assign(contract.shop.id, randomUUID())).status, 422, "an app the shop does not have");
    // The owner gives the shop's contract to App A, which may then change it.
    assert.equal((await assign(contract.shop.id, appA.id)).status, 200);
    const after = await rowOf(contract.shop.id);
    assert.deepEqual([after.appId, after.version], [appA.id, before.version + 1]);
    assert.deepEqual((await gql(UPDATE, { id: contract.shop.gid }, appA.token)).subscriptionContractUpdate.userErrors, []);
    // An app that is deleted leaves its contracts, drafts and groups to the shop.
    const doomed = await withTx(w.t.db, (tx) => createShopApp(tx, w.shop.orgId, { title: "Short lived", kind: "custom", scopes: [] }, "test"));
    assert.equal((await assign(contract.mixed.id, doomed.id)).status, 200);
    await w.t.db.delete(apps).where(and(eq(apps.orgId, w.shop.orgId), eq(apps.id, doomed.id)));
    assert.equal((await rowOf(contract.mixed.id)).appId, null);
  });

  test("an app without write_own_subscription_contracts is refused its own contract", async () => {
    assert.equal((await assign(contract.mixed.id, appC.id)).status, 200);
    const held = await snapshot();
    for (const [doc, vars] of [[UPDATE, { id: contract.mixed.gid }], [SKIP, { id: contract.mixed.gid }], [BILL, { id: contract.mixed.gid, input: { idempotencyKey: "c" } }]] as const) {
      const body = (await (await post(doc, vars, appC.token)).json()) as { errors?: { extensions?: { code?: string } }[] };
      assert.deepEqual(body.errors?.map((e) => e.extensions?.code), ["ACCESS_DENIED"]);
    }
    assert.equal(await snapshot(), held);
  });

  test("read_own_subscription_contracts limits reads to the calling app's own contracts, billing attempts, cycles and drafts", async () => {
    const appR = await install("Reader with customers", ["read_own_subscription_contracts", "write_own_subscription_contracts", "read_customers", "read_customer_payment_methods"]);
    // Give contract.mixed to appR so appR owns exactly 1 contract, appA owns >= 2 contracts (including contract.a with billing attempts), and the shop owns unowned contracts.
    assert.equal((await assign(contract.mixed.id, appR.id)).status, 200);
    const draftA = (await gql(UPDATE, { id: contract.a.gid }, appA.token)).subscriptionContractUpdate.draft.id as string;
    const draftR = (await gql(UPDATE, { id: contract.mixed.gid }, appR.token)).subscriptionContractUpdate.draft.id as string;
    const shopContracts = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId)));
    const shopOwned = shopContracts.find((c) => c.appId === null)!;
    const shopOwnedGid = `gid://shopify/SubscriptionContract/${shopOwned.legacyId}`;
    const shopDraft = (await gql(UPDATE, { id: shopOwnedGid })).subscriptionContractUpdate.draft.id as string;

    const ownerAll = await gql(`query($cust: ID!, $cA: ID!, $cR: ID!, $cShop: ID!, $dA: ID!, $dR: ID!, $dShop: ID!) {
      contracts: subscriptionContracts(first: 50) { nodes { id } }
      attempts: subscriptionBillingAttempts(first: 50) { nodes { id subscriptionContract { id } } }
      cA: subscriptionContract(id: $cA) { id app { id title installation { id } } }
      cR: subscriptionContract(id: $cR) { id }
      cShop: subscriptionContract(id: $cShop) { id app { id } }
      dA: subscriptionDraft(id: $dA) { id }
      dR: subscriptionDraft(id: $dR) { id }
      dShop: subscriptionDraft(id: $dShop) { id }
      customer(id: $cust) {
        subscriptionContracts(first: 50) { nodes { id } }
        paymentMethods(first: 10) { nodes { subscriptionContracts(first: 50) { nodes { id } } } }
      }
    }`, { cust: ada.gid, cA: contract.a.gid, cR: contract.mixed.gid, cShop: shopOwnedGid, dA: draftA, dR: draftR, dShop: shopDraft });

    assert.equal(ownerAll.cA.app.title, "Archway Subscriptions");
    assert.equal(ownerAll.cA.app.installation, null);
    assert.equal(ownerAll.cShop.app, null);
    assert.ok(ownerAll.contracts.nodes.length >= 4, "owner sees every contract in the shop");
    assert.ok(ownerAll.attempts.nodes.length >= 1, "owner sees App A's billing attempts");
    assert.ok(ownerAll.cA && ownerAll.cR && ownerAll.cShop && ownerAll.dA && ownerAll.dR && ownerAll.dShop, "owner reads all contracts and drafts");
    const appAAttemptId = ownerAll.attempts.nodes.find((n: { subscriptionContract: { id: string } }) => n.subscriptionContract.id === contract.a.gid).id as string;

    const READ_SUITE = `query($cust: ID!, $cA: ID!, $cAUuid: ID!, $cR: ID!, $cShop: ID!, $dA: ID!, $dR: ID!, $dShop: ID!, $attA: ID!, $strayCursor: String!) {
      listSql: subscriptionContracts(first: 50) { nodes { id } }
      listFiltered: subscriptionContracts(first: 50, query: "status:active OR status:paused") { nodes { id } }
      listStatusSort: subscriptionContracts(first: 50, sortKey: STATUS) { nodes { id } }
      listAfterStray: subscriptionContracts(first: 50, after: $strayCursor) { nodes { id } }
      cA: subscriptionContract(id: $cA) { id }
      cAUuid: subscriptionContract(id: $cAUuid) { id }
      cR: subscriptionContract(id: $cR) { id }
      cShop: subscriptionContract(id: $cShop) { id }
      attempts: subscriptionBillingAttempts(first: 50) { nodes { id subscriptionContract { id } } }
      attA: subscriptionBillingAttempt(id: $attA) { id subscriptionContract { id } }
      cyclesA: subscriptionBillingCycles(contractId: $cA, first: 5) { nodes { cycleIndex } }
      cycleA: subscriptionBillingCycle(billingCycleInput: { contractId: $cA, selector: { index: 1 } }) { cycleIndex }
      cyclesR: subscriptionBillingCycles(contractId: $cR, first: 5) { nodes { cycleIndex } }
      cycleR: subscriptionBillingCycle(billingCycleInput: { contractId: $cR, selector: { index: 1 } }) { cycleIndex }
      dA: subscriptionDraft(id: $dA) { id }
      dR: subscriptionDraft(id: $dR) { id }
      dShop: subscriptionDraft(id: $dShop) { id }
      customer(id: $cust) {
        subscriptionContracts(first: 50) { nodes { id } }
        paymentMethods(first: 10) { nodes { subscriptionContracts(first: 50) { nodes { id } } } }
      }
    }`;
    const strayCursor = Buffer.from(JSON.stringify({ k: "SubscriptionContract", i: String((await rowOf(contract.a.id)).legacyId) })).toString("base64url");
    const vars = {
      cust: ada.gid, cA: contract.a.gid, cAUuid: `gid://shopify/SubscriptionContract/${contract.a.id}`, cR: contract.mixed.gid, cShop: shopOwnedGid,
      dA: draftA, dR: draftR, dShop: shopDraft, attA: appAAttemptId, strayCursor,
    };

    // appR sees ONLY contract.mixed and draftR across every query path.
    const r = await gql(READ_SUITE, vars, appR.token);
    assert.deepEqual(r.listSql.nodes, [{ id: contract.mixed.gid }]);
    assert.deepEqual(r.listFiltered.nodes, [{ id: contract.mixed.gid }]);
    assert.deepEqual(r.listStatusSort.nodes, [{ id: contract.mixed.gid }]);
    assert.deepEqual(r.listAfterStray.nodes, [{ id: contract.mixed.gid }], "cursor of another app's contract is ignored as out of scope");
    assert.equal(r.cA, null);
    assert.equal(r.cAUuid, null);
    assert.deepEqual(r.cR, { id: contract.mixed.gid });
    assert.equal(r.cShop, null);
    assert.deepEqual(r.attempts.nodes, []);
    assert.equal(r.attA, null);
    assert.deepEqual(r.cyclesA.nodes, []);
    assert.equal(r.cycleA, null);
    assert.ok(r.cyclesR.nodes.length > 0);
    assert.equal(r.cycleR.cycleIndex, 1);
    assert.equal(r.dA, null);
    assert.deepEqual(r.dR, { id: draftR });
    assert.equal(r.dShop, null);
    assert.deepEqual(r.customer.subscriptionContracts.nodes, [{ id: contract.mixed.gid }]);
    for (const pm of r.customer.paymentMethods.nodes) {
      assert.ok(pm.subscriptionContracts.nodes.every((n: { id: string }) => n.id === contract.mixed.gid));
    }

    // appA sees its own contracts, billing attempts, cycles and draftA, never contract.mixed / draftR / shopOwned / shopDraft.
    const aRead = await gql(`query($cA: ID!, $cR: ID!, $cShop: ID!, $dA: ID!, $dR: ID!, $dShop: ID!, $attA: ID!) {
      list: subscriptionContracts(first: 50) { nodes { id } }
      cA: subscriptionContract(id: $cA) { id }
      cR: subscriptionContract(id: $cR) { id }
      cShop: subscriptionContract(id: $cShop) { id }
      attempts: subscriptionBillingAttempts(first: 50) { nodes { id subscriptionContract { id } } }
      attA: subscriptionBillingAttempt(id: $attA) { id subscriptionContract { id } }
      dA: subscriptionDraft(id: $dA) { id }
      dR: subscriptionDraft(id: $dR) { id }
      dShop: subscriptionDraft(id: $dShop) { id }
    }`, { cA: contract.a.gid, cR: contract.mixed.gid, cShop: shopOwnedGid, dA: draftA, dR: draftR, dShop: shopDraft, attA: appAAttemptId }, appA.token);
    const aIds = new Set(aRead.list.nodes.map((n: { id: string }) => n.id));
    assert.ok(aIds.has(contract.a.gid));
    assert.ok(!aIds.has(contract.mixed.gid) && !aIds.has(shopOwnedGid));
    assert.deepEqual(aRead.cA, { id: contract.a.gid });
    assert.equal(aRead.cR, null);
    assert.equal(aRead.cShop, null);
    assert.ok(aRead.attempts.nodes.length >= 1 && aRead.attempts.nodes.every((n: { subscriptionContract: { id: string } }) => aIds.has(n.subscriptionContract.id)));
    assert.deepEqual(aRead.attA, { id: appAAttemptId, subscriptionContract: { id: contract.a.gid } });
    assert.deepEqual(aRead.dA, { id: draftA });
    assert.equal(aRead.dR, null);
    assert.equal(aRead.dShop, null);

    // appB owns 0 contracts: sees empty connections and null everywhere.
    const bRead = await gql(`query($cA: ID!, $dA: ID!, $attA: ID!) {
      list: subscriptionContracts(first: 50) { nodes { id } }
      attempts: subscriptionBillingAttempts(first: 50) { nodes { id } }
      cA: subscriptionContract(id: $cA) { id }
      dA: subscriptionDraft(id: $dA) { id }
      attA: subscriptionBillingAttempt(id: $attA) { id }
    }`, { cA: contract.a.gid, dA: draftA, attA: appAAttemptId }, appB.token);
    assert.deepEqual(bRead, { list: { nodes: [] }, attempts: { nodes: [] }, cA: null, dA: null, attA: null });

    // Reassigning contract.mixed away from appR revokes appR's read access to BOTH the contract and its open draftR immediately.
    assert.equal((await assign(contract.mixed.id, null)).status, 200);
    const afterReassign = await gql(`query($cR: ID!, $dR: ID!) {
      list: subscriptionContracts(first: 50) { nodes { id } }
      cR: subscriptionContract(id: $cR) { id }
      dR: subscriptionDraft(id: $dR) { id }
    }`, { cR: contract.mixed.gid, dR: draftR }, appR.token);
    assert.deepEqual(afterReassign, { list: { nodes: [] }, cR: null, dR: null });
  });
});

describe("an agent key that is not an app stays refused every person-only subscription action", () => {
  test("at levels 1, 2 and 3, standalone and base: refused by the policy and before anything is submitted", async () => {
    const actor: Actor = { kind: "agent", id: "k", display: "agent", role: "agent", orgId: randomUUID(), onBehalfOf: "p" };
    const app: Actor = { ...actor, app: { appId: "a", installationId: "i", title: "t", clientId: "c" } };
    const submitted: string[] = [];
    const gov = { submit: async (i: { action: string }) => { submitted.push(i.action); throw new Error("submitted"); } };
    for (const action of SUBSCRIPTION_PERSON_ONLY) {
      for (const level of [1, 2, 3] as const) {
        const rules = { ...DEFAULT_RULES, [action]: { level } };
        assert.deepEqual([action, level, evaluate(rules, action, {}, actor).code], [action, level, "person_only"]);
        assert.notEqual(evaluate(rules, action, {}, app).code, "person_only", "an app passes to its scope and ownership checks");
      }
      // The same check runs before either governance adapter is asked (run.ts governedOnce), so it holds in base mode as in standalone.
      const rt = { db: undefined, gov, executors: { [action]: async () => ({ status: 200, body: {} }) } } as unknown as GovRuntime;
      await assert.rejects(governed(rt, { action: action as never, params: {}, actor, idempotencyKey: "k" }), (e: unknown) => e instanceof GovernanceError && e.code === "person_only", action);
    }
    assert.deepEqual(submitted, [], "nothing reached a decider");
  });
});
