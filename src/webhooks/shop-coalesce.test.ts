import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { seedShop } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { orgInScope } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { fulfillments, orders, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { TRACKING_CRON_PATH } from "../ops/cron.ts";
import { setLogSink } from "../ops/log.ts";
import { syncScheduledTracking } from "../ops/tracking-sync-worker.ts";
import { createShopApp, type ShopRouteDeps } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { shopRouteDeps } from "../shop/settings.ts";
import { settleBackgroundDeliveries } from "./outbox.ts";

const dialect = new PgDialect();
const kinds = ["email", "events", "outbox"] as const;
type ClaimKind = typeof kinds[number];
const settle = () => Promise.all([settleBackgroundEmails(), settleBackgroundDeliveries(), settleWebhookDeliveries()]);

function observeClaims(db: Db) {
  const claims: { kind: ClaimKind; orgId?: string; scoped: boolean; concurrent: number; deps?: ShopRouteDeps }[] = [];
  const inFlight = new Map<string, number>();
  let gate: Promise<void> | undefined;
  const observed = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        if (!/with picked as/i.test(sql)) return target.execute(query);
        const kind = sql.includes("update base.cm__webhook_deliveries") ? "events" :
          sql.includes("o.email_recipient, o.email_envelope") ? "email" : "outbox";
        const orgId = orgInScope();
        const scope = `${orgId}:${kind}`;
        const concurrent = (inFlight.get(scope) ?? 0) + 1;
        inFlight.set(scope, concurrent);
        const scoped = orgId !== undefined && /where org_id = \$1 and/i.test(sql) && params[0] === orgId;
        claims.push({ kind, orgId, scoped, concurrent, deps: shopRouteDeps() });
        return (async () => {
          try {
            await gate;
            return await target.execute(query);
          } finally {
            inFlight.set(scope, inFlight.get(scope)! - 1);
          }
        })();
      };
    },
  });
  // Keep the first claim in flight until every request has finished asking for delivery.
  async function burst(run: () => Promise<unknown>) {
    const barrier = Promise.withResolvers<void>();
    gate = barrier.promise;
    try {
      await run();
    } finally {
      barrier.resolve();
      gate = undefined;
      await settle();
    }
  }
  const forOrg = (orgId: string) => claims.filter(claim => claim.orgId === orgId);
  return { db: observed, claims, burst, forOrg };
}

