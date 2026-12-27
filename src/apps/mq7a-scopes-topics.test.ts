// Shop webhooks and apps with the right scope can subscribe to each outbox topic by its Shopify name.
// The app scope table must cover every governed action.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { parityTable, shopifyTopicName, SHOPIFY_ENUM } from "../events/shopify/topics.ts";
import { deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { runGoverned } from "../admin-graphql/mutations.ts";
import type { AdminGraphqlCtx } from "../admin-graphql/context.ts";
import { ACTIONS } from "../governance/actions.ts";
import { ACTION_AREAS, actionNeeds, isScopeHandle, topicNeeds, type AreaNeeds } from "./scopes.ts";

type CompleteAreas<T extends AreaNeeds> = T;
// @ts-expect-error A payment action needs an explicit scope decision.
type MissingPayments = CompleteAreas<Omit<AreaNeeds, "payments">>;
// @ts-expect-error Orders and finance each need a scope decision.
type MissingOrdersAndFinance = CompleteAreas<Omit<AreaNeeds, "orders" | "finance">>;

/** MQ6's topics an app may subscribe to, and the scope that opens each. */
const MQ6_APP_TOPICS: Record<string, string> = {
  "markets_backup_region/update": "read_markets",
  "markets/create": "read_markets", "markets/update": "read_markets", "markets/delete": "read_markets", "exchange_rates/update": "read_markets",
  "imports/start": "read_products", "imports/progress": "read_products", "imports/complete": "read_orders", "imports/fail": "read_customers", "imports/queue": "read_products",
  "orders/risk_assessment_changed": "read_orders", "orders/edited": "read_orders",
  "articles/delete": "read_content", "blogs/delete": "read_content", "blogs/update": "read_content", "pages/delete": "read_online_store_pages",
  "taxonomy_categories/create": "read_products",
};
/** MQ6's topics that are a person's: the shop's own webhooks may carry them, an app may not. */
const MQ6_PERSON_TOPICS = ["keys/mint", "keys/revoke", "staff_preferences/set", "staff_preferences/delete", "content/preview"];

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };
const shopifyNames = new Set(SHOPIFY_ENUM.map(([, name]) => name));
const enumOf = new Map(SHOPIFY_ENUM.map(([value, name]) => [name, value]));

