// WAVE-C-GUARDS: the order path's hot requests, sent through the production multi-shop app (createShopApp, the bench server's app) on a shop with
// realistic history (thousands of orders, outbox rows, provider events, subscription contracts and stock levels, all ANALYZEd), run once as the table
// owner and once as a NOSUPERUSER NOBYPASSRLS login under FORCE ROW LEVEL SECURITY:
//
// 1. sf_webhook (checkout.session.completed: ensureOrder, assessOrder) and ucp_complete_checkout (POST /api/ucp/mcp complete_checkout) send at most
//    BUDGET statements each (counted on the wire, as order-sql-budget.test.ts counts them), never resolve a shop by domain (cm_preorg_domain) for
//    a request to 127.0.0.1, and count cm__orders only in assessOrder's risk probe, which must read its two indexes. The orders/create payload
//    render of the order the webhook made never counts orders.
// 2. Every statement those requests (and that render) send that reads or writes a hot table plans without a Seq Scan on it: EXPLAIN (FORMAT JSON)
//    of the statement as sent, with its values (the custom plan), and for a named statement (ARCHWAY_PG_PREPARED=1) EXPLAIN (GENERIC_PLAN) of it
//    too, the plan it may settle on; each as the role that sent it.
// 3. A storefront search with its facets (sf_search, the bench's query) on a multi-product catalogue calls base.cm__variant_sellable only for
//    bundle variants, never per row for the others.
//
// A second, larger shop shares every table (about 13,000 stock levels in all; the order-path bench has about 35,000). It matters: the stock locks
// of the completion and the checkout start join cm__inventory_levels to jsonb_to_recordset, which the planner estimates at 100 rows whatever the
// cart holds, so on a table of a few thousand levels it hashes a Seq Scan of the shop's levels instead of probing the index.
//
// SQL_PROFILE=1 prints each counted request's statements and every plan checked.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { storefrontQueryByFile } from "../../conformance/lib/oracle.ts";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { Q } from "../../load/requests.ts";
import { seedCatalog, seededOrgId, seededToken } from "../../scripts/catalog-bench/seed.ts";
import { createDb } from "../db/client.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { withOrg } from "../db/org-scope.ts";
import { setLogSink } from "../ops/log.ts";
import { grantAppRole } from "../db/rls-test-support.ts";
import "../events/shopify/orders.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { createShopApp } from "../server.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { signPayload } from "./stripe.ts";
import { FakeStripe, sessionObject, testDatabase, WEBHOOK_SECRET } from "./test-support.ts";

/**
 * Each ceiling includes background outbox and email deliveries and allows 2 statements above the peak measured on PostgreSQL 18.7 at e3f56f57.
 * Default, named and PgBouncer transaction modes all measured 69 / 79 statements for sf_webhook and 87 / 105 for ucp_complete_checkout
 * (owner / restricted). The restricted login sends more because outside withTx each read has its own
 * `begin; select set_config('app.org_id', ...)` ... `commit` (src/db/org-scope.ts), real round trips the owner login does not make.
 * Lower a ceiling when a change removes statements; raising one is a decision, not a fix.
 */
const BUDGET = {
  sf_webhook: { owner: 71, restricted: 81 },
  ucp_complete_checkout: { owner: 89, restricted: 107 },
};
const HOT = ["cm__orders", "cm__provider_events", "cm__outbox", "cm__inventory_levels", "cm__subscription_contracts"];
const NAMED = process.env.ARCHWAY_PG_PREPARED === "1" && process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION !== "1";
const PROFILE = process.env.SQL_PROFILE === "1";
const SHOP_INDEX = 731;
const NOISE_INDEX = 732;
const orgId = seededOrgId(SHOP_INDEX);
const token = seededToken(SHOP_INDEX);
const GRAPHQL = "/api/2026-10/graphql.json";
const CART_QUERY = storefrontQueryByFile("Cart--d960fa6109.json").query;