async function fixture(t: TestContext, restricted: boolean) {
  t.after(setLogSink(() => {}));
  const { admin, app } = await restrictedTestDatabase(t, "shop_coalesce");
  if (restricted) {
    const { rows } = await app.pool.query(`select relname from pg_class where relnamespace = 'base'::regnamespace
      and relname in ('cm__outbox', 'cm__fulfillments', 'cm__webhook_deliveries') and relforcerowsecurity and row_security_active(oid)`);
    assert.equal(rows.length, 3);
  }
  const observed = observeClaims(restricted ? app.db : admin.db);
  const previousKey = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previousKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previousKey;
  });
  const cron = randomBytes(24).toString("hex");
  const mail: { id: string | null; from: string; to: string[]; credential?: string }[] = [];
  const credentials = new Map<string, string>();
  const emailKey = (label: string) => {
    const key = randomBytes(24).toString("hex");
    credentials.set(`Bearer ${key}`, label);
    return key;
  };
  let polled: string | "all" | undefined;
  const delivered = { status: "delivered", datetime: new Date(Date.now() - 60_000).toISOString() };
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.href === "https://api.resend.com/emails") {
      const { from, to } = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      mail.push({ id: headers.get("idempotency-key"), from, to, credential: credentials.get(headers.get("authorization") ?? "") });
      return Response.json({ id: "test-message" });
    }
    if (url.origin === "https://api.shipengine.com") {
      return Response.json({ events: polled === "all" || url.searchParams.get("tracking_number") === polled
        ? [{ occurred_at: delivered.datetime, status_code: "DE" }] : [] });
    }
    throw new Error("Unexpected provider request");
  });
  const env = { CRON_SECRET: cron, EMAIL_ALLOWED_RECIPIENTS: "*@example.test" };
  const server = await createShopApp(observed.db, { env });

  async function shop(label: string, count: number) {
    const { orgId, locationId } = await seedShop(admin.db);
    const key = testKey(orgId);
    await seedKey(admin.db, orgId, key);
    const webhookKey = randomBytes(32).toString("hex");
    await admin.db.insert(shopSecrets).values(Object.entries({
      "email.resendApiKey": emailKey(label),
      "shipping.easypostWebhookSecret": webhookKey,
      "shipping.shipengineApiKey": randomBytes(24).toString("hex"),
      "webhooks.storefrontSecret": randomBytes(24).toString("hex"),
      "webhooks.signingKey": randomBytes(24).toString("hex"),
    }).map(([name, value]) => ({ orgId, ...sealSecret(orgId, name, value, "test") })));
    await admin.db.insert(shopSettingsRows).values({ orgId, settings: {
      "email.provider": "resend", "email.senderAddress": `${label}@example.test`,
      "shipping.trackingProvider": "shipengine", "webhooks.storefrontUrl": "https://storefront.example.test/hooks",
    } });
    const recipient = `buyer-${label}@example.test`;
    const shipments = Array.from({ length: count }, (_, i) => ({
      orgId, locationId, id: randomUUIDv7(), orderId: randomUUIDv7(),
      trackingCompany: "UPS", trackingNumber: `1Z999AA1012345${String(i).padStart(4, "0")}`,
      status: "success" as const, notifyCustomer: true,
    }));
    await admin.db.insert(orders).values(shipments.map(({ orderId }, i) => ({
      orgId, id: orderId, number: 4501 + i, legacyId: 4501n + BigInt(i), email: recipient, placedAt: new Date(),
      currency: "CAD", subtotalMinor: 100n, totalMinor: 100n, capturedMinor: 100n, stripeAmountTotalMinor: 100n,
      financialStatus: "paid" as const, stripeCheckoutSessionId: `cs_test_${orderId}`,
    })));
    await admin.db.insert(fulfillments).values(shipments);
    const write = (method: string, path: string, body: unknown) => server.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const orderUpdate = (i: number) => write("PATCH", `/fulfillments/${shipments[i].id}`,
      { expectedVersion: 1, shipmentStatus: "delivered", notifyCustomer: true });
    const push = (i: number) => {
      const body = JSON.stringify({ description: "tracker.updated", result: {
        tracking_code: shipments[i].trackingNumber, carrier: "UPS", tracking_details: [delivered],
      } });
      const signature = "hmac-sha256-hex=" + createHmac("sha256", webhookKey).update(body).digest("hex");
      return server.request(`/webhooks/shipping/easypost/${orgId}`, { method: "POST", headers: { "X-Hmac-Signature": signature }, body });
    };
    return {
      orgId, recipient, orderUpdate, push, shipments,
      updateSender: (name: string) => write("PATCH", "/settings", { email: { senderAddress: `${name}@example.test` } }),
      rotateEmailKey: (name: string) => write("POST", "/settings/secrets", { name: "email.resendApiKey", value: emailKey(name) }),
    };
  }

  return {
    ...observed, shop, mail,
    poll(trackingNumber: string) {
      polled = trackingNumber;
      return server.request(TRACKING_CRON_PATH, { headers: { authorization: `Bearer ${cron}` } });
    },
    pollStandalone() {
      polled = "all";
      return syncScheduledTracking(observed.db, { limit: 1, env });
    },
  };
}

function claimStats(claims: ReturnType<typeof observeClaims>["claims"]) {
  const byKind = kinds.map(kind => claims.filter(claim => claim.kind === kind));
  return {
    total: byKind.map(group => group.length),
    peak: byKind.map(group => Math.max(0, ...group.map(claim => claim.concurrent))),
  };
}

const singleDrain = { total: [1, 1, 1], peak: [1, 1, 1] };
const joinedDrain = { total: [2, 2, 2], peak: [1, 1, 1] };

function assertMail(messages: Awaited<ReturnType<typeof fixture>>["mail"], recipient: string, expected: [string, string][]) {
  const toShop = messages.filter(message => message.to.includes(recipient));
  assert.ok(toShop.every(message => message.to.length === 1 && message.id));
  assert.deepEqual(toShop.map(message => [message.from, message.credential]), expected);
}

