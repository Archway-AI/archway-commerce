// PRE7 D1 HIGH 4 to HIGH 9: the capabilities and credentials an agent checkout holds stay where they belong.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkoutSettings, orders } from "../db/schema.ts";
import { agentHarness } from "./agent-harness.ts";
import type { Json } from "./agent-harness.ts";
import { setLogSink } from "../ops/log.ts";

describe("HIGH 5: the checkout capability is not in logs or at the provider", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  let lines: string[] = [];
  let restore: () => void = () => {};
  before(async () => { h = await agentHarness("agcap5"); restore = setLogSink((line) => { lines.push(line); }); });
  after(async () => { restore(); await h.close(); });

  test("ACP read, update and complete log no cart key, and the provider sees a fixed-length key with no capability in it", async () => {
    lines = [];
    const created = await h.acpCreate();
    const id = created.json.id as string;
    const cartKey = id.split("_")[2];
    assert.ok(cartKey && cartKey.length >= 16, "the capability embeds the cart key");
    await h.acp("GET", `/api/acp/checkout_sessions/${id}`);
    await h.acp("POST", `/api/acp/checkout_sessions/${id}`, { buyer: { email: "ada@example.com" } });
    const done = await h.acpComplete(id, "spt_test_cap5");
    assert.equal(done.json.status, "completed", JSON.stringify(done.json));
    await h.acp("GET", `/api/acp/checkout_sessions/${id}/nope`).catch(() => {});

    const logged = lines.join("\n");
    assert.ok(logged.includes("/api/acp/checkout_sessions"), "the request is still logged");
    assert.equal(logged.includes(cartKey), false, "no log line carries the cart key");
    const sent = h.stripe.confirmAttempts.at(-1)!;
    assert.match(sent.key, /^agentpay_[0-9a-f-]{36}$/);
    assert.equal(JSON.stringify(sent).includes(cartKey), false, "neither the key nor the metadata at the provider carries it");
    assert.equal(JSON.stringify(sent).includes("chk_"), false);
  });
});

describe("HIGH 4: a cached answer is never served to a caller who does not hold the capability", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap4"); });
  after(async () => { await h.close(); });

  test("UCP complete_checkout: a replay of the owner's key and body with a wrong cart key finds nothing, not the owner's buyer data", async () => {
    const created = (await h.ucpCreate()).out;
    const key = "dddddddd-dddd-4ddd-8ddd-dddddddddd01";
    const done = (await h.ucpComplete(created.id, key)).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const forged = `${created.id.split("_").slice(0, 2).join("_")}_not-the-cart-key`;
    const stolen = (await h.ucpComplete(forged, key)).out;
    assert.equal(JSON.stringify(stolen).includes("ada@example.com"), false, "no buyer data for a caller without the capability");
    assert.notEqual(stolen.status, "completed");
    // The owner's own replay still works.
    const again = (await h.ucpComplete(created.id, key)).out;
    assert.equal(again.status, "completed");
  });

  test("ACP update, complete and cancel: the same holds for an existing session", async () => {
    const created = await h.acpCreate();
    const forged = `${created.json.id.split("_").slice(0, 2).join("_")}_not-the-cart-key`;
    const body = { buyer: { email: "ada@example.com" } };
    const mine = await h.acp("POST", `/api/acp/checkout_sessions/${created.json.id}`, body, { idempotencyKey: "acp-cap4-update" });
    assert.equal(mine.status, 200);
    const theirs = await h.acp("POST", `/api/acp/checkout_sessions/${forged}`, body, { idempotencyKey: "acp-cap4-update" });
    assert.equal(theirs.status, 404, JSON.stringify(theirs.json));
    assert.equal(JSON.stringify(theirs.json).includes("ada@example.com"), false);

    const done = await h.acpComplete(created.json.id, "spt_cap4", "acp-cap4-complete");
    assert.equal(done.json.status, "completed");
    const forgedDone = await h.acpComplete(forged, "spt_cap4", "acp-cap4-complete");
    assert.equal(forgedDone.status, 404, JSON.stringify(forgedDone.json));
    const forgedCancel = await h.acp("POST", `/api/acp/checkout_sessions/${forged}/cancel`, {}, { idempotencyKey: "acp-cap4-cancel" });
    assert.equal(forgedCancel.status, 404);
  });

  test("ACP create: a replay needs the same caller, and the stored answer does not hold the cart key in the clear", async () => {
    const body = {
      line_items: [{ id: h.shop.A.gid, quantity: 1 }],
      buyer: { email: "creator@example.com" },
      fulfillment_details: { name: "Ada", address: { name: "Ada", line_one: "1 Main St", city: "Toronto", state: "ON", country: "CA", postal_code: "M5V 1A1" } },
    };
    const send = (profile: string) => Promise.resolve(h.app.request("/api/acp/checkout_sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${h.token}`, "API-Version": "2026-04-17", "ACP-Agent-Profile": profile, "Content-Type": "application/json", "Idempotency-Key": "acp-cap4-create" },
      body: JSON.stringify(body),
    })).then(async (r) => ({ status: r.status, replayed: r.headers.get("Idempotent-Replayed"), json: (await r.json()) as Json }));
    const first = await send("https://agent-a.example/profile.json");
    assert.equal(first.status, 201);
    const retry = await send("https://agent-a.example/profile.json");
    assert.equal(retry.replayed, "true");
    assert.equal(retry.json.id, first.json.id, "the same caller gets its own session back");
    const other = await send("https://agent-b.example/profile.json");
    assert.notEqual(other.json.id, first.json.id, "another caller with the same key and body does not get it");

    const cartKey = String(first.json.id).split("_")[2];
    const { rows } = await h.t.pool.query("select response_body::text as body from base.cm__agent_idempotency where org_id = $1", [h.shop.orgId]);
    assert.ok(rows.length > 0);
    for (const r of rows) assert.equal(String(r.body).includes(cartKey), false, "the cart key is not stored in the clear");
  });
});