// ---- what each request sends -----------------------------------------------------------------------------------------------------------------
/** `text` with its whitespace collapsed, for reading and matching; `raw` as sent (it may hold `--` comments), for EXPLAIN. */
type Sent = { text: string; raw: string; values: unknown[]; name?: string };
const meter = new AsyncLocalStorage<Sent[]>();
// As order-sql-budget.test.ts: binding the org with BEGIN (both logins) and the restricted login's one-off row-security probe per pooled connection
// are not the request's own work, so the budgets hold on both logins.
const BIND = /^select set_config\('app\.org_id'|^select not \(rolsuper or rolbypassrls\)/;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const log = meter.getStore();
  if (log) {
    const first = args[0] as string | { text?: string; values?: unknown[]; name?: string };
    const raw = typeof first === "string" ? first : first?.text ?? "?";
    const text = flat(raw);
    const values = (typeof first === "string" ? args[1] : first?.values ?? args[1]) as unknown[] | undefined;
    if (!BIND.test(text)) log.push({ text, raw, values: Array.isArray(values) ? values : [], name: typeof first === "string" ? undefined : first?.name });
  }
  return (send as (...a: unknown[]) => unknown).apply(this, args);
} as typeof pg.Client.prototype.query;

// base.cm__variant_sellable calls, counted from the NOTICE the test's wrapper of it raises: a notice reaches the client from any session, either
// login and a read-only transaction.
let sellableCalls = 0;
const emit = pg.Client.prototype.emit;
pg.Client.prototype.emit = function (this: pg.Client, event: string | symbol, ...args: unknown[]) {
  if (event === "notice" && (args[0] as { message?: string })?.message === "wavec-sellable-call") sellableCalls++;
  return emit.call(this, event, ...args);
};

