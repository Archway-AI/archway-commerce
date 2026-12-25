import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type pg from "pg";
import { checkInvariants, formatViolations } from "../src/checkout/invariants.ts";
import { signPayload } from "../src/checkout/stripe.ts";
import { FakeStripe, seedShop, sessionObject, stripeEvent, testDatabase } from "../src/checkout/test-support.ts";
import { Mailbox } from "../src/customer/test-support.ts";
import { runActivation } from "../src/db/app-role-grant.ts";
import { createDb } from "../src/db/client.ts";
import { assertRestricted, grantAppRole, restrictedConnection } from "../src/db/rls-test-support.ts";
import { checkouts, customers, orders, products, shopDomains, shops, shopSecrets, shopSettingsRows } from "../src/db/schema.ts";
import { settleBackgroundEmails } from "../src/email/deliver.ts";
import { settleWebhookDeliveries } from "../src/events/webhooks.ts";
import { createKey } from "../src/governance/keys.ts";
import { API_VERSION } from "../src/http/api-version.ts";
import { setLogSink } from "../src/ops/log.ts";
import { createShopApp } from "../src/server.ts";
import { sealSecret } from "../src/shop/secrets.ts";
import { settleBackgroundDeliveries } from "../src/webhooks/outbox.ts";

export type TenantRlsMoneyStep = { name: string; ok: boolean; detail: string };
export type TenantRlsMoneyResult = { ok: boolean; steps: TenantRlsMoneyStep[]; elapsedMs: number; error?: string; logs: string[] };
export type TenantRlsMoneyOptions = { createApp?: typeof createShopApp; tag?: string };

type CartCreateResponse = {
  data?: {
    cartCreate?: {
      cart?: {
        id: string;
        checkoutUrl: string;
        lines?: { nodes?: { merchandise?: { product?: { title?: string } } }[] };
      } | null;
      userErrors?: { message: string }[];
    };
  };
};

type AdminOrdersResponse = {
  orders?: { id: string; number: number }[];
};

type RefundCreateResponse = {
  refund?: { id?: string };
};