describe("HIGH 6: payment credentials are not kept", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap6"); });
  after(async () => { await h.close(); });
  const stored = async () => {
    const { rows } = await h.t.pool.query("select scope, response_body::text as body from base.cm__agent_idempotency where org_id = $1", [h.shop.orgId]);
    return rows.map((r) => String(r.body)).join("\n");
  };

  test("UCP: an instrument's unrecognized fields are neither echoed nor stored; only display fields are", async () => {
    const created = (await h.ucpCreate()).out;
    const done = (await h.ucpComplete(created.id, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01", "spt_cred_1", {
      card_number: "4242424242424242", cvc: "cvc-777", raw_token: "tok_should_not_stay", secret_note: "sk-live-hunter2",
      display: { brand: "visa", last_digits: "4242", number: "4242424242424242", holder: "Ada Lovelace" },
    })).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const echoed = JSON.stringify(done.payment);
    for (const secret of ["4242424242424242", "cvc-777", "tok_should_not_stay", "sk-live-hunter2", "spt_cred_1"]) assert.equal(echoed.includes(secret), false, `${secret} was echoed`);
    assert.deepEqual(done.payment.instruments[0].display, { brand: "visa", last_digits: "4242" });
    const kept = await stored();
    for (const secret of ["4242424242424242", "cvc-777", "tok_should_not_stay", "sk-live-hunter2", "spt_cred_1"]) assert.equal(kept.includes(secret), false, `${secret} was stored`);
  });

  test("ACP delegate_payment: the vault keeps a digest, the mint answer is sealed, card data in metadata is dropped, and the provider never sees the token", async () => {
    const created = await h.acpCreate();
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const mint = () => h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: created.json.id, merchant_id: h.shop.orgId, expires_at: expiresAt },
      risk_signals: [], metadata: { campaign: "spring", note: "pan 4242424242424242", card_number: "4242424242424242" },
    }, { idempotencyKey: "acp-cred-mint" });
    const minted = await mint();
    assert.equal(minted.status, 201, JSON.stringify(minted.json));
    assert.equal(JSON.stringify(minted.json).includes("4242424242424242"), false);
    assert.deepEqual(Object.keys(minted.json.metadata).sort(), ["campaign"]);
    const replay = await mint();
    assert.equal(replay.json.id, minted.json.id, `the same caller retry gets the same token: ${replay.status} ${JSON.stringify(replay.json)}`);

    const vt = minted.json.id as string;
    const rows = (await h.t.pool.query("select id, metadata::text as metadata from base.cm__delegated_payment_tokens where org_id = $1", [h.shop.orgId])).rows;
    assert.ok(rows.length > 0);
    for (const r of rows) {
      assert.notEqual(r.id, vt, "the vault is keyed by a digest, not the token");
      assert.equal(String(r.metadata).includes("4242424242424242"), false);
    }
    assert.equal((await stored()).includes(vt), false, "the replay cache does not hold the token in the clear");

    const done = await h.acpComplete(created.json.id, vt);
    assert.equal(done.json.status, "completed", JSON.stringify(done.json));
    const sent = JSON.stringify(h.stripe.confirmAttempts.at(-1));
    assert.equal(sent.includes(vt), false, "the vault token is not in the provider's metadata or key");
  });
});

describe("HIGH 7: the test card vault exists only where a test adapter is configured", () => {
  let off: Awaited<ReturnType<typeof agentHarness>>;
  let on: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => {
    off = await agentHarness("agcap7a", { deps: { acpTestVault: false } });
    on = await agentHarness("agcap7b");
  });
  after(async () => { await off.close(); await on.close(); });
  const mintBody = (id: string, org: string) => ({
    payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
    allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: id, merchant_id: org, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    risk_signals: [],
  });

  test("production configuration (no adapter): discovery does not list delegate_payment, minting is refused, and a vt_ token is not redeemed", async () => {
    const doc = await Promise.resolve(off.app.request("/.well-known/acp.json")).then((r) => r.json() as Promise<Json>);
    assert.deepEqual(doc.capabilities.services, ["checkout"]);
    const created = await off.acpCreate();
    const mint = await off.acp("POST", "/api/acp/agentic_commerce/delegate_payment", mintBody(created.json.id, off.shop.orgId));
    assert.equal(mint.status, 404, JSON.stringify(mint.json));
    const redeem = await off.acpComplete(created.json.id, "vt_test_00000000000000000000000a");
    assert.notEqual(redeem.json.status, "completed");
    assert.equal(off.stripe.paymentIntentCalls.length, 0, "no payment is made with a token the vault cannot vouch for");
  });

  test("with the test adapter configured the vault is advertised and works", async () => {
    const doc = await Promise.resolve(on.app.request("/.well-known/acp.json")).then((r) => r.json() as Promise<Json>);
    assert.deepEqual(doc.capabilities.services, ["checkout", "delegate_payment"]);
    const created = await on.acpCreate();
    const mint = await on.acp("POST", "/api/acp/agentic_commerce/delegate_payment", mintBody(created.json.id, on.shop.orgId));
    assert.equal(mint.status, 201);
  });

  test("the environment turns the adapter on only for test-mode Stripe", async () => {
    const { checkoutDepsFromEnv } = await import("./config.ts");
    assert.equal(checkoutDepsFromEnv({}).acpTestVault, false);
    assert.equal(checkoutDepsFromEnv({ ARCHWAY_ACP_TEST_VAULT: "1" }).acpTestVault, true);
    assert.equal(checkoutDepsFromEnv({ ARCHWAY_ACP_TEST_VAULT: "1", STRIPE_SECRET_KEY: "sk_live_x", ARCHWAY_ALLOW_LIVE_STRIPE: "1", STOREFRONT_ORIGIN: "https://store.example", ARCHWAY_STOREFRONT_URL: "https://store.example", ARCHWAY_PUBLIC_URL: "https://api.store.example" }).acpTestVault, false);
  });
});