// ---- plans -----------------------------------------------------------------------------------------------------------------------------------
type Plan = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; Plans?: Plan[] };
const nodes = (n: Plan): Plan[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
const DML = /^(with|select|insert|update|delete)\b/i;
const touchesHot = (text: string) => HOT.some((t) => new RegExp(`\\bbase\\.${t}\\b|"${t}"`).test(text));

const countsOrders = (text: string) => /\bcount\s*\(/i.test(text) && /\bcm__orders\b/.test(text);
const RISK_PROBE = /as "emailOrders24h"/;
const RISK_INDEXES = ["cm__orders_org_email_placed_ix", "cm__orders_org_customer_placed_ix"];

type Login = { name: "owner" | "restricted"; app: Awaited<ReturnType<typeof createShopApp>>; explain: pg.Pool };

/** Every Seq Scan on a hot table in the custom and the generic plan of each hot statement of `sent`, planned as `login` with the shop bound. */
async function seqScans(login: Login, sent: Sent[], label: string, hotOnly = true): Promise<string[]> {
  const found: string[] = [];
  const checked = { custom: 0, generic: 0 };
  const client = await login.explain.connect();
  try {
    for (const s of sent.filter((x) => DML.test(x.text) && (!hotOnly || touchesHot(x.text)))) {
      const modes = [["custom", "explain (format json)", s.values]] as [string, string, unknown[]][];
      // A named statement may settle on its generic plan after five runs; an unnamed one is planned with its values every time.
      if (s.name && /\$1\b/.test(s.text)) modes.push(["generic", "explain (generic_plan, format json)", []]);
      for (const [mode, head, values] of modes) {
        await client.query("begin");
        try {
          await client.query("select set_config('app.org_id', $1, true)", [orgId]);
          const { rows: [row] } = await client.query(`${head} ${s.raw}`, values);
          const plan = nodes((row["QUERY PLAN"] as { Plan: Plan }[])[0].Plan);
          checked[mode as keyof typeof checked]++;
          const bad = plan.filter((n) => n["Node Type"] === "Seq Scan" && HOT.includes(n["Relation Name"] ?? ""));
          if (PROFILE) console.log(`  [${login.name} ${mode}] ${plan.filter((n) => n["Relation Name"] || n["Index Name"]).map((n) => `${n["Node Type"]}(${n["Index Name"] ?? n["Relation Name"]})`).join(", ")}  <- ${s.text.slice(0, 140)}`);
          for (const n of bad) found.push(`${login.name} ${mode}: Seq Scan on ${n["Relation Name"]} in ${s.text.slice(0, 200)}`);
          for (const index of RISK_PROBE.test(s.text) && mode === "custom" ? RISK_INDEXES : []) {
            if (!plan.some((n) => n["Index Name"] === index)) found.push(`${login.name} ${mode}: the risk probe does not read ${index}`);
          }
        } finally {
          await client.query("rollback");
        }
      }
    }
  } finally {
    client.release();
  }
  console.log(`# ${label} [${login.name}${process.env.ARCHWAY_PG_PREPARED === "1" ? ", prepared" : ""}]: ${checked.custom} hot statements planned, ${checked.generic} of them named and planned generic too`);
  assert.ok(checked.custom >= 10, `${label}: only ${checked.custom} hot statements planned`);
  if (NAMED) assert.ok(checked.generic > 0, `${label}: no named statement among the hot ones with ARCHWAY_PG_PREPARED=1`);
  else assert.equal(checked.generic, 0);
  return found;
}

describe("WAVE-C-GUARDS: hot order-path SQL budgets and zero Seq Scans on realistic history, as owner and as a restricted login under FORCE RLS", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  // Both logins get their own connections: the owner's is not t.db, which TEST_APP_ROLE=restricted (src/db/test-app-role.ts) would route to its own login.
  let owner: ReturnType<typeof createDb>;
  let restricted: ReturnType<typeof createDb>;
  let role: string;
  const logins: Login[] = [];
  const plans = { owner: new Map<string, Sent>(), restricted: new Map<string, Sent>() };
  const stripe = new FakeStripe();
  let variants: string[] = [];
  let n = 0;

  before(async () => {
    process.env.TRUST_PROXY = "true";
    setLogSink((line, level) => { if (level === "error") process.stderr.write(`${line}\n`); });
    t = await testDatabase("wavecguard");
    const q = (text: string, values: unknown[] = []) => t.pool.query(text, values);
    // The shop under test and a second shop whose rows share every table, so per-org predicates have to be selective.
    for (const [index, products] of [[SHOP_INDEX, 1200], [NOISE_INDEX, 8000]] as const) {
      const { orgId: org } = await seedCatalog(t.pool, { orgIndex: index, products, variantsPerProduct: 2, collections: 3, seed: 7 });
      await q("update base.cm__shops set flat_shipping_minor = 500 where org_id = $1", [org]);
      await q("insert into base.cm__shop_settings (org_id, settings) values ($1, $2)",
        [org, { "urls.publicUrl": "http://127.0.0.1", "urls.storefrontUrl": "http://store.test", "stripe.publishableKey": "pk_test_bench" }]);
      // Every tracked variant stocked, deep enough that no request runs out.
      await q(`insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand)
        select v.org_id, v.id, l.id, 0 from base.cm__variants v join base.cm__locations l on l.org_id = v.org_id
        where v.org_id = $1 and v.inventory_tracked and not exists (select 1 from base.cm__inventory_levels i where i.org_id = v.org_id and i.variant_id = v.id)`, [org]);
      await q("update base.cm__inventory_levels set on_hand = 1000000 where org_id = $1", [org]);
      // History: 2,000 customers, 4,000 orders, 4,000 provider events (processed), 3,000 outbox rows (delivered), 2,000 subscription contracts.
      await q(`insert into base.cm__customers (org_id, id, legacy_id, email)
        select $1, gen_random_uuid(), 8000000000000 + i, 'hist' || i || '@example.test' from generate_series(1, 2000) i`, [org]);
      await q(`insert into base.cm__orders (org_id, id, legacy_id, number, email, customer_id, currency, subtotal_minor, shipping_minor, total_minor, stripe_amount_total_minor,
          captured_minor, financial_status, stripe_checkout_session_id, stripe_payment_intent_id, placed_at)
        select c.org_id, gen_random_uuid(), 8100000000000 + i, 9000000 + i, c.email, c.id, 'USD', 1000, 500, 1500, 1500, 1500, 'paid', 'cs_hist_' || i, 'pi_hist_' || i,
          now() - interval '1 minute' * (4000 - i)
        from generate_series(1, 4000) i join base.cm__customers c on c.org_id = $1 and c.legacy_id = 8000000000000 + 1 + (i - 1) % 2000`, [org]);
      await q(`insert into base.cm__provider_events (org_id, provider, event_id, type, payload, processed_at)
        select $1, 'stripe', 'evt_hist_' || i, 'charge.succeeded', '{}', now() - interval '1 minute' * (4001 - i)
        from generate_series(1, 4000) i`, [org]);
      await q(`insert into base.cm__outbox (org_id, id, topic, payload, created_at, delivered_at, attempts)
        select $1, gen_random_uuid(), (array['orders/create', 'orders/paid', 'products/update', 'inventory_levels/update'])[1 + i % 4],
          jsonb_build_object('id', i), now() - interval '1 minute' * (3000 - i), now() - interval '1 minute' * (3000 - i), 1
        from generate_series(1, 3000) i`, [org]);
      const billing = await registerBillingRoute(t.db, org);
      await q(`insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, billing_interval,
          billing_interval_count, delivery_interval, delivery_interval_count, lines, payment_provider, provider_account_id, merchant_account_id, provider_subscription_id)
        select c.org_id, gen_random_uuid(), 8200000000000 + c.legacy_id, c.id, 'active', 'USD', 'sub_hist_' || c.legacy_id, 'MONTH', 1, 'MONTH', 1, '[]',
          'stripe', $2, $3, 'sub_hist_' || c.legacy_id
        from base.cm__customers c where c.org_id = $1 and c.legacy_id > 8000000000000`, [org, billing.providerAccountId, billing.merchantAccountId]);
    }
    await q("analyze");
    const { rows: forced } = await q(`select relname from pg_class where relnamespace = 'base'::regnamespace and relname = any($1) and relrowsecurity and relforcerowsecurity`, [HOT]);
    assert.deepEqual(forced.map((r) => r.relname).sort(), [...HOT].sort(), "every hot table has FORCE ROW LEVEL SECURITY");
    const { rows: [sizes] } = await q(`select (select count(*) from base.cm__orders)::int orders, (select count(*) from base.cm__outbox)::int outbox,
      (select count(*) from base.cm__provider_events)::int events, (select count(*) from base.cm__inventory_levels)::int levels,
      (select count(*) from base.cm__subscription_contracts)::int contracts`);
    for (const [k, v] of Object.entries(sizes)) assert.ok((v as number) >= 2000, `${k}: ${v} rows`);

    // The restricted login: NOSUPERUSER NOBYPASSRLS, the grants production's app role has.
    role = `commerce_wavec_${randomBytes(6).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    await q(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    await grantAppRole(t.pool, role);
    const at = new URL(t.url);
    at.username = role;
    at.password = password;
    restricted = createDb(at.href, 10);
    const { rows: [who] } = await restricted.pool.query("select rolsuper, rolbypassrls from pg_roles where rolname = current_user");
    assert.deepEqual(who, { rolsuper: false, rolbypassrls: false });

    const forShop = (_org: string, checkout: { stripe: unknown; webhookSecret: () => string }) => { checkout.stripe = stripe; checkout.webhookSecret = () => WEBHOOK_SECRET; };
    const opts = { env: {}, forShop } as unknown as Parameters<typeof createShopApp>[1];
    owner = createDb(t.url, 10);
    logins.push({ name: "owner", app: await createShopApp(owner.db, opts), explain: new pg.Pool({ connectionString: t.url, max: 1 }) });
    logins.push({ name: "restricted", app: await createShopApp(restricted.db, opts), explain: new pg.Pool({ connectionString: at.href, max: 1 }) });

    const { rows } = await q(`select v.legacy_id from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
      where v.org_id = $1 and p.status = 'active' and p.published_at <= now() and p.combined_listing_parent_id is null and v.inventory_tracked
      order by v.legacy_id limit 200`, [orgId]);
    variants = rows.map((r) => `gid://shopify/ProductVariant/${r.legacy_id}`);
    assert.ok(variants.length >= 50);
  });

  after(async () => {
    for (const l of logins) await l.explain.end();
    await owner?.pool.end();
    await restricted?.pool.end();
    if (role) await t.pool.query(`drop owned by ${role}; drop role ${role}`);
    await t?.drop();
  });

  /** One request through `login`'s app, as a shopper on 127.0.0.1 sends it, with the statements it sent before its response. */
  async function request(login: Login, path: string, init: RequestInit) {
    const sent: Sent[] = [];
    const res = await meter.run(sent, () => login.app.fetch(new Request(`http://127.0.0.1${path}`, {
      ...init, headers: { "x-forwarded-for": `10.9.${n >> 8 & 255}.${n & 255}`, "X-Shopify-Storefront-Access-Token": token, "content-type": "application/json", ...(init.headers as Record<string, string>) },
    })));
    const body = await res.text();
    // The work the request left running (outbox and email deliveries) is the request's too: waited for, so the count does not race it.
    for (let i = 0; i < 2; i++) await Promise.all([settleBackgroundDeliveries(), settleBackgroundEmails(), settleWebhookDeliveries()]);
    for (const s of sent) {
      if (s.name) plans[login.name].set(s.name, s);
      if (!NAMED) assert.ok(!s.name, s.name);
    }
    return { status: res.status, body, sent: [...sent] };
  }
  const pick = () => variants[(n++ * 7919) % variants.length];

  async function graphql(login: Login, query: string, variables: Record<string, unknown>) {
    const r = await request(login, GRAPHQL, { method: "POST", body: JSON.stringify({ query, variables: { country: "US", language: "EN", ...variables } }) });
    assert.equal(r.status, 200, r.body.slice(0, 300));
    const j = JSON.parse(r.body);
    assert.equal(j.errors, undefined, r.body.slice(0, 300));
    return { ...r, data: j.data };
  }

  async function ucp(login: Login, tool: string, args: Record<string, unknown>) {
    const r = await request(login, "/api/ucp/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call",
      params: { name: tool, arguments: { meta: { "ucp-agent": { profile: "https://agent.example/profile.json" }, "idempotency-key": randomUUID() }, ...args } } }) });
    assert.equal(r.status, 200, r.body.slice(0, 300));
    const result = JSON.parse(r.body).result?.structuredContent;
    assert.ok(result && result.ucp?.status !== "error" && !result.messages?.some((m: { type: string }) => m.type === "error"), `${tool}: ${r.body.slice(0, 400)}`);
    return { ...r, result };
  }

  /** The Storefront shopper of run.ts up to the webhook; answers the webhook request and the order it made. */
  async function storefrontOrder(login: Login, email = `sf-${login.name}-${++n}@example.com`) {
    const made = await graphql(login, Q.cartCreate, { input: { lines: [{ merchandiseId: pick(), quantity: 1 }], buyerIdentity: { email } } });
    const cart = made.data.cartCreate.cart;
    await graphql(login, Q.cartAdd, { cartId: cart.id, lines: [{ merchandiseId: pick(), quantity: 1 }] });
    await graphql(login, Q.cartUpdate, { cartId: cart.id, lines: [{ id: cart.lines.nodes[0].id, quantity: 2 }] });
    const read = await graphql(login, CART_QUERY, { id: cart.id });
    const checkoutUrl = new URL(read.data.cart.checkoutUrl);
    const page = await request(login, checkoutUrl.pathname + checkoutUrl.search, { method: "GET", headers: { "content-type": "text/html" } });
    assert.ok(page.status === 200 && page.body.includes("data-session-id="), `checkout start: ${page.status} ${page.body.slice(0, 200)}`);
    const sessionId = /data-session-id="([^"]+)"/.exec(page.body)![1];
    const { rows: [row] } = await t.pool.query("select id, total_minor from base.cm__checkouts where org_id = $1 and stripe_session_id = $2", [orgId, sessionId]);
    const event = { id: `evt_wavec_${login.name}_${n}`, object: "event", type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), livemode: false,
      data: { object: sessionObject({ checkoutId: row.id, orgId, sessionId, amountTotal: Number(row.total_minor), currency: "usd", paymentIntent: `pi_wavec_${login.name}_${n}`,
        email, address: { country: "US", state: "NY", postalCode: "10001" } }) } };
    const body = JSON.stringify(event);
    const hook = await request(login, `/webhooks/stripe/${orgId}`, { method: "POST", body, headers: { "stripe-signature": signPayload(body, WEBHOOK_SECRET) } });
    assert.equal(hook.status, 200, hook.body.slice(0, 300));
    const { rows: [order] } = await t.pool.query("select id from base.cm__orders where org_id = $1 and checkout_id = $2", [orgId, row.id]);
    assert.ok(order, "the webhook made the order");
    return { hook, orderId: order.id as string };
  }

  /** The UCP shopper of run.ts; answers the complete_checkout request. */
  async function ucpOrder(login: Login) {
    const [a, b] = [pick(), pick()];
    const cart = (await ucp(login, "create_cart", { cart: { line_items: [{ item: { id: a }, quantity: 1 }] } })).result;
    await ucp(login, "update_cart", { id: cart.id, cart: { line_items: [{ item: { id: a }, quantity: 2 }, { item: { id: b }, quantity: 1 }] } });
    const address = { id: "dest_1", street_address: "350 Fifth Ave", address_locality: "New York", address_region: "NY", postal_code: "10118", address_country: "US" };
    const checkout = (await ucp(login, "create_checkout", { checkout: { cart_id: cart.id, buyer: { email: `ucp-${login.name}-${++n}@example.com`, first_name: "Ada", last_name: "Guard" },
      fulfillment: { methods: [{ type: "shipping", destinations: [address], selected_destination_id: "dest_1" }] } } })).result;
    assert.equal(checkout.status, "ready_for_complete");
    const done = await ucp(login, "complete_checkout", { id: checkout.id, checkout: { payment: { instruments: [{ id: "instr_1", handler_id: "stripe_payments", type: "card", selected: true,
      display: { brand: "visa", last_digits: "4242" }, credential: { type: "token", token: "pm_card_visa" } }] } } });
    assert.equal(done.result.status, "completed");
    assert.ok(done.result.order?.id);
    return done;
  }

  function budget(name: keyof typeof BUDGET, login: Login, sent: Sent[]) {
    const ceiling = BUDGET[name][login.name];
    console.log(`# ${name} [${login.name}${process.env.ARCHWAY_PG_PREPARED === "1" ? ", prepared" : ""}]: ${sent.length} statements (budget ${ceiling})`);
    if (PROFILE) for (const [i, s] of sent.entries()) console.log(`${String(i + 1).padStart(3)}  ${s.text.slice(0, 180)}`);
    assert.ok(sent.length <= ceiling, `${name} [${login.name}] sent ${sent.length} statements, budget ${ceiling}:\n${sent.map((s) => s.text.slice(0, 120)).join("\n")}`);
    // The one count of orders allowed is assessOrder's risk probe: two counts bounded by the buyer's email or customer, read on their own indexes (checked below).
    assert.deepEqual(sent.filter((s) => countsOrders(s.text) && !RISK_PROBE.test(s.text)).map((s) => s.text), [], `${name} counts orders`);
    assert.ok(sent.filter((s) => RISK_PROBE.test(s.text)).length <= 1, `${name} runs the risk probe more than once`);
    assert.deepEqual(sent.filter((s) => /cm_preorg_domain/.test(s.text)).map((s) => s.text), [], `${name} resolves 127.0.0.1 as a shop domain`);
  }

  for (const which of ["owner", "restricted"] as const) {
    test(`sf_webhook [${which}]: within budget, no COUNT(*) of orders, no domain lookup, no Seq Scan on a hot table; nor in its orders/create render`, async () => {
      const login = logins.find((l) => l.name === which)!;
      await storefrontOrder(login); // warm: the first request of an app compiles its schema and fills its caches
      const { hook, orderId } = await storefrontOrder(login);
      budget("sf_webhook", login, hook.sent);
      assert.ok(hook.sent.some((s) => /\bcm__orders\b/.test(s.text)) && hook.sent.some((s) => /\bcm__inventory_levels\b/.test(s.text)), "the webhook wrote the order and its stock");

      // The orders/create payload of the order, rendered as the outbox delivery renders it.
      const { rows: [row] } = await t.pool.query(`select x.payload, x.created_at from base.cm__outbox x join base.cm__orders o on o.org_id = x.org_id and o.legacy_id::text = x.payload->>'id'
        where x.org_id = $1 and x.topic = 'orders/create' and o.id = $2`, [orgId, orderId]);
      assert.ok(row, "the order queued orders/create");
      const rendered: Sent[] = [];
      const payload = await meter.run(rendered, () => withOrg(orgId, () => renderPayload({ db: login.name === "owner" ? owner.db : restricted.db, orgId, topic: "orders/create",
        shopDomain: "shop.example.test", metafieldNamespaces: [], at: row.created_at }, row.payload))) as { id: number };
      assert.ok(payload.id);
      assert.ok(rendered.some((s) => /\bcm__orders\b/.test(s.text)));
      assert.deepEqual(rendered.filter((s) => countsOrders(s.text)).map((s) => s.text), [], "orders/create render counts orders");

      assert.deepEqual(await seqScans(login, [...hook.sent, ...rendered], "sf_webhook + orders/create render"), []);
    });

    test(`ucp_complete_checkout [${which}]: within budget, no COUNT(*) of orders, no domain lookup, no Seq Scan on a hot table`, async () => {
      const login = logins.find((l) => l.name === which)!;
      await ucpOrder(login);
      const done = await ucpOrder(login);
      budget("ucp_complete_checkout", login, done.sent);
      assert.ok(done.sent.some((s) => /\bcm__orders\b/.test(s.text)) && done.sent.some((s) => /\bcm__inventory_levels\b/.test(s.text)), "the completion wrote the order and its stock");
      assert.deepEqual(await seqScans(login, done.sent, "ucp_complete_checkout"), []);
    });

    if (NAMED) test(`fixed order-path statements [${which}]: custom and generic plans for a returning buyer`, async () => {
      const login = logins.find(l => l.name === which)!;
      await storefrontOrder(login, "hist1@example.test");
      await ucpOrder(login);
      const names = [
        "pricing_customer_discounts", "checkout_settings_by_shop", "start_checkout", "place_checkout_order", "place_checkout_lines",
        "flag_checkout_order", "settled_checkout_order", "mark_checkout_siblings", "pending_order_refunds", "record_stripe_sale",
        "queue_order_event", "order_created_lines", "update_order_risk", "resumable_checkout", "agent_latest_cart_order",
        "agent_checkout_by_key", "create_agent_checkout", "agent_details_order_lines", "agent_details_order_discounts",
        "agent_details_fulfillments", "agent_details_refunds", "cart_by_key", "cart_by_key_lock", "cart_save", "mark_order_paid", "lock_order_for_risk",
      ];
      assert.deepEqual(names.filter(name => !plans[which].has(name)), [], "missing named statements");
      assert.deepEqual(await seqScans(login, names.map(name => plans[which].get(name)!), "fixed order path", false), []);
    });
  }

  // Runs last: it swaps base.cm__variant_sellable for a counting wrapper and puts the original back.
  describe("sf_search: the facets call base.cm__variant_sellable for bundle variants only", () => {
    let original: string;
    let bundleVariant: string;

    before(async () => {
      const q = (text: string, values: unknown[] = []) => t.pool.query(text, values);
      // One bundle: a product of the shop whose first variant is made of two others, titled so the search finds it.
      const { rows: [bundle] } = await q(`select v.id, p.id as product_id from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
        where v.org_id = $1 and p.status = 'active' and p.published_at <= now() and p.combined_listing_parent_id is null and v.inventory_tracked and v.position = 1
        order by v.legacy_id limit 1`, [orgId]);
      bundleVariant = bundle.id;
      await q(`update base.cm__products set title = 'Canvas bundle zzguard', description = 'zzguard', vendor = 'zzguard', product_type = 'zzguard', tags = '{}',
        search = to_tsvector('simple', 'Canvas bundle zzguard') where org_id = $1 and id = $2`, [orgId, bundle.product_id]);
      const { rows: parts } = await q("select id from base.cm__variants where org_id = $1 and inventory_tracked and id <> $2 order by legacy_id desc limit 2", [orgId, bundle.id]);
      await q(`insert into base.cm__bundle_components (org_id, bundle_variant_id, component_variant_id, quantity, position)
        select $1, $2, x.id, 1, x.k from unnest($3::uuid[]) with ordinality as x(id, k)`, [orgId, bundle.id, parts.map((p) => p.id)]);
      // The counting wrapper: every call raises a NOTICE (counted by sellableCalls); the original body answers.
      original = (await q("select pg_get_functiondef('base.cm__variant_sellable(uuid,uuid,uuid)'::regprocedure) as def")).rows[0].def;
      await q(original.replace(/FUNCTION base\.cm__variant_sellable\(/, "FUNCTION base.cm__variant_sellable_guarded("));
      await q(`create or replace function base.cm__variant_sellable(p_org uuid, p_variant uuid, p_cart uuid default null) returns bigint language plpgsql stable as $f$
        begin raise notice 'wavec-sellable-call'; return base.cm__variant_sellable_guarded(p_org, p_variant, p_cart); end $f$`);
      await q("analyze base.cm__products, base.cm__bundle_components");
    });

    after(async () => {
      if (original) await t.pool.query(original);
      await t.pool.query("drop function if exists base.cm__variant_sellable_guarded(uuid, uuid, uuid)");
    });

    for (const which of ["owner", "restricted"] as const) {
      test(`[${which}] search with facets: no per-row calls for non-bundle variants; the bundle variant still asks`, async () => {
        const login = logins.find((l) => l.name === which)!;
        const search = (query: string, productFilters: unknown[]) =>
          graphql(login, Q.search, { first: 24, query, productFilters, reverse: false, sortKey: "RELEVANCE" });
        for (const term of ["canvas", "linen", "studio", "harbor"]) {
          for (const filters of [[{ available: true }], []]) {
            const before = sellableCalls;
            const r = await search(term, filters);
            assert.ok(r.data.search.edges.length > 0, `${term} finds products`);
            assert.ok(r.data.search.productFilters.length > 0, `${term} answers facets`);
            const made = sellableCalls - before;
            if (PROFILE) console.log(`  [${which}] "${term}" ${JSON.stringify(filters)}: ${r.data.search.edges.length} products, ${made} cm__variant_sellable calls, ${r.sent.length} statements`);
            if (term !== "canvas") {
              // The bundle does not match: every variant in the results and the facets is a plain one, and none may ask the function.
              assert.equal(made, 0, `"${term}" ${JSON.stringify(filters)} called cm__variant_sellable ${made} times for non-bundle variants`);
            } else {
              // The bundle matches: its one variant asks, at most once per statement that reads availability; any other variant would make it more.
              const asking = r.sent.filter((s) => /cm__variant_sellable/.test(s.text)).length;
              assert.ok(made > 0 && made <= asking, `"canvas" ${JSON.stringify(filters)}: ${made} cm__variant_sellable calls over ${asking} statements that can ask`);
            }
          }
        }
        // The counter does count: asking the function directly moves it.
        const before = sellableCalls;
        await t.pool.query("select base.cm__variant_sellable($1, $2)", [orgId, bundleVariant]);
        assert.equal(sellableCalls - before, 1);
      });
    }
  });
});
