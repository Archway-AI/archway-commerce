// Archway Shipping wallet funding (db/0885, src/fulfillment/managed-shipping.ts addManagedWallet) through the admin API and governance, against a local
// EasyPost transport injected as `fetch`. The merchant's own sealed key is the one EasyPost is called with; the Stripe references are never kept.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shippingAccounts, shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { redactGovernedParams } from "../governance/pii.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";

const PLATFORM_KEY = "EZAKplatform-wallet-test";
const CUSTOMER = "cus_Qx9RkLm2Zt7Pa";
const METHOD = "pm_1NxAbCdEfGhIjKlMnOpQrStU";

describe("an owner funds the Archway Shipping wallet", () => {
  let w: OrderWorld;
  let other: OrderWorld;
  let owner: string;
  let staff: string;
  let otherOwner: string;
  let restoreLog: () => void;
  let savedKek: string | undefined;
  let savedLive: string | undefined;
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { ARCHWAY_SHIPPING_ENABLED: "1", ARCHWAY_SHIPPING_PLATFORM_KEY: PLATFORM_KEY };
  const childKeys: string[] = [];
  const walletCalls: { url: string; auth: string; body: Json }[] = [];
  let walletAnswer: "ok" | "refused" | "down" = "ok";
  const transport = (async (url: URL, init: RequestInit) => {
    const auth = String((init.headers as Json).authorization);
    if (String(url) === "https://api.easypost.com/v2/referral_customers") {
      const id = "user_" + randomUUID().replaceAll("-", "");
      const keys = { test: "EZTK" + randomBytes(8).toString("hex"), production: "EZPK" + randomBytes(8).toString("hex") };
      childKeys.push(keys.test, keys.production);
      return Response.json({ id, api_keys: [{ mode: "test", key: keys.test }, { mode: "production", key: keys.production }] }, { status: 201 });
    }
    assert.equal(String(url), "https://api.easypost.com/beta/referral_customers/payment_method");
    assert.equal((init as { redirect?: string }).redirect, "error");
    walletCalls.push({ url: String(url), auth, body: JSON.parse(String(init.body)) });
    if (walletAnswer === "refused") return Response.json({ error: { code: "PAYMENT_METHOD.INVALID", message: `bad ${CUSTOMER}` } }, { status: 422 });
    if (walletAnswer === "down") throw new Error("socket closed");
    return Response.json({ id: "pm_easypost" }, { status: 200 });
  }) as unknown as typeof fetch;

  before(async () => {
    savedLive = process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
    delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
    savedKek = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    restoreLog = setLogSink((line) => logs.push(line));
    w = await orderWorld("wallet_a", { managedShipping: { env, fetch: transport } });
    other = await orderWorld("wallet_b", { shared: w.t, managedShipping: { env, fetch: transport } });
    owner = testKey("wallet-owner");
    staff = testKey("wallet-staff");
    otherOwner = testKey("wallet-owner-b");
    await seedKey(w.t.db, w.shop.orgId, owner);
    await seedKey(w.t.db, w.shop.orgId, staff, "staff");
    await seedKey(w.t.db, other.shop.orgId, otherOwner);
    for (const world of [w, other]) {
      await w.t.db.update(shops).set({ name: "Maple Inc", contactEmail: "owner@maple.example", address: { phone: "+14165550100" } }).where(eq(shops.orgId, world.shop.orgId));
    }
  });
  after(async () => {
    if (savedLive === undefined) delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS; else process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = savedLive;
    if (savedKek === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = savedKek;
    restoreLog();
    await other.done();
    await w.done();
  });

  const post = async (world: OrderWorld, key: string, action: "enable" | "wallet", body: Json = {}, idem: string | null = randomUUID()) => {
    const res = await world.app.request(`/admin/v1/orgs/${world.shop.orgId}/shipping/managed/${action}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) },
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const status = async (world: OrderWorld, key: string) => (await world.app.request(`/admin/v1/orgs/${world.shop.orgId}/shipping/managed`, { headers: { authorization: `Bearer ${key}` } })).json() as Promise<Json>;
  const account = async (world: OrderWorld) => (await world.t.db.select().from(shippingAccounts).where(eq(shippingAccounts.orgId, world.shop.orgId)))[0];
  const valid = { stripeCustomerId: CUSTOMER, paymentMethodReference: METHOD, priority: "primary" };

  test("a shop with no account is told to enable it first, and EasyPost is not called", async () => {
    const res = await post(w, owner, "wallet", valid);
    assert.equal(res.status, 409);
    assert.match(JSON.stringify(res.json), /Enable Archway Shipping/);
    assert.equal(walletCalls.length, 0);
    assert.equal((await post(w, owner, "enable")).status, 200);
    assert.deepEqual(await status(w, owner).then((s) => [s.account.walletFundedAt, s.account.walletMethodPriority]), [null, null]);
  });

  test("only an owner's own key with an Idempotency-Key, and only the three known fields", async () => {
    assert.equal((await post(w, staff, "wallet", valid)).status, 403);
    assert.equal((await post(w, owner, "wallet", valid, null)).status, 400);
    assert.equal((await post(w, owner, "wallet", { ...valid, apiKey: "EZPK" })).status, 400);
    assert.equal((await post(w, owner, "wallet", { ...valid, priority: "tertiary" })).status, 400);
    assert.equal((await post(w, owner, "wallet", { stripeCustomerId: CUSTOMER, priority: "primary" })).status, 400);
    assert.equal((await post(w, owner, "wallet", { ...valid, paymentMethodReference: 42 })).status, 400);
    assert.equal(walletCalls.length, 0);
  });

  test("a card number, a wrong prefix or a lookalike is refused before anything is stored or sent", async () => {
    const before = logs.length;
    for (const bad of [
      { ...valid, paymentMethodReference: "4242424242424242" },
      { ...valid, paymentMethodReference: "4242 4242 4242 4242" },
      { ...valid, paymentMethodReference: "4242-4242-4242-4242" },
      { ...valid, stripeCustomerId: "4242424242424242" },
      { ...valid, stripeCustomerId: "pm_1NxAbCdEf" },
      { ...valid, paymentMethodReference: "cus_Qx9RkLm2Zt7Pa" },
      { ...valid, paymentMethodReference: "pm_" },
      { ...valid, paymentMethodReference: "pm_1 2" },
      { ...valid, paymentMethodReference: "tok_visa" },
    ]) {
      const res = await post(w, owner, "wallet", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.ok(!JSON.stringify(res.json).includes("4242"), "the answer never repeats what was sent");
    }
    assert.equal(walletCalls.length, 0);
    assert.equal((await account(w)).walletFundedAt, null);
    assert.ok(!logs.slice(before).join("\n").includes("4242"));
    const ledger = JSON.stringify((await w.t.pool.query("select params from base.cm__gov_requests where org_id = $1 and action = 'cm.shipping.managed_wallet_add'", [w.shop.orgId])).rows);
    assert.ok(!ledger.includes("4242"), "a card number never reaches the request ledger");
  });

  test("a tokenized method is sent to EasyPost's beta endpoint with the shop's own key, recorded as a time and a priority only, and shown by the status", async () => {
    const idem = randomUUID();
    const res = await post(w, owner, "wallet", valid, idem);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual([res.json.walletConfigured, res.json.priority], [true, "primary"]);
    assert.ok(Date.now() - Date.parse(res.json.walletFundedAt) < 60_000);
    assert.equal(walletCalls.length, 1);
    const [call] = walletCalls;
    assert.deepEqual(call.body, { payment_method: { stripe_customer_id: CUSTOMER, payment_method_reference: METHOD, priority: "primary" } });
    // The shop's own test key (the account is a test account), never the platform's.
    assert.equal(call.auth, "Basic " + Buffer.from(`${childKeys[0]}:`).toString("base64"));
    assert.notEqual(call.auth, "Basic " + Buffer.from(`${PLATFORM_KEY}:`).toString("base64"));
    const row = await account(w);
    assert.deepEqual([row.walletMethodPriority, row.walletFundedAt?.toISOString()], ["primary", res.json.walletFundedAt]);
    const shown = await status(w, owner);
    assert.deepEqual([shown.account.walletFundedAt, shown.account.walletMethodPriority], [res.json.walletFundedAt, "primary"]);
    // A replay of the same request answers from the ledger: EasyPost is called once.
    const replay = await post(w, owner, "wallet", valid, idem);
    assert.deepEqual([replay.status, replay.json], [200, res.json]);
    assert.equal(walletCalls.length, 1);
  });

  test("the Stripe references are in no log, answer, account or event, and the request ledger's copy of them is hidden from every reader", async () => {
    for (const [name, value] of Object.entries({
      logs, status: await status(w, owner), accounts: (await w.t.pool.query("select * from base.cm__shipping_accounts where org_id = $1", [w.shop.orgId])).rows,
      outbox: (await w.t.pool.query("select * from base.cm__outbox where org_id = $1", [w.shop.orgId])).rows,
    })) {
      assert.ok(!JSON.stringify(value).includes(CUSTOMER) && !JSON.stringify(value).includes(METHOD), `${name} holds a Stripe reference`);
    }
    // A held or replayed request must run again with what it was asked, so the governance ledger keeps the (tokenized, not secret) references, and
    // every reader of the ledger gets the params through redactGovernedParams, which hides each string the manifest does not declare an enum or an id.
    const [stored] = (await w.t.pool.query("select params from base.cm__gov_requests where org_id = $1 and action = 'cm.shipping.managed_wallet_add' and status = 'executed' limit 1", [w.shop.orgId])).rows;
    assert.deepEqual(redactGovernedParams("cm.shipping.managed_wallet_add", stored.params), { stripeCustomerId: null, paymentMethodReference: null, priority: "primary" });
  });

  test("the approvals list and read answer no Stripe reference to an owner, a staff key or an agent with customer_pii", async () => {
    const person = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Wallet Reader" });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Wallet Agent", onBehalfOf: person.id, access: { permissionMode: "legacy_all", scopes: ["customer_pii"] } });
    const base = `/admin/v1/orgs/${w.shop.orgId}/approvals`;
    const read = async (key: string, path: string) => {
      const res = await w.app.request(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
      return { status: res.status, text: await res.text() };
    };
    let checked = 0;
    for (const key of [owner, staff, agent.key]) {
      const list = await read(key, "?status=all");
      assert.equal(list.status, 200, list.text);
      const approvals = (JSON.parse(list.text).approvals as { id: string; action: string; params: Json }[]).filter((a) => a.action === "cm.shipping.managed_wallet_add");
      assert.ok(approvals.length > 0, "the wallet request is listed");
      for (const a of approvals) {
        assert.deepEqual(a.params, { priority: "primary" });
        const one = await read(key, `/${a.id}`);
        assert.equal(one.status, 200, one.text);
        assert.deepEqual(JSON.parse(one.text).approval.params, { priority: "primary" });
        checked++;
        for (const text of [one.text]) assert.ok(!/cus_|pm_|card_|ba_/.test(text), "no Stripe reference in the body");
      }
      assert.ok(!/cus_|pm_|card_|ba_/.test(list.text), "no Stripe reference in the list");
      assert.ok(!list.text.includes(CUSTOMER) && !list.text.includes(METHOD));
    }
    assert.ok(checked >= 3);
  });

  test("a second method may be added as secondary, and a refusal or an outage records nothing and quotes nothing", async () => {
    const before = (await account(w)).walletFundedAt;
    walletAnswer = "refused";
    const refused = await post(w, owner, "wallet", { ...valid, priority: "secondary" });
    assert.equal(refused.status, 422);
    assert.match(JSON.stringify(refused.json), /PAYMENT_METHOD\.INVALID/);
    assert.ok(!JSON.stringify(refused.json).includes(CUSTOMER), "EasyPost's message, which can quote what was sent, is left out");
    walletAnswer = "down";
    assert.equal((await post(w, owner, "wallet", { ...valid, priority: "secondary" })).status, 502);
    assert.deepEqual([(await account(w)).walletFundedAt, (await account(w)).walletMethodPriority], [before, "primary"]);
    walletAnswer = "ok";
    const second = await post(w, owner, "wallet", { ...valid, priority: "secondary" });
    assert.equal(second.status, 200);
    assert.equal((await account(w)).walletMethodPriority, "secondary");
  });

  test("a suspended account is refused and EasyPost is not called", async () => {
    await w.t.db.update(shippingAccounts).set({ status: "suspended", disconnectedAt: null }).where(eq(shippingAccounts.orgId, w.shop.orgId));
    const calls = walletCalls.length;
    const res = await post(w, owner, "wallet", valid);
    assert.equal(res.status, 409);
    assert.match(JSON.stringify(res.json), /suspended/);
    assert.equal(walletCalls.length, calls);
    await w.t.db.update(shippingAccounts).set({ status: "active" }).where(eq(shippingAccounts.orgId, w.shop.orgId));
  });

  test("another shop in the same database has no account, is refused, and leaves this shop's wallet as it was", async () => {
    const mine = await account(w);
    const calls = walletCalls.length;
    const res = await post(other, otherOwner, "wallet", valid);
    assert.equal(res.status, 409);
    assert.equal(walletCalls.length, calls);
    // Another shop's owner key does not open this shop's route.
    const crossed = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/shipping/managed/wallet`, {
      method: "POST", body: JSON.stringify(valid), headers: { authorization: `Bearer ${otherOwner}`, "content-type": "application/json", "idempotency-key": randomUUID() },
    });
    assert.ok([401, 403, 404].includes(crossed.status), String(crossed.status));
    assert.equal(walletCalls.length, calls);
    assert.deepEqual(await account(w), mine);
    assert.equal(await account(other), undefined);
  });
});