describe("HIGH 8: a payment reference is not a receipt credential", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  let bare: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap8"); bare = await agentHarness("agcap8b", { deps: { statusLinkSecret: undefined } }); });
  after(async () => { await h.close(); await bare.close(); });

  test("the permalink is the signed order-status link, and the PaymentIntent id opens nothing", async () => {
    const created = (await h.ucpCreate()).out;
    const done = (await h.ucpComplete(created.id, "ffffffff-ffff-4fff-8fff-ffffffffff01")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const piId = h.stripe.paymentIntentCalls.at(-1)!.result.id;
    const link = new URL(done.order.permalink_url);
    assert.match(link.pathname, new RegExp(`^/orders/status/${h.shop.orgId}/\\d+$`));
    assert.ok(link.searchParams.get("sig") && link.searchParams.get("exp"));
    assert.equal(done.order.permalink_url.includes(piId), false);
    const page = await h.app.request(`${link.pathname}${link.search}`);
    assert.equal(page.status, 200);
    assert.equal((await h.app.request(`${link.pathname}?sig=bad&exp=${link.searchParams.get("exp")}`)).status, 404);

    // The payment reference, wherever a system legitimately holds it, is not a way to the receipt.
    assert.equal((await h.app.request(`/orders/thanks?session_id=${piId}`)).status, 404);
    assert.equal((await h.app.request(`/orders/thanks/status?session_id=${piId}`)).status, 404);
  });

  test("an agent's free order keeps its internal id out of the receipt keys: free_<checkout id> opens nothing", async () => {
    // Nothing to pay (a free product, free shipping): no payment reference exists, so the order is keyed by the checkout's own id.
    await h.t.pool.query("update base.cm__variants set price_minor = 0 where org_id = $1 and id = $2", [h.shop.orgId, h.shop.A.id]);
    await h.t.pool.query("update base.cm__shops set flat_shipping_minor = 0 where org_id = $1", [h.shop.orgId]);
    try {
      const created = (await h.ucpCreate()).out;
      const done = (await h.ucp("complete_checkout", { id: created.id, checkout: { payment: {} } }, { idempotencyKey: "fffffffe-ffff-4fff-8fff-ffffffffff03" })).out;
      assert.equal(done.status, "completed", JSON.stringify(done));
      const { rows } = await h.t.pool.query("select stripe_session_id, agent_source from base.cm__checkouts where org_id = $1 and stripe_session_id like 'free\\_%' order by created_at desc limit 1", [h.shop.orgId]);
      assert.equal(rows[0].agent_source, "ucp");
      assert.equal((await h.app.request(`/orders/thanks?session_id=${rows[0].stripe_session_id}`)).status, 404);
      assert.equal((await h.app.request(`/orders/thanks/status?session_id=${rows[0].stripe_session_id}`)).status, 404);
      // The signed order-status link is how the buyer gets to it.
      const link = new URL(done.order.permalink_url);
      assert.equal((await h.app.request(`${link.pathname}${link.search}`)).status, 200);
    } finally {
      await h.t.pool.query("update base.cm__variants set price_minor = 2000 where org_id = $1 and id = $2", [h.shop.orgId, h.shop.A.id]);
      await h.t.pool.query("update base.cm__shops set flat_shipping_minor = 500 where org_id = $1", [h.shop.orgId]);
    }
  });

  test("without a signing secret the permalink is the shop's address, not a credential", async () => {
    const created = (await bare.ucpCreate()).out;
    const done = (await bare.ucpComplete(created.id, "ffffffff-ffff-4fff-8fff-ffffffffff02")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const piId = bare.stripe.paymentIntentCalls.at(-1)!.result.id;
    assert.equal(done.order.permalink_url.includes(piId), false);
    assert.equal(done.order.permalink_url.includes("/orders/thanks"), false);
  });
});

describe("HIGH 9: customer redaction reaches the agent records; replay data expires without traffic", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap9"); });
  after(async () => { await h.close(); });

  test("redacting the buyer clears their agent checkout, replay rows and vault tokens, and the export lists them", async () => {
    const { redactCustomer, requestData } = await import("../customer/privacy.ts");
    const { withTx } = await import("../db/client.ts");
    const created = (await h.ucpCreate({ buyer: { email: "erase.me@example.com", first_name: "Erase", last_name: "Me", phone: "+14165550123" } })).out;
    const done = (await h.ucpComplete(created.id, "99999999-9999-4999-8999-999999999901")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const acpSession = await h.acpCreate({ buyer: { email: "erase.me@example.com", first_name: "Erase", last_name: "Me" } });
    await h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: acpSession.json.id, merchant_id: h.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      risk_signals: [],
    });
    const q = async (sql: string) => (await h.t.pool.query(sql, [h.shop.orgId])).rows;
    const [customer] = await q("select id from base.cm__customers where org_id = $1 and lower(email) = 'erase.me@example.com'");
    assert.ok(customer, "the completed order has a customer");

    const exported = await withTx(h.t.db, (tx) => requestData(tx, h.shop.orgId, customer.id, { by: "test", reason: null }, new Date()));
    assert.ok(JSON.stringify(exported).includes("agentCheckouts"), "the export lists the agent checkouts");
    assert.ok(JSON.stringify(exported).includes("Erase"));

    await withTx(h.t.db, (tx) => redactCustomer(tx, h.shop.orgId, customer.id, { by: "test", reason: null }, true, new Date()));
    const rows = await q("select buyer_first_name, buyer_last_name, buyer_phone, metadata::text m, consent::text c, canceled_snapshot::text s from base.cm__agent_checkouts where org_id = $1");
    for (const r of rows) assert.deepEqual([r.buyer_first_name, r.buyer_last_name, r.buyer_phone], [null, null, null]);
    assert.equal((await q("select 1 from base.cm__agent_idempotency where org_id = $1 and checkout_id is not null")).length, 0, "replay rows of their checkouts are gone");
    assert.equal((await q("select 1 from base.cm__delegated_payment_tokens where org_id = $1")).length, 0);
    const attempts = await q("select settlement_context::text s from base.cm__agent_payment_attempts where org_id = $1");
    for (const a of attempts) assert.equal(String(a.s ?? "").includes("erase.me"), false);
    const everything = JSON.stringify([rows, await q("select response_body::text from base.cm__agent_idempotency where org_id = $1")]);
    for (const pii of ["erase.me@example.com", "Erase", "+14165550123"]) assert.equal(everything.includes(pii), false, `${pii} remains`);
  });

  test("the sweep deletes expired replay rows and spent or expired vault tokens with no traffic", async () => {
    const { reconcileAgentPayments } = await import("./agent-payments.ts");
    await h.t.pool.query(`insert into base.cm__agent_idempotency (org_id, scope, idempotency_key, request_hash, status, http_status, response_body, created_at, expires_at)
      values ($1, 'ucp:old', 'old-key', repeat('a', 64), 'done', 200, '{"buyer":"x"}', now() - interval '3 days', now() - interval '2 days')`, [h.shop.orgId]);
    await h.t.pool.query(`insert into base.cm__delegated_payment_tokens (org_id, id, checkout_session_id, merchant_id, max_amount_minor, currency, expires_at, created_at)
      values ($1, 'olddigest', 'x', 'm', 100, 'CAD', now() - interval '2 days', now() - interval '3 days')`, [h.shop.orgId]);
    const result = await reconcileAgentPayments(h.t.db, { stripe: h.stripe, paymentsShop: undefined as never }, { now: new Date() });
    assert.ok(result.purged >= 2, JSON.stringify(result));
    assert.equal((await h.t.pool.query("select 1 from base.cm__agent_idempotency where org_id = $1 and scope = 'ucp:old'", [h.shop.orgId])).rowCount, 0);
    assert.equal((await h.t.pool.query("select 1 from base.cm__delegated_payment_tokens where org_id = $1 and id = 'olddigest'", [h.shop.orgId])).rowCount, 0);
  });
});