test("multi-shop writes share one drain per delivery type and rotate their settings and credentials", async t => {
  const f = await fixture(t, true);
  const a = await f.shop("first", 10);
  const b = await f.shop("second", 2);
  await f.burst(async () => {
    const responses = await Promise.all([...Array.from({ length: 8 }, (_, i) => a.orderUpdate(i)), b.orderUpdate(0)]);
    for (const response of responses) assert.equal(response.status, 200, await response.text());
  });
  const aClaims = f.forOrg(a.orgId);
  const bClaims = f.forOrg(b.orgId);
  const aStats = claimStats(aClaims);
  const bStats = claimStats(bClaims);
  t.diagnostic(`Governed writes, shops A and B (email, events, storefront) ${JSON.stringify([aStats, bStats])}`);
  assert.deepEqual(aStats, joinedDrain);
  assert.deepEqual(bStats, singleDrain);
  assert.equal(f.claims.length, aClaims.length + bClaims.length);
  assert.equal(f.mail.length, 9);
  assert.equal(new Set(f.mail.map(message => message.id)).size, 9);
  const aDeps = aClaims[0].deps;
  const bDeps = bClaims[0].deps;
  assert.ok(aDeps && bDeps && aDeps !== bDeps);
  assert.ok(aClaims.every(claim => claim.deps === aDeps));
  assert.ok(bClaims.every(claim => claim.deps === bDeps));

  assert.equal((await a.updateSender("edited")).status, 200);
  assert.equal((await a.orderUpdate(8)).status, 200);
  await settle();
  const editedDeps = f.forOrg(a.orgId).at(-1)?.deps;
  assert.ok(editedDeps && editedDeps !== aDeps);

  assert.equal((await a.rotateEmailKey("rotated")).status, 200);
  assert.equal((await a.orderUpdate(9)).status, 200);
  assert.equal((await b.orderUpdate(1)).status, 200);
  await settle();
  const rotatedDeps = f.forOrg(a.orgId).at(-1)?.deps;
  assert.ok(rotatedDeps && rotatedDeps !== editedDeps);
  assert.ok(f.forOrg(b.orgId).every(claim => claim.deps === bDeps));
  assert.ok(f.claims.every(claim => claim.scoped));
  assert.equal(f.mail.length, 12);
  assert.equal(new Set(f.mail.map(message => message.id)).size, 12);
  assertMail(f.mail, a.recipient, [...Array.from({ length: 8 }, (): [string, string] => ["first@example.test", "first"]),
    ["edited@example.test", "first"], ["edited@example.test", "rotated"]]);
  assertMail(f.mail, b.recipient, [["second@example.test", "second"], ["second@example.test", "second"]]);
});

test("shipping pushes, tracking cron and governed writes join the same drains within each shop", async t => {
  const f = await fixture(t, false);
  const a = await f.shop("shipping-a", 5);
  const b = await f.shop("shipping-b", 5);
  await f.burst(async () => {
    const pushes = Promise.all([a, b].flatMap(shop => Array.from({ length: 3 }, (_, i) => shop.push(i))));
    const writes = Promise.all([a.orderUpdate(4), b.orderUpdate(4)]);
    const [responses, poll, orders] = await Promise.all([pushes, f.poll(a.shipments[3].trackingNumber), writes]);
    assert.equal(poll.status, 200);
    const { shops } = await poll.json();
    assert.deepEqual(shops.map(({ status, result }: { status: number; result: { recorded: number } }) => [status, result.recorded]), [[200, 1], [200, 1]]);
    for (const response of orders) assert.equal(response.status, 200, await response.text());
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, recorded: 1 });
    }
  });
  const stats = [a, b].map(shop => claimStats(f.forOrg(shop.orgId)));
  t.diagnostic(`Mixed triggers, shops A and B (email, events, storefront) ${JSON.stringify(stats)}`);
  assert.deepEqual(stats, [joinedDrain, joinedDrain]);
  assert.equal(f.claims.length, 12);
  assert.ok(f.claims.every(claim => claim.scoped));
  assert.equal(f.mail.length, 10);
  assert.equal(new Set(f.mail.map(message => message.id)).size, 10);
  assertMail(f.mail, a.recipient, Array.from({ length: 5 }, () => ["shipping-a@example.test", "shipping-a"]));
  assertMail(f.mail, b.recipient, Array.from({ length: 5 }, () => ["shipping-b@example.test", "shipping-b"]));
});

test("standalone tracking joins later email requests while the first claim is in flight", async t => {
  const f = await fixture(t, true);
  const a = await f.shop("worker-a", 3);
  const b = await f.shop("worker-b", 1);
  await f.burst(async () => {
    // Each run records the next shipment while all email claims wait on the same barrier.
    for (const recorded of [2, 1, 1]) {
      const result = await f.pollStandalone();
      assert.equal(result.failed, 0);
      assert.equal(result.recorded, recorded);
    }
  });
  const stats = [a, b].map(shop => claimStats(f.forOrg(shop.orgId)));
  t.diagnostic(`Standalone tracking, shops A and B (email, events, storefront) ${JSON.stringify(stats)}`);
  assert.deepEqual(stats, [
    { total: [2, 0, 0], peak: [1, 0, 0] },
    { total: [1, 0, 0], peak: [1, 0, 0] },
  ]);
  assert.equal(f.claims.length, 3);
  assert.ok(f.claims.every(claim => claim.scoped));
  assert.equal(f.mail.length, 4);
  assert.equal(new Set(f.mail.map(message => message.id)).size, 4);
  assertMail(f.mail, a.recipient, Array.from({ length: 3 }, () => ["worker-a@example.test", "worker-a"]));
  assertMail(f.mail, b.recipient, [["worker-b@example.test", "worker-b"]]);
});