describe("App scopes and webhook subscriptions cover all topics and actions", () => {
  test("every MQ6 topic is in the catalogue, and where Shopify has the topic it is emitted under Shopify's name", () => {
    for (const topic of [...Object.keys(MQ6_APP_TOPICS), ...MQ6_PERSON_TOPICS]) {
      assert.ok(topic in EVENT_CATALOGUE, topic);
      if (!shopifyNames.has(topic)) continue;
      assert.equal(shopifyTopicName(topic), topic, topic);
      assert.equal(parityTable().find((p) => p.topic === topic)?.support, "emitted", `${topic} is listed as emitted in docs/webhooks.md`);
    }
    // Shopify has the markets, risk and order edit topics (MQ6 made them real); its enum has no article, blog, page, import or exchange rate topic,
    // so those keep Archway's names.
    for (const topic of ["markets/create", "markets/update", "markets/delete", "orders/risk_assessment_changed", "orders/edited"]) assert.ok(shopifyNames.has(topic), topic);
    for (const topic of ["articles/delete", "blogs/update", "pages/delete", "imports/start", "exchange_rates/update"]) assert.ok(!shopifyNames.has(topic), topic);
  });

  test("an app may subscribe to MQ6's business topics with a Shopify scope, never to a person's", () => {
    for (const [topic, scope] of Object.entries(MQ6_APP_TOPICS)) {
      const need = topicNeeds(topic);
      assert.ok(need && need.includes(scope), `${topic} needs ${scope}, got ${JSON.stringify(need)}`);
      for (const h of need) assert.ok(isScopeHandle(h), h);
    }
    for (const topic of MQ6_PERSON_TOPICS) assert.equal(topicNeeds(topic), null, topic);
  });

  test("every governed action has a deliberate app scope answer, named in Shopify's scopes; MQ6's map to Shopify's own", () => {
    for (const action of Object.keys(ACTIONS)) {
      const area = action.split(".")[1]!;
      assert.ok(ACTION_AREAS.has(area), `${action}: its area ${area} is not in the app scope table`);
      for (const h of actionNeeds(action, { body: { resource: "order" } }) ?? []) assert.ok(isScopeHandle(h), `${action}: ${h}`);
    }
    const needs = (a: string, p = {}) => actionNeeds(a, p);
    for (const a of ["cm.market.create", "cm.market.update", "cm.market.delete", "cm.market.set_prices", "cm.market.remove_prices", "cm.exchange_rate.set", "cm.exchange_rate.refresh"]) assert.deepEqual(needs(a), ["write_markets"], a);
    for (const a of Object.keys(ACTIONS).filter((n) => n.startsWith("cm.order_edit.")).concat("cm.order.edit")) assert.deepEqual(needs(a), ["write_order_edits"], a);
    for (const a of ["cm.order.assess_risk", "cm.order.bulk_status"]) assert.deepEqual(needs(a), ["write_orders"], a);
    for (const a of ["cm.article.update", "cm.article.delete", "cm.blog.update", "cm.page.delete", "cm.content.preview"]) assert.deepEqual(needs(a), ["write_content", "write_online_store_pages"], a);
    for (const a of ["cm.product_options.set", "cm.product.bulk_status"]) assert.deepEqual(needs(a), ["write_products"], a);
    assert.deepEqual([needs("cm.tags.bulk_update", { body: { resource: "product" } }), needs("cm.tags.bulk_update", { body: { resource: "customer" } })], [["write_products"], ["write_customers"]]);
    for (const a of ["cm.import.start", "cm.import.upsert_record", "cm.gift_card.import", "cm.key.mint", "cm.key.revoke", "cm.staff_preference.set", "cm.shop.set_risk_policy", "cm.webhook.subscribe", "cm.app.install", "cm.platform_app.install", "cm.checkout.settings_update", "cm.customer_account.settings_update", "cm.approval.close"]) assert.equal(needs(a), null, a);
    for (const a of ["cm.orders.capture", "cm.orders.void", "cm.finance.dispute_evidence.submit", "cm.shipping.managed_enable", "cm.shipping.managed_disable", "cm.payments.stripe_connect.start", "cm.payments.paypal_connect.start", "cm.payments.paypal_connect.complete", "cm.payments.paypal_connect.verify", "cm.payments.paypal_connect.disconnect", "cm.payments.stripe_connect.complete", "cm.payments.stripe_connect.disconnect", "cm.payments.stripe_connect.verify"]) assert.equal(needs(a), null, a);
    // Areas with no Shopify scope yet: a person's for now (src/apps/scopes.ts); a Shopify-scope answer for each is a follow-up.
    for (const a of ["cm.return_policy.set", "cm.notification.update", "cm.notification.test_send", "cm.function.install", "cm.function.enable", "cm.loyalty.earn", "cm.loyalty.redeem"]) assert.equal(needs(a), null, a);
    assert.equal(needs("cm.approval.release_refund_reservation"), null);
    assert.equal(needs("cm.fraud.override_evaluation"), null);
    assert.equal(needs("cm.landed_cost.waive_gate"), null);
    assert.equal(needs("cm.landed_cost.recommit"), null);
  });

  test("subscription actions need write_own_subscription_contracts; no app may choose a contract's app or cancel an order with its subscription", async () => {
    const ctx = (scopes: string[]) => ({ credential: { app: { scopes: new Set(scopes) } } }) as unknown as AdminGraphqlCtx;
    for (const action of ["cm.subscription.cancel", "cm.subscription.pause", "cm.subscription.resume", "cm.subscription.skip", "cm.subscription.draft_open",
      "cm.subscription.billing_attempt_create", "cm.subscription.create"] as const) {
      assert.deepEqual(actionNeeds(action), ["write_own_subscription_contracts"], action);
      const out = await runGoverned(ctx(["read_own_subscription_contracts", "write_orders"]), action, {});
      assert.equal(out.ok ? null : out.userErrors[0]?.code, "ACCESS_DENIED", action);
    }
    assert.equal(actionNeeds("cm.subscription.assign_app"), null);
    const assign = await runGoverned(ctx(["write_own_subscription_contracts"]), "cm.subscription.assign_app", { contractId: "x", appId: null });
    assert.equal(assign.ok ? "" : assign.userErrors[0]!.message, "Access denied for cm.subscription.assign_app. An app may not run it.");
    const scopes = new Set(["write_own_subscription_contracts", "write_orders"]);
    const cancel = await runGoverned({ credential: { app: { scopes } } } as unknown as AdminGraphqlCtx, "cm.order.cancel", { body: { cancelSubscription: true } });
    assert.equal(cancel.ok ? null : cancel.userErrors[0]?.code, "ACCESS_DENIED");
    assert.deepEqual(actionNeeds("cm.order.cancel", { body: { cancelSubscription: false } }), ["write_orders"]);
  });

  test("selling plan group actions need write_purchase_options (SUB-APP-OWNERSHIP2); write_products alone is refused before governance", async () => {
    const ctx = (scopes: string[]) => ({ credential: { app: { scopes: new Set(scopes) } } }) as unknown as AdminGraphqlCtx;
    for (const action of ["cm.selling_plan_group.create", "cm.selling_plan_group.update", "cm.selling_plan_group.delete"] as const) {
      assert.deepEqual(actionNeeds(action), ["write_purchase_options"], action);
      const out = await runGoverned(ctx(["read_purchase_options", "write_products"]), action, { id: "x", body: {} });
      assert.equal(out.ok ? null : out.userErrors[0]?.code, "ACCESS_DENIED", action);
    }
  });

  test("runGoverned refuses an app an action its scopes do not cover, or one no app may run, before governance is asked", async () => {
    // No runtime, no database: reaching governance would throw, so an answer proves the check came first.
    const ctx = (scopes: string[]) => ({ credential: { app: { scopes: new Set(scopes) } } }) as unknown as AdminGraphqlCtx;
    const market = await runGoverned(ctx(["read_markets"]), "cm.market.create", { body: {} }, { field: ["market"] });
    assert.deepEqual(market, { ok: false, userErrors: [{ field: ["market"], message: "Access denied for cm.market.create. Required access: `write_markets`.", code: "ACCESS_DENIED" }] });
    const key = await runGoverned(ctx(["write_markets", "write_orders"]), "cm.key.mint", {});
    assert.equal(key.ok ? "" : key.userErrors[0]!.message, "Access denied for cm.key.mint. An app may not run it.");
    const release = await runGoverned(ctx(["write_orders", "write_returns"]), "cm.approval.release_refund_reservation", {});
    assert.equal(release.ok ? null : release.userErrors[0]?.code, "ACCESS_DENIED");
    await assert.rejects(runGoverned(ctx(["write_markets"]), "cm.market.create", { body: {} }), "with the scope, the call goes on to governance (here: no runtime)");
  });

  describe("through the real app", () => {
    let s: MockShop;
    let appToken: string;
    before(async () => { s = await mockShop("mq7awhk", { events: config }); });
    after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

    const rest = async (method: string, path: string, body: unknown, token: string) => {
      const res = await s.app.request(`/admin/api/2026-10${path}`, { method, headers: { "x-shopify-access-token": token, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() as { webhook?: { id: number }; errors?: unknown } };
    };

    test("the shop's own webhooks take every MQ6 topic, by Shopify's enum value where Shopify has one", async () => {
      for (const [i, topic] of [...Object.keys(MQ6_APP_TOPICS), ...MQ6_PERSON_TOPICS].entries()) {
        const res = await s.admin("POST", "/webhooks", { topic: enumOf.get(topic) ?? topic, webhookSubscription: { callbackUrl: `https://hooks.example.com/shop/${i}` } });
        assert.equal(res.status, 201, `${topic}: ${JSON.stringify(res.json)}`);
      }
    });

    test("an app with read_markets subscribes to markets/create, is refused keys/mint, and gets a market's creation signed as Shopify's topic", async () => {
      const app = await s.ok("POST", "/apps", { title: "Markets app", kind: "custom", scopes: ["read_markets", "read_orders", "read_customers", "read_content", "read_products"] }, 201);
      appToken = (await s.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken;
      for (const [i, topic] of Object.keys(MQ6_APP_TOPICS).entries()) {
        const made = await rest("POST", "/webhooks.json", { webhook: { topic, address: `https://hooks.example.com/app/${i}`, format: "json" } }, appToken);
        assert.equal(made.status, 201, `${topic}: ${JSON.stringify(made.json)}`);
      }
      for (const topic of MQ6_PERSON_TOPICS) {
        const refused = await rest("POST", "/webhooks.json", { webhook: { topic, address: "https://hooks.example.com/app/person", format: "json" } }, appToken);
        assert.ok(refused.status >= 400 && refused.status < 500, `${topic}: ${refused.status}`);
      }
      await settleWebhookDeliveries();
      await s.ok("POST", "/markets", { name: "United Kingdom", regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "GBP" }, exchangeRate: { rate: "0.58", source: "manual" } }, 201);
      const sent: { url: string; topic: string | null }[] = [];
      await deliverWebhooks(s.db, config, { fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, topic: new Headers(init.headers).get("x-shopify-topic") });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch });
      const appIndex = Object.keys(MQ6_APP_TOPICS).indexOf("markets/create");
      assert.ok(sent.some((d) => d.url === `https://hooks.example.com/app/${appIndex}` && d.topic === "markets/create"), JSON.stringify(sent));
    });

    test("an app's GraphQL write that its scopes do not cover (productCreate with read_products only) is refused, and governance records nothing", async () => {
      assert.ok(appToken, "the app above was installed");
      const before = await s.one<{ n: string }>("select count(*) as n from base.cm__gov_requests where org_id = $1 and action = 'cm.product.create'", [s.orgId]);
      const res = await s.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "x-shopify-access-token": appToken, "content-type": "application/json" },
        body: JSON.stringify({ query: "mutation { productCreate(product: { title: \"Nope\" }) { product { id } userErrors { field message code } } }" }),
      });
      const body = await res.json() as { errors?: { extensions?: { code?: string } }[]; data?: { productCreate?: { userErrors: { code: string }[] } } };
      const denied = body.errors?.some((e) => e.extensions?.code === "ACCESS_DENIED") || body.data?.productCreate?.userErrors.some((e) => e.code === "ACCESS_DENIED");
      assert.ok(denied, JSON.stringify(body));
      const after = await s.one<{ n: string }>("select count(*) as n from base.cm__gov_requests where org_id = $1 and action = 'cm.product.create'", [s.orgId]);
      assert.equal(after.n, before.n);
    });
  });
});