type ReceiptResponse = {
  receipt?: string;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const SHARED_EMAIL = "shared-buyer@example.test";
const MARK_A = "ALPHA-TENANT-CANARY";
const MARK_B = "BRAVO-TENANT-CANARY";

function assertNoTenantLeak(context: string, payload: string, forbidden: readonly string[]) {
  for (const needle of forbidden) {
    assert.ok(!payload.includes(needle), `${context} leaked cross-tenant token ${needle}`);
  }
}

async function fingerprint(pool: pg.Pool, orgId: string): Promise<Record<string, string>> {
  const { rows: tables } = await pool.query<{ table_name: string }>(
    `select c.table_name from information_schema.columns c
     join information_schema.tables t using (table_schema, table_name)
     where c.table_schema = 'base' and c.column_name = 'org_id' and t.table_type = 'BASE TABLE'
     order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { table_name } of tables) {
    const { rows } = await pool.query<{ h: string; n: number }>(
      `select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h, count(*)::int as n
       from base."${table_name}" x where x.org_id = $1`,
      [orgId],
    );
    out[table_name] = `${rows[0].n}:${rows[0].h}`;
  }
  return out;
}

const settle = async () => {
  await settleBackgroundDeliveries();
  await settleBackgroundEmails();
  await settleWebhookDeliveries();
};

export async function runTenantRlsMoneyGate(options: TenantRlsMoneyOptions = {}): Promise<TenantRlsMoneyResult> {
  const buildApp = options.createApp ?? createShopApp;
  const tag = options.tag ?? `rls_gate_${randomBytes(3).toString("hex")}`;
  const started = performance.now();
  const steps: TenantRlsMoneyStep[] = [];
  const logs: string[] = [];
  const check = async (name: string, run: () => Promise<string>) => {
    try {
      const detail = await run();
      steps.push({ name, ok: true, detail });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ name, ok: false, detail: message });
      throw error;
    }
  };

  const restoreLog = setLogSink((line) => {
    if (logs.length < 200) logs.push(line);
  });
  const previousSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");

  let adminRef: Awaited<ReturnType<typeof testDatabase>> | undefined;
  let ownerRef: ReturnType<typeof createDb> | undefined;
  let restrictedRef: ReturnType<typeof restrictedConnection> | undefined;
  const role = `commerce_gate_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  let roleCreated = false;
  let outcome: TenantRlsMoneyResult;

  try {
    const admin = await testDatabase(tag);
    adminRef = admin;
    const owner = createDb(admin.url, 4);
    ownerRef = owner;
    const restricted = restrictedConnection(admin.url, role, password, 8);
    restrictedRef = restricted;
    try {
      await owner.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
      roleCreated = true;
    } catch (error) {
      throw new Error(`Could not create gate role (SQLSTATE ${(error as pg.DatabaseError).code ?? "unknown"})`);
    }
    await grantAppRole(owner.pool, role);
    await runActivation(admin.url, "revoke_public_lookups.sql");
    await assertRestricted(restricted.pool, role);

    await check("posture_rejects_bypassing_role", async () => {
      await assert.rejects(
        buildApp(owner.db, { env: { ARCHWAY_REQUIRE_TENANT_RLS: "1" } }),
        /NOSUPERUSER NOBYPASSRLS/,
      );
      return "bypassing role rejected under ARCHWAY_REQUIRE_TENANT_RLS=1";
    });

    const shopA = await seedShop(owner.db, { stockA: 5, stockB: 5 });
    const shopB = await seedShop(owner.db, { stockA: 5, stockB: 5 });
    const tokenA = `tok-a-${randomBytes(8).toString("hex")}`;
    const tokenB = `tok-b-${randomBytes(8).toString("hex")}`;
    const webhookA = `whsec_${randomBytes(16).toString("hex")}`;
    const webhookB = `whsec_${randomBytes(16).toString("hex")}`;
    const stripeA = new FakeStripe();
    const stripeB = new FakeStripe();
    const mailboxA = new Mailbox();
    const mailboxB = new Mailbox();

    await owner.db.update(shops).set({ storefrontTokenSha256: sha(tokenA), name: `Shop ${MARK_A}` }).where(eq(shops.orgId, shopA.orgId));
    await owner.db.update(shops).set({ storefrontTokenSha256: sha(tokenB), name: `Shop ${MARK_B}` }).where(eq(shops.orgId, shopB.orgId));
    await owner.db.update(products).set({ title: `Tee ${MARK_A}` }).where(eq(products.orgId, shopA.orgId));
    await owner.db.update(products).set({ title: `Tee ${MARK_B}` }).where(eq(products.orgId, shopB.orgId));
    await owner.db.insert(shopDomains).values([
      { orgId: shopA.orgId, host: "a.shop.test", verified: true },
      { orgId: shopB.orgId, host: "b.shop.test", verified: true },
    ]);

    const ports = new Map([
      [shopA.orgId, { stripe: stripeA, mailbox: mailboxA, webhook: webhookA, host: "a.shop.test" }],
      [shopB.orgId, { stripe: stripeB, mailbox: mailboxB, webhook: webhookB, host: "b.shop.test" }],
    ]);
    for (const [orgId, p] of ports) {
      await owner.db.insert(shopSettingsRows).values({
        orgId,
        settings: {
          "urls.publicUrl": `https://${p.host}`,
          "urls.storefrontUrl": `https://${p.host}`,
          "email.from": `Shop <shop@${p.host}>`,
          "stripe.publishableKey": "pk_test_gate",
        },
      });
      for (const [name, value] of [["stripe.webhookSecret", p.webhook], ["customer.secret", randomBytes(32).toString("hex")]]) {
        const { keyId, ciphertext } = sealSecret(orgId, name, value, "rls-gate-fixture");
        await owner.db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
      }
    }

    const keyA = (await createKey(owner.db, { orgId: shopA.orgId, kind: "person", display: "Owner A", role: "owner" })).key;
    const keyB = (await createKey(owner.db, { orgId: shopB.orgId, kind: "person", display: "Owner B", role: "owner" })).key;

    let app!: Awaited<ReturnType<typeof createShopApp>>;
    await check("posture_accepts_restricted_role", async () => {
      app = await buildApp(restricted.db, {
        env: { ARCHWAY_REQUIRE_TENANT_RLS: "1", EMAIL_ALLOWED_RECIPIENTS: SHARED_EMAIL },
        forShop(orgId, checkout, ops) {
          const p = ports.get(orgId)!;
          checkout.stripe = p.stripe;
          ops.email.transport = p.mailbox;
        },
      });
      return `createShopApp booted on restricted role ${role}`;
    });

    const createCart = async (host: string, token: string, variantGid: string) => {
      const res = await app.request(`https://${host}/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
        body: JSON.stringify({
          query: `mutation($i: CartInput!) {
            cartCreate(input: $i) {
              cart {
                id
                checkoutUrl
                lines(first: 5) { nodes { merchandise { ... on ProductVariant { product { title } } } } }
              }
              userErrors { message }
            }
          }`,
          variables: {
            i: {
              lines: [{ merchandiseId: variantGid, quantity: 1 }],
              discountCodes: ["SAVE10"],
              buyerIdentity: { email: SHARED_EMAIL },
            },
          },
        }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as CartCreateResponse };
    };

    const postStripe = async (host: string, orgId: string, secret: string, event: ReturnType<typeof stripeEvent>) => {
      const body = JSON.stringify(event);
      const res = await app.request(`https://${host}/webhooks/stripe/${orgId}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "stripe-signature": signPayload(body, secret) },
      });
      return { status: res.status, text: await res.text() };
    };

    const shopANeedles = [MARK_A, shopA.orgId, "a.shop.test", tokenA, keyA];
    const shopBNeedles = [MARK_B, shopB.orgId, "b.shop.test", tokenB, keyB];

    let bOpenCheckout!: typeof checkouts.$inferSelect;
    let shopBBefore!: Record<string, string>;
    await check("bystander_shop_baseline_under_nobypassrls", async () => {
      const shopBCart = await createCart("b.shop.test", tokenB, shopB.A.gid);
      assert.equal(shopBCart.status, 200, shopBCart.text);
      assert.ok(shopBCart.text.includes(MARK_B), "Shop B cart must carry Shop B canary");
      assertNoTenantLeak("Shop B cartCreate", shopBCart.text, shopANeedles);
      const bCheckoutUrl = new URL(shopBCart.json.data!.cartCreate!.cart!.checkoutUrl);
      const bStart = await app.request(`https://b.shop.test${bCheckoutUrl.pathname}${bCheckoutUrl.search}`);
      const bStartText = await bStart.text();
      assert.ok(bStart.status === 200 || bStart.status === 303, `Shop B checkout start returned HTTP ${bStart.status} (expected 200/303 under restricted role)`);
      assertNoTenantLeak("Shop B checkout start", bStartText, shopANeedles);
      const [bCheckout] = await owner.db.select().from(checkouts).where(eq(checkouts.orgId, shopB.orgId));
      shopBNeedles.push(bCheckout.id);
      const bCompleted = await postStripe(
        "b.shop.test",
        shopB.orgId,
        webhookB,
        stripeEvent("checkout.session.completed", sessionObject({
          checkoutId: bCheckout.id,
          orgId: shopB.orgId,
          sessionId: bCheckout.stripeSessionId!,
          amountTotal: Number(bCheckout.totalMinor),
          email: SHARED_EMAIL,
          paymentIntent: "pi_gate_b_1",
        })),
      );
      assert.equal(bCompleted.status, 200, bCompleted.text);
      assertNoTenantLeak("Shop B webhook", bCompleted.text, shopANeedles);
      const bOpenCart = await createCart("b.shop.test", tokenB, shopB.B.gid);
      assert.equal(bOpenCart.status, 200, bOpenCart.text);
      const bOpenUrl = new URL(bOpenCart.json.data!.cartCreate!.cart!.checkoutUrl);
      const bOpenStart = await app.request(`https://b.shop.test${bOpenUrl.pathname}${bOpenUrl.search}`);
      assert.ok(bOpenStart.status === 200 || bOpenStart.status === 303, `Shop B open checkout start returned HTTP ${bOpenStart.status}`);
      const [openRow] = await owner.db.select().from(checkouts).where(and(eq(checkouts.orgId, shopB.orgId), eq(checkouts.status, "open")));
      assert.ok(openRow, "expected Shop B open checkout");
      bOpenCheckout = openRow;
      shopBNeedles.push(bOpenCheckout.id);
      await settle();
      shopBBefore = await fingerprint(owner.pool, shopB.orgId);
      return `Shop B settled Order #1001 + open checkout ${bOpenCheckout.id}; fingerprinted ${Object.keys(shopBBefore).length} org_id tables`;
    });

    let aCheckoutUrl!: URL;
    await check("storefront_cart_and_cross_host_refusal", async () => {
      const crossHost = await createCart("b.shop.test", tokenA, shopA.A.gid);
      assert.equal(crossHost.status, 404, `expected 404 on cross-host storefront token, got ${crossHost.status}`);
      assertNoTenantLeak("cross-host refusal", crossHost.text, [...shopANeedles, ...shopBNeedles]);
      const created = await createCart("a.shop.test", tokenA, shopA.A.gid);
      assert.equal(created.status, 200, created.text);
      assert.deepEqual(created.json.data?.cartCreate?.userErrors, []);
      assert.equal(created.json.data?.cartCreate?.cart?.lines?.nodes?.[0]?.merchandise?.product?.title, `Tee ${MARK_A}`);
      assertNoTenantLeak("Shop A cartCreate", created.text, shopBNeedles);
      aCheckoutUrl = new URL(created.json.data!.cartCreate!.cart!.checkoutUrl);
      assert.equal(aCheckoutUrl.origin, "https://a.shop.test");
      return "cart created with Shop A canary; Shop A token on b.shop.test refused (404)";
    });

    let aCheckout!: typeof checkouts.$inferSelect;
    await check("unbound_checkout_start_under_nobypassrls", async () => {
      const wrongHost = await app.request(`https://b.shop.test${aCheckoutUrl.pathname}${aCheckoutUrl.search}`);
      const wrongHostText = await wrongHost.text();
      assert.equal(wrongHost.status, 404, `expected 404 for Shop A checkout on b.shop.test, got ${wrongHost.status}`);
      assertNoTenantLeak("cross-host checkout refusal", wrongHostText, [...shopANeedles, ...shopBNeedles]);
      const res = await app.request(`https://a.shop.test${aCheckoutUrl.pathname}${aCheckoutUrl.search}`);
      const html = await res.text();
      assert.ok(res.status === 200 || res.status === 303, `Shop A checkout start failed with HTTP ${res.status}: ${html.slice(0, 300)}`);
      assert.ok(html.includes(MARK_A), "Shop A checkout page must render Shop A canary");
      assertNoTenantLeak("Shop A checkout page", html, shopBNeedles);
      const rows = await owner.db.select().from(checkouts).where(and(eq(checkouts.orgId, shopA.orgId), eq(checkouts.status, "open")));
      assert.equal(rows.length, 1, `expected 1 open checkout for Shop A, found ${rows.length}`);
      aCheckout = rows[0]!;
      assert.ok(aCheckout.stripeSessionId, "expected Stripe session id on open checkout");
      return `checkout ${aCheckout.id} opened on restricted role; cross-host link refused (404)`;
    });

    let aOrder!: typeof orders.$inferSelect;
    await check("signed_webhook_settlement_and_cross_tenant_rejection", async () => {
      const forgedBToA = await postStripe(
        "a.shop.test",
        shopA.orgId,
        webhookA,
        stripeEvent("checkout.session.completed", sessionObject({
          checkoutId: bOpenCheckout.id,
          orgId: shopB.orgId,
          sessionId: bOpenCheckout.stripeSessionId!,
          amountTotal: Number(bOpenCheckout.totalMinor),
          email: SHARED_EMAIL,
          paymentIntent: "pi_gate_forged_b",
        })),
      );
      assert.equal(forgedBToA.status, 200, forgedBToA.text);
      assert.equal((JSON.parse(forgedBToA.text) as ReceiptResponse).receipt, "ignored", forgedBToA.text);
      assertNoTenantLeak("forged webhook response", forgedBToA.text, shopBNeedles);
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: aCheckout.id,
        orgId: shopA.orgId,
        sessionId: aCheckout.stripeSessionId!,
        amountTotal: Number(aCheckout.totalMinor),
        email: SHARED_EMAIL,
        paymentIntent: "pi_gate_a_1",
      }));
      const settledA = await postStripe("a.shop.test", shopA.orgId, webhookA, event);
      assert.equal(settledA.status, 200, settledA.text);
      assert.equal((JSON.parse(settledA.text) as ReceiptResponse).receipt, "processed", settledA.text);
      assertNoTenantLeak("Shop A webhook response", settledA.text, shopBNeedles);
      await settle();
      const aOrders = await owner.db.select().from(orders).where(eq(orders.orgId, shopA.orgId));
      assert.equal(aOrders.length, 1, `expected exactly 1 Shop A order after settlement, found ${aOrders.length}`);
      const order = aOrders[0]!;
      assert.equal(order.capturedMinor, aCheckout.totalMinor);
      aOrder = order;
      return `Order #${aOrder.number} settled (${aOrder.capturedMinor} minor); forged Shop B event ignored`;
    });

    await check("thanks_page_capability_and_cross_host_refusal", async () => {
      const wrongHost = await app.request(`https://b.shop.test/orders/thanks?session_id=${aCheckout.stripeSessionId}`);
      const wrongHostText = await wrongHost.text();
      assert.equal(wrongHost.status, 404, `expected 404 on cross-host thanks page, got ${wrongHost.status}`);
      assertNoTenantLeak("cross-host thanks refusal", wrongHostText, [...shopANeedles, ...shopBNeedles]);
      const ok = await app.request(`https://a.shop.test/orders/thanks?session_id=${aCheckout.stripeSessionId}`);
      const html = await ok.text();
      assert.equal(ok.status, 200, `thanks page failed with HTTP ${ok.status}: ${html.slice(0, 300)}`);
      assert.match(html, new RegExp(`#${aOrder.number}`));
      assert.ok(html.includes(MARK_A), "Shop A thanks page must render Shop A canary");
      assertNoTenantLeak("Shop A thanks page", html, shopBNeedles);
      return `thanks page rendered Shop A canary and Order #${aOrder.number}; cross-host refused (404)`;
    });

    await check("admin_auth_governed_refund_and_refund_settlement", async () => {
      const crossKey = await app.request(`https://a.shop.test/admin/v1/orgs/${shopA.orgId}/orders`, {
        headers: { authorization: `Bearer ${keyB}` },
      });
      const crossKeyText = await crossKey.text();
      assert.equal(crossKey.status, 401, `expected 401 for Shop B key on Shop A orders, got ${crossKey.status}`);
      assertNoTenantLeak("cross-key refusal", crossKeyText, [...shopANeedles, ...shopBNeedles]);

      const listed = await app.request(`https://a.shop.test/admin/v1/orgs/${shopA.orgId}/orders`, {
        headers: { authorization: `Bearer ${keyA}` },
      });
      const listedText = await listed.text();
      assert.equal(listed.status, 200, listedText);
      const listedBody = JSON.parse(listedText) as AdminOrdersResponse;
      assert.deepEqual(listedBody.orders?.map((o) => o.id), [aOrder.id]);
      assertNoTenantLeak("Shop A admin orders", listedText, shopBNeedles);

      stripeA.refundStatus = "pending";
      let refundId!: string;
      try {
        const made = await app.request(`https://a.shop.test/admin/v1/orgs/${shopA.orgId}/orders/${aOrder.number}/refunds`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${keyA}`,
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: JSON.stringify({ amountMinor: 500, reason: "requested_by_customer" }),
        });
        const madeText = await made.text();
        const body = JSON.parse(madeText) as RefundCreateResponse;
        assert.equal(made.status, 201, `refund failed with HTTP ${made.status}: ${madeText}`);
        assertNoTenantLeak("Shop A refund response", madeText, shopBNeedles);
        assert.ok(body.refund?.id, "expected refund id");
        refundId = body.refund.id;
      } finally {
        stripeA.refundStatus = "succeeded";
      }
      const settled = await postStripe(
        "a.shop.test",
        shopA.orgId,
        webhookA,
        stripeEvent("refund.updated", {
          id: refundId,
          payment_intent: aOrder.stripePaymentIntentId,
          status: "succeeded",
          amount: 500,
          currency: aOrder.currency.toLowerCase(),
        }),
      );
      assert.equal(settled.status, 200, settled.text);
      assertNoTenantLeak("Shop A refund webhook", settled.text, shopBNeedles);
      await settle();
      const [after] = await owner.db.select().from(orders).where(and(eq(orders.orgId, shopA.orgId), eq(orders.id, aOrder.id)));
      assert.equal(after.refundedMinor, 500n);
      assert.equal(after.financialStatus, "partially_refunded");
      return `governed refund ${refundId} settled (500 minor); Shop A admin isolated; Shop B key refused (401)`;
    });

    await check("customer_gdpr_redaction_isolation", async () => {
      const redact = await app.request(`https://a.shop.test/admin/v1/orgs/${shopA.orgId}/customers/${aOrder.customerId}/privacy/redact`, {
        method: "POST",
        headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
        body: JSON.stringify({ by: "audit", force: true }),
      });
      const redactText = await redact.text();
      assert.equal(redact.status, 200, `redaction failed with HTTP ${redact.status}: ${redactText}`);
      assertNoTenantLeak("Shop A redaction response", redactText, shopBNeedles);
      await settle();
      const [custA] = await owner.db.select().from(customers).where(and(eq(customers.orgId, shopA.orgId), eq(customers.id, aOrder.customerId!)));
      const [custB] = await owner.db.select().from(customers).where(eq(customers.orgId, shopB.orgId));
      assert.ok(custA.redactedAt && custA.email !== SHARED_EMAIL, "Shop A customer must be redacted");
      assert.equal(custB.redactedAt, null, "Shop B customer must remain unredacted");
      assert.equal(custB.email, SHARED_EMAIL, "Shop B customer email must remain intact");
      return "Shop A customer redacted under restricted role; Shop B customer with same email untouched";
    });

    await check("tenant_fingerprint_mailboxes_and_sql_invariants", async () => {
      assert.ok(mailboxA.sent.length >= 1, "expected Shop A transactional email");
      assert.ok(mailboxB.sent.length >= 1, "expected Shop B transactional email");
      for (const msg of mailboxA.sent) {
        assert.match(msg.from, /shop@a\.shop\.test/);
        assertNoTenantLeak("Shop A mailbox", JSON.stringify(msg), shopBNeedles);
      }
      for (const msg of mailboxB.sent) {
        assert.match(msg.from, /shop@b\.shop\.test/);
        assertNoTenantLeak("Shop B mailbox", JSON.stringify(msg), shopANeedles);
      }
      const shopBAfter = await fingerprint(owner.pool, shopB.orgId);
      assert.deepEqual(shopBAfter, shopBBefore, "Shop B database state changed during Shop A traffic");
      const { rows: [orderCount] } = await owner.pool.query<{ n: number }>("select count(*)::int as n from base.cm__orders");
      assert.equal(orderCount.n, 2, `expected owner pool to inspect 2 orders across both shops, saw ${orderCount.n}`);
      const violations = await checkInvariants(owner.pool);
      assert.equal(violations.length, 0, `SQL invariants violated:\n${formatViolations(violations)}`);
      return `Shop B fingerprint identical across ${Object.keys(shopBAfter).length} org_id tables; mailboxes isolated (${mailboxA.sent.length}/${mailboxB.sent.length}); 0 SQL invariant violations`;
    });

    outcome = { ok: true, steps, elapsedMs: Math.round(performance.now() - started), logs };
  } catch (error) {
    outcome = {
      ok: false,
      steps,
      elapsedMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
      logs,
    };
  } finally {
    const teardownErrors: string[] = [];
    await settle().catch((e) => teardownErrors.push(`settle: ${e instanceof Error ? e.message : String(e)}`));
    await restrictedRef?.pool.end().catch((e) => teardownErrors.push(`restricted.end: ${e instanceof Error ? e.message : String(e)}`));
    if (roleCreated && ownerRef) {
      await ownerRef.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`)
        .catch((e) => teardownErrors.push(`drop role ${role}: ${e instanceof Error ? e.message : String(e)}`));
    }
    await ownerRef?.pool.end().catch((e) => teardownErrors.push(`owner.end: ${e instanceof Error ? e.message : String(e)}`));
    await adminRef?.drop().catch((e) => teardownErrors.push(`drop db: ${e instanceof Error ? e.message : String(e)}`));
    if (previousSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previousSecretsKey;
    restoreLog();
    if (teardownErrors.length) {
      const detail = teardownErrors.join("; ");
      steps.push({ name: "teardown", ok: false, detail });
      outcome = {
        ...outcome!,
        ok: false,
        steps,
        error: outcome!.error ? `${outcome!.error}; teardown: ${detail}` : `teardown failed: ${detail}`,
      };
    }
  }
  return outcome!;
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) {
    console.error("Set DATABASE_URL to a Postgres the check may create databases and roles in.");
    process.exit(2);
  }
  const result = await runTenantRlsMoneyGate();
  for (const s of result.steps) {
    const out = result.ok ? console.log : console.error;
    out(`${s.ok ? "PASS" : "FAIL"}  ${s.name}  [${s.detail}]`);
  }
  if (result.ok) {
    console.log(`check-tenant-rls-money: ${result.steps.length}/${result.steps.length} passed in ${result.elapsedMs} ms`);
  } else {
    if (result.logs.length) {
      console.error("--- buffered server logs ---");
      for (const line of result.logs.slice(-30)) console.error(line);
    }
    console.error(`check-tenant-rls-money: FAILED (${result.error})`);
    process.exitCode = 1;
  }
}