describe("MEDIUM 1: the browser handoff is bound to the live agent session", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap_m1"); });
  after(async () => { await h.close(); });

  test("an expired or canceled agent row for the same cart does not give the browser its rate or its provenance", async () => {
    const created = (await h.ucpCreate()).out;
    const escalated = (await h.ucp("complete_checkout", { id: created.id, checkout: { payment: {} } }, { idempotencyKey: "m1m1m1m1-m1m1-4m1m-8m1m-m1m1m1m1m101".replaceAll("m", "a") })).out;
    assert.equal(escalated.status, "requires_escalation", JSON.stringify(escalated));
    const q = (sql: string, args: unknown[] = []) => h.t.pool.query(sql, [h.shop.orgId, ...args]);
    const [live] = (await q("select id, cart_id from base.cm__agent_checkouts where org_id = $1")).rows;
    // An older session on the same cart that has since expired, and a canceled one, each with another agent's name and a shipping choice.
    await q(`insert into base.cm__agent_checkouts (org_id, id, cart_id, protocol, key_sha256, agent_profile_url, status, selected_shipping_option_id, expires_at, created_at, updated_at)
      values ($1, gen_random_uuid(), $2, 'acp', repeat('b', 64), 'https://stale.example/profile', 'active', 'stale-rate', now() - interval '1 hour', now() - interval '2 hours', now()),
             ($1, gen_random_uuid(), $2, 'acp', repeat('c', 64), 'https://canceled.example/profile', 'canceled', 'canceled-rate', now() + interval '1 hour', now() - interval '1 hour', now())`, [live.cart_id]);
    await q("update base.cm__agent_checkouts set updated_at = now() where org_id = $1 and id = $2", [live.id]);

    const link = new URL(escalated.continue_url);
    const page = await h.app.request(`${link.pathname}${link.search}`);
    assert.equal(page.status, 200);
    const { rows } = await q("select agent_source, agent_profile_url from base.cm__checkouts where org_id = $1 and cart_id = $2 order by created_at desc limit 1", [live.cart_id]);
    assert.deepEqual([rows[0].agent_source, rows[0].agent_profile_url], ["ucp", "https://shopping-agent.example/ucp/profile.json"]);
  });

  test("when every agent session on the cart has expired, the browser checkout is the shopper's own, not attributed to an agent", async () => {
    const created = (await h.ucpCreate()).out;
    const escalated = (await h.ucp("complete_checkout", { id: created.id, checkout: { payment: {} } }, { idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa77" })).out;
    assert.equal(escalated.status, "requires_escalation", JSON.stringify(escalated));
    const key = new URL(escalated.continue_url).searchParams.get("key")!;
    await h.t.pool.query("update base.cm__agent_checkouts set expires_at = now() - interval '1 minute', selected_shipping_option_id = 'expired-rate' where org_id = $1 and key_sha256 = encode(sha256($2::bytea), 'hex')", [h.shop.orgId, key]);
    const link = new URL(escalated.continue_url);
    assert.equal((await h.app.request(`${link.pathname}${link.search}`)).status, 200);
    const { rows } = await h.t.pool.query("select agent_source, agent_profile_url from base.cm__checkouts ck join base.cm__carts c on c.org_id = ck.org_id and c.id = ck.cart_id where ck.org_id = $1 and c.key_sha256 = encode(sha256($2::bytea), 'hex') order by ck.created_at desc limit 1", [h.shop.orgId, key]);
    assert.deepEqual([rows[0]?.agent_source ?? null, rows[0]?.agent_profile_url ?? null], [null, null]);
  });
});

describe("MEDIUM 3: the advertised merchant, the currency and the expiry are each enforced", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap_m3"); });
  after(async () => { await h.close(); });
  const allowance = (sessionId: string, over: Record<string, unknown> = {}) => ({
    reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: sessionId, merchant_id: h.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...over,
  });
  const mint = (a: Record<string, unknown>) => h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
    payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} }, allowance: a, risk_signals: [],
  });
  /** A token as an older or foreign minter could have left it: put straight into the vault, with only the field under test wrong. */
  const plant = async (sessionId: string, over: { merchantId?: string; currency?: string; expiresAt?: string }) => {
    const token = `vt_test_${Math.random().toString(16).slice(2).padEnd(24, "0")}`;
    const ref = sessionId.slice(4, 36).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
    await h.t.pool.query(`insert into base.cm__delegated_payment_tokens (org_id, id, checkout_session_id, merchant_id, max_amount_minor, currency, expires_at)
      values ($1, encode(sha256($2::bytea), 'hex'), $3, $4, 5000, $5, $6)`,
      [h.shop.orgId, token, ref, over.merchantId ?? h.shop.orgId, over.currency ?? "CAD", over.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString()]);
    return token;
  };

  test("minting refuses a merchant id that is not the one the checkout advertises, whatever its shape", async () => {
    const created = await h.acpCreate();
    for (const merchant of ["some-other-merchant", "00000000-0000-4000-8000-000000000000"]) {
      const res = await mint(allowance(created.json.id, { merchant_id: merchant }));
      assert.equal(res.status, 400, `${merchant}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.param, "$.allowance.merchant_id");
    }
    assert.equal((await mint(allowance(created.json.id))).status, 201);
  });

  for (const [name, over] of [
    ["a wrong merchant", { merchantId: "some-other-merchant" }],
    ["a wrong currency", { currency: "USD" }],
    ["an expired allowance", { expiresAt: new Date(Date.now() - 60_000).toISOString() }],
  ] as const) {
    test(`settlement refuses ${name}, charges nothing and leaves the token unspent`, async () => {
      const created = await h.acpCreate();
      const token = await plant(created.json.id, over);
      const calls = h.stripe.paymentIntentCalls.length;
      const done = await h.acpComplete(created.json.id, token);
      assert.notEqual(done.json.status, "completed", JSON.stringify(done.json));
      assert.equal(h.stripe.paymentIntentCalls.length, calls);
      const used = await h.t.pool.query("select used_at from base.cm__delegated_payment_tokens where org_id = $1 and id = encode(sha256($2::bytea), 'hex')", [h.shop.orgId, token]);
      assert.equal(used.rows[0].used_at, null);
    });
  }
});

describe("MEDIUM 4: a rejected update changes nothing", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap_m4"); });
  after(async () => { await h.close(); });

  test("UCP: a line change followed by a failure while saving the agent's own row leaves the cart as it was", async () => {
    const created = (await h.ucpCreate({}, 1)).out;
    assert.equal(created.status, "ready_for_complete", JSON.stringify(created));
    const lineCount = async () => (await h.t.pool.query("select coalesce(sum(quantity),0)::int q from base.cm__cart_lines where org_id = $1", [h.shop.orgId])).rows[0].q as number;
    const before = await lineCount();
    // A database failure at the last write of an update (the agent row), after the cart's lines were changed.
    await h.t.pool.query(`create or replace function base.m4_boom() returns trigger language plpgsql as $$ begin
      if new.buyer_first_name = 'Boom' then raise exception 'm4 boom'; end if; return new; end $$;
      create trigger m4_boom before update on base.cm__agent_checkouts for each row execute function base.m4_boom();`);
    try {
      const res = await h.ucp("update_checkout", {
        id: created.id,
        checkout: { line_items: [{ item: { id: h.shop.A.gid }, quantity: 3 }], buyer: { first_name: "Boom", email: "ada@example.com" } },
      });
      assert.ok(res.json.errors || res.json.error || res.out?.messages?.some((m: Json) => m.type === "error"), `the update failed: ${JSON.stringify(res.json).slice(0, 300)}`);
      assert.equal(await lineCount(), before, "the line change was rolled back with the failed update");
    } finally {
      await h.t.pool.query("drop trigger if exists m4_boom on base.cm__agent_checkouts; drop function if exists base.m4_boom()");
    }
  });

});

describe("MEDIUM 5: UCP update_checkout replaces the whole checkout", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap_m5"); });
  after(async () => { await h.close(); });

  test("fields left out of an update are cleared: recipient, buyer, discount and consent", async () => {
    const created = (await h.ucpCreate({ discounts: { codes: ["SAVE10"] }, buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: "+14165550100", consent: { analytics: true } } })).out;
    assert.equal(created.status, "ready_for_complete", JSON.stringify(created));
    assert.ok(created.buyer?.email, "the created checkout has its buyer");
    assert.ok(created.discounts?.codes?.length, `a discount was applied: ${JSON.stringify(created.discounts)}`);

    const replaced = (await h.ucp("update_checkout", { id: created.id, checkout: { line_items: [{ item: { id: h.shop.A.gid }, quantity: 2 }] } })).out;
    assert.notEqual(replaced.status, "ready_for_complete", "with the recipient and buyer gone it is not ready");
    assert.equal(replaced.buyer?.email, undefined, JSON.stringify(replaced.buyer));
    assert.equal(replaced.buyer?.first_name, undefined);
    assert.equal(replaced.fulfillment?.methods?.[0]?.destinations?.length ?? 0, 0, "the old recipient is gone");
    assert.equal(replaced.discounts?.codes?.length ?? 0, 0, "the old discount is gone");
    const row = (await h.t.pool.query("select consent::text c, buyer_first_name f, buyer_phone p from base.cm__agent_checkouts where org_id = $1 order by created_at desc limit 1", [h.shop.orgId])).rows[0];
    assert.deepEqual([row.c, row.f, row.p], ["{}", null, null]);

    // What the agent does send is the whole of it: a second update that names everything restores a ready checkout.
    const again = (await h.ucpCreate({}, 1)).out;
    const full = (await h.ucp("update_checkout", { id: again.id, checkout: {
      line_items: [{ item: { id: h.shop.A.gid }, quantity: 1 }], buyer: { email: "grace@example.com" },
      fulfillment: { methods: [{ type: "shipping", destinations: [{ id: "dest_2", first_name: "Grace", last_name: "Hopper", street_address: "2 Main St", address_locality: "Toronto", address_region: "ON", postal_code: "M5V 1A1", address_country: "CA" }], selected_destination_id: "dest_2" }] },
    } })).out;
    assert.equal(full.status, "ready_for_complete", JSON.stringify(full));
    assert.equal(full.buyer.email, "grace@example.com");
    assert.equal(full.buyer.first_name, undefined, "the earlier first name was not kept");
  });
});

describe("MEDIUM 7: the public variant id does not change when the order is paid", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agcap_m7"); });
  after(async () => { await h.close(); });

  test("UCP: open, completed and get_order show the same variant GID", async () => {
    const created = (await h.ucpCreate()).out;
    assert.equal(created.line_items[0].item.id, h.shop.A.gid);
    const done = (await h.ucpComplete(created.id, "77777777-7777-4777-8777-777777777701")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.line_items[0].item.id, h.shop.A.gid, "the completed checkout");
    const order = (await h.ucp("get_order", { id: done.order.id, status_link: done.order.permalink_url })).out;
    assert.equal(order.line_items[0].item.id, h.shop.A.gid, `get_order: ${JSON.stringify(order).slice(0, 300)}`);
  });

  test("ACP: open and completed show the same variant GID", async () => {
    const created = await h.acpCreate();
    assert.equal(created.json.line_items[0].item.id, h.shop.A.gid);
    const done = await h.acpComplete(created.json.id, "spt_m7");
    assert.equal(done.json.status, "completed", JSON.stringify(done.json));
    assert.equal(done.json.line_items[0].item.id, h.shop.A.gid);
  });
});

// VFD1 LOW: a Stripe test PaymentMethod (pm_*) or card token (tok_*) is a test-mode fixture, and the stand-in vault is a test adapter. The mode that
// decides is the shop's own Stripe key, not only the deployment's.
describe("LOW: pm_, tok_ and the vault exist only in Stripe test mode", () => {
  let live: Awaited<ReturnType<typeof agentHarness>>;
  let test_: Awaited<ReturnType<typeof agentHarness>>;
  let vaulted: Awaited<ReturnType<typeof agentHarness>>;
  // `live` is a shop whose own Stripe key is a live key (the harness fakes Stripe; no network is reached) with the vault switched on, as a mismatch would leave it.
  before(async () => { live = await agentHarness("aglive", { deps: { stripeLivemode: true, acpTestVault: true } }); test_ = await agentHarness("agtest"); vaulted = await agentHarness("agvault", { deps: { acpTestVault: true } }); });
  after(async () => { await live.close(); await test_.close(); await vaulted.close(); });

  test("the deployment's vault switch does not turn the vault on for a live shop", async () => {
    const { checkoutDepsFor } = await import("./config.ts");
    const { paymentsFromSettings } = await import("../shop/payments.ts");
    const { settingsFromEnv } = await import("../shop/settings.ts");
    const env = { ARCHWAY_ACP_TEST_VAULT: "1", ARCHWAY_ALLOW_LIVE_STRIPE: "1" };
    const shop = settingsFromEnv({ STRIPE_SECRET_KEY: "sk_live_not_a_real_key_for_the_gate_test" });
    const deps = checkoutDepsFor(env, shop, paymentsFromSettings(shop, env));
    assert.equal(deps.stripeLivemode, true);
    assert.equal(deps.acpTestVault, false);
    const other = settingsFromEnv({});
    assert.equal(checkoutDepsFor(env, other, paymentsFromSettings(other, env)).acpTestVault, true, "a test-mode shop of the same deployment has it");
  });

  test("a live shop answers 404 to delegate_payment even where the vault switch is on", async () => {
    const created = await live.acpCreate();
    const res = await live.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: created.json.id, merchant_id: live.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      risk_signals: [],
    });
    assert.equal(res.status, 404, JSON.stringify(res.json));
  });

  test("discovery does not advertise delegated payment for a live shop", async () => {
    const liveDoc = await (await live.app.request("/.well-known/acp.json")).json() as Json;
    const testDoc = await (await vaulted.app.request("/.well-known/acp.json")).json() as Json;
    assert.equal(JSON.stringify(liveDoc).includes("delegate_payment"), false, JSON.stringify(liveDoc).slice(0, 300));
    assert.equal(JSON.stringify(testDoc).includes("delegate_payment"), true, "a test-mode shop with the vault on does");
  });

  for (const token of ["pm_card_visa", "tok_visa"]) {
    test(`ACP: ${token} is declined in live mode, before the provider is asked`, async () => {
      const created = await live.acpCreate();
      const before_ = live.stripe.confirmAttempts.length;
      const res = await live.acpComplete(created.json.id, token);
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.code, "payment_declined");
      assert.equal(live.stripe.confirmAttempts.length, before_, "Stripe was not called");
    });

    test(`UCP: ${token} is refused in live mode, before the provider is asked`, async () => {
      const created = (await live.ucpCreate()).out;
      const before_ = live.stripe.confirmAttempts.length;
      const out = (await live.ucpComplete(created.id, `c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0${token.length}`, token, { credential: { type: "token", token } })).out;
      assert.notEqual(out.status, "completed", JSON.stringify(out));
      assert.ok(out.messages.some((m: Json) => m.code === "payment_failed"), JSON.stringify(out.messages));
      assert.equal(live.stripe.confirmAttempts.length, before_, "Stripe was not called");
    });

    test(`${token} is still taken in test mode`, async () => {
      const created = await test_.acpCreate();
      const res = await test_.acpComplete(created.json.id, token);
      assert.equal(res.json.status, "completed", JSON.stringify(res.json));
    });
  }

  test("a shared payment token is the live credential and still works there", async () => {
    const created = await live.acpCreate();
    const res = await live.acpComplete(created.json.id, "spt_live_shape_token");
    assert.equal(res.json.status, "completed", JSON.stringify(res.json));
  });
});

// VFD1 LOW: free-form agent input that is stored and echoed (ACP metadata, UCP buyer.consent) has a size limit; the body limit alone is 1 MB.
describe("LOW: agent free-form objects are bounded", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agbound"); });
  after(async () => { await h.close(); });
  const big = { blob: "x".repeat(60_000) };
  const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, "v"]));

  test("ACP metadata over the limit is refused, small metadata is kept", async () => {
    for (const metadata of [big, many]) {
      const res = await h.acpCreate({ metadata });
      assert.equal(res.status, 400, JSON.stringify(res.json).slice(0, 300));
      assert.equal(res.json.param, "$.metadata");
    }
    const ok = await h.acpCreate({ metadata: { campaign: "spring" } });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.deepEqual(ok.json.metadata, { campaign: "spring" });
  });

  test("UCP buyer.consent over the limit is refused on create and on complete, small consent is kept", async () => {
    for (const consent of [big, many]) {
      const res = await h.ucpCreate({ buyer: { email: "ada@example.com", consent } });
      assert.ok(res.json.error || res.json.result?.isError || res.out?.messages?.length, JSON.stringify(res.json).slice(0, 300));
      assert.notEqual(res.out?.status, "incomplete_not_open", "never stored");
      assert.equal(JSON.stringify(res.json).includes("xxxxxxxxxx"), false, "the oversized value is not echoed");
    }
    const created = (await h.ucpCreate()).out;
    const done = await h.ucp("complete_checkout", { id: created.id, checkout: { buyer: { consent: big }, payment: {} } }, { idempotencyKey: "fffffffe-ffff-4fff-8fff-ffffffffff55" });
    assert.ok(done.json.error || done.json.result?.isError || done.out?.status !== "completed", JSON.stringify(done.json).slice(0, 300));
    const { rows } = await h.t.pool.query("select consent::text c from base.cm__agent_checkouts where org_id = $1", [h.shop.orgId]);
    assert.ok(rows.every((r) => r.c.length < 4096), "nothing oversized is stored");
    const ok = await h.ucpCreate({ buyer: { email: "ada@example.com", consent: { analytics: true } } });
    assert.equal(ok.out.buyer.consent.analytics, true, JSON.stringify(ok.json).slice(0, 300));
  });
});

// VFD1 LOW: every cached reply of an agent checkout carries the checkout it is about, so redaction and expiry find it, whatever the protocol and the shape of the answer.
describe("LOW: cached replies are tied to their checkout (checkoutIdOfScope and delegate_payment)", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agscope", { deps: { acpTestVault: true } }); });
  after(async () => { await h.close(); });
  const ID = "01a2514e-c303-78c6-86f5-816e99ff663a";

  test("the scope formats of ACP and UCP both name their checkout", async () => {
    const { checkoutIdOfScope } = await import("./agent.ts");
    assert.equal(checkoutIdOfScope(`acp:POST:/checkout_sessions/${ID}`), ID);
    assert.equal(checkoutIdOfScope(`acp:POST:/checkout_sessions/${ID}/complete`), ID);
    assert.equal(checkoutIdOfScope(`ucp:complete_checkout:${ID}`), ID);
    assert.equal(checkoutIdOfScope(`ucp:cancel_checkout:${ID}`), ID);
    assert.equal(checkoutIdOfScope("acp:POST:/checkout_sessions:abcdef"), null);
    assert.equal(checkoutIdOfScope("ucp:complete_checkout:h:0123"), null, "an unknown id is not a checkout");
  });

  test("a delegate_payment reply is tied to the checkout its allowance names, so a redaction clears it", async () => {
    const created = await h.acpCreate();
    const res = await h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: created.json.id, merchant_id: h.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      risk_signals: [],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const { rows } = await h.t.pool.query("select checkout_id from base.cm__agent_idempotency where org_id = $1 and scope like 'acp:POST:/agentic_commerce/delegate_payment:%'", [h.shop.orgId]);
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((r) => r.checkout_id), "the reply names its checkout");
  });
});

// VFD1 LOW: the signed order-status link is a credential for the order page; a kept answer holds none, and a replay signs a fresh one.
describe("LOW: the replay cache holds no order-status link", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("aglink"); });
  after(async () => { await h.close(); });
  const stored = async () => (await h.t.pool.query("select scope, response_body::text b from base.cm__agent_idempotency where org_id = $1 and status = 'done'", [h.shop.orgId])).rows;
  const opens = async (url: string) => { const u = new URL(url); return (await h.app.request(`${u.pathname}${u.search}`)).status; };

  test("ACP: the complete answer is kept without the link, and a replay carries a link that opens the order", async () => {
    const created = await h.acpCreate();
    const done = await h.acpComplete(created.json.id, "spt_test_link1", "link-acp-1");
    assert.equal(done.json.status, "completed", JSON.stringify(done.json));
    assert.equal(await opens(done.json.order.permalink_url), 200);
    for (const row of await stored()) assert.equal(/orders\/status|sig=/.test(row.b), false, `${row.scope} keeps no link`);
    const again = await h.acpComplete(created.json.id, "spt_test_link1", "link-acp-1");
    assert.equal(again.headers.get("Idempotent-Replayed"), "true");
    assert.equal(again.json.order.id, done.json.order.id);
    assert.equal(await opens(again.json.order.permalink_url), 200, "the replayed link opens the order");
  });

  test("UCP: complete answers are kept without the link, and a replay carries a link that opens the order", async () => {
    const created = (await h.ucpCreate()).out;
    const done = (await h.ucpComplete(created.id, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(await opens(done.order.permalink_url), 200);
    for (const row of await stored()) assert.equal(/orders\/status|sig=/.test(row.b), false, `${row.scope} keeps no link`);
    const again = (await h.ucpComplete(created.id, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01")).out;
    assert.equal(again.order.id, done.order.id);
    assert.equal(await opens(again.order.permalink_url), 200);
  });
});

describe("Settings > Checkout shipping phone REQUIRED: an agent's order that ships needs a phone", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => {
    h = await agentHarness("agcap_phone");
    await h.t.db.insert(checkoutSettings).values({ orgId: h.shop.orgId, shippingPhone: "REQUIRED" });
  });
  after(async () => { await h.close(); });
  const PHONE = "+14165550100";
  const orderOf = async (paymentIntentId: string) => (await h.t.db.select().from(orders).where(and(eq(orders.orgId, h.shop.orgId), eq(orders.stripePaymentIntentId, paymentIntentId))))[0];

  test("UCP: without a phone the checkout is incomplete and completing it is refused with field_required on the buyer's phone; with one it completes and the order keeps it", async () => {
    const created = (await h.ucpCreate()).out;
    assert.equal(created.status, "incomplete", JSON.stringify(created));
    const wanted = { type: "error", code: "field_required", severity: "recoverable", path: "$.buyer.phone_number" };
    assert.ok(created.messages.some((m: Json) => Object.entries(wanted).every(([k, v]) => m[k] === v)), JSON.stringify(created.messages));
    const calls = h.stripe.paymentIntentCalls.length;
    const blocked = await h.ucpComplete(created.id, "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f001");
    assert.equal(blocked.status, 200, JSON.stringify(blocked.json));
    assert.equal(blocked.out.status, "incomplete", JSON.stringify(blocked.out));
    assert.ok(blocked.out.messages.some((m: Json) => m.path === "$.buyer.phone_number"));
    assert.equal(h.stripe.paymentIntentCalls.length, calls, "nothing is charged");

    const withPhone = (await h.ucpCreate({ buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: PHONE } })).out;
    assert.equal(withPhone.status, "ready_for_complete", JSON.stringify(withPhone));
    const done = (await h.ucpComplete(withPhone.id, "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f002")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal((await orderOf(h.stripe.paymentIntentCalls.at(-1)!.result.id)).phone, PHONE);
  });

  test("ACP: without a phone the session is not ready and completing it is refused with missing on the buyer's phone; with one it completes and the order keeps it", async () => {
    const created = await h.acpCreate();
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.status, "not_ready_for_payment", JSON.stringify(created.json));
    assert.ok(created.json.messages.some((m: Json) => m.code === "missing" && m.param === "$.buyer.phone_number"), JSON.stringify(created.json.messages));
    const calls = h.stripe.paymentIntentCalls.length;
    const blocked = await h.acpComplete(created.json.id, "spt_phone_1");
    assert.equal(blocked.status, 400, JSON.stringify(blocked.json));
    assert.deepEqual([blocked.json.type, blocked.json.code, blocked.json.param], ["invalid_request", "missing", "$.buyer.phone_number"]);
    assert.equal(h.stripe.paymentIntentCalls.length, calls, "nothing is charged");

    const withPhone = await h.acpCreate({ buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: PHONE } });
    assert.equal(withPhone.json.status, "ready_for_payment", JSON.stringify(withPhone.json));
    const done = await h.acpComplete(withPhone.json.id, "spt_phone_2");
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal((await orderOf(h.stripe.paymentIntentCalls.at(-1)!.result.id)).phone, PHONE);
  });
});
