import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { sealSecret, openSecret } from "./secrets.ts";
import { eq } from "drizzle-orm";
import { createKey } from "../governance/keys.ts";
import { testDatabase } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { govPolicy, govRequests, locations, outbox, shopDomains, shops, shopSecretProposals, shopSecrets } from "../db/schema.ts";
import { loadShopSettings, withShopSettings, shopSettings } from "./settings.ts";
import { platformShopRoutes } from "./platform.ts";
import { adminRoutes } from "../admin/routes.ts";

let fixture: Awaited<ReturnType<typeof testDatabase>>;
let db: Db;
let platform: ReturnType<typeof platformShopRoutes>;
let admin: ReturnType<typeof adminRoutes>;
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const oldKey = process.env.ARCHWAY_SECRETS_KEY;
const testKey = randomBytes(32).toString("base64");
before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = testKey;
  fixture = await testDatabase("shop_settings");
  db = fixture.db;
  platform = platformShopRoutes(db, platformKey);
  admin = adminRoutes(db, {});
});
after(async () => {
  if (oldKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
  else process.env.ARCHWAY_SECRETS_KEY = oldKey;
  await fixture?.drop();
});

function send(app: typeof admin, path: string, method: string, token: string, input?: unknown, idem?: string) {
  return app.request(path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
}
async function createShop() {
  const response = await send(platform, "/admin/v1/platform/shops", "POST", platformKey, { name: "Domain test", handle: "test-" + randomUUID() });
  assert.equal(response.status, 201);
  return response.json() as Promise<{ orgId: string; staffKey: string }>;
}

async function replayPlatformWrite(path: string, body: Record<string, unknown>) {
  const idem = randomUUID();
  const first = await send(platform, path, "POST", platformKey, body, idem);
  assert.equal(first.status, 200);
  const second = await send(platform, path, "POST", platformKey, body, idem);
  assert.equal(second.status, first.status);
  assert.deepEqual(await second.json(), await first.json());
  const request = first.headers.get("x-governance-request");
  assert.ok(request);
  assert.equal(second.headers.get("x-governance-request"), request);
}

test("platform creates an isolated shop, and governed secret writes expose only presence", async () => {
  const handle = "test-" + randomUUID();
  const idem = randomUUID();
  const body = { name: "Test shop", handle, currency: "USD" };
  const created = await send(platform, "/admin/v1/platform/shops", "POST", platformKey, body, idem);
  assert.equal(created.status, 201);
  const { orgId, staffKey } = await created.json();
  assert.ok(typeof staffKey === "string" && staffKey.startsWith("cmk_"));
  const replay = await send(platform, "/admin/v1/platform/shops", "POST", platformKey, body, idem);
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).staffKey, undefined);
  const path = "/admin/v1/orgs/" + orgId + "/settings";
  assert.equal((await send(admin, path, "GET", platformKey)).status, 401);
  assert.equal((await send(platform, "/admin/v1/platform/shops", "GET", staffKey)).status, 401);
  assert.equal((await send(admin, path, "PATCH", staffKey, { checkout: { applePayDomainAssociation: "shop-file" } })).status, 200);
  const secret = randomBytes(32).toString("hex");
  const secretBody = { name: "stripe.webhookSecret", value: secret };
  const secretIdem = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await send(admin, path + "/secrets", "POST", staffKey, secretBody, secretIdem);
    assert.equal(response.status, 200);
    assert.equal((await response.text()).includes(secret), false);
  }
  const shown = await (await send(admin, path, "GET", staffKey)).json();
  assert.equal(shown.secrets["stripe.webhookSecret"], true);
  assert.ok(!JSON.stringify(shown).includes(secret));
  const stored = await db.select().from(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  assert.equal(stored.length, 1);
  assert.ok(!JSON.stringify(stored).includes(secret));
  const ledger = await db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  assert.ok(ledger.some(r => r.action === "cm.shop.secret_set"));
  assert.ok(!JSON.stringify(ledger).includes(secret));
  const proposals = await db.select({ ref: shopSecretProposals.ref }).from(shopSecretProposals).where(eq(shopSecretProposals.orgId, orgId));
  assert.equal(proposals.length, 0);
  const events = await db.select({ topic: outbox.topic, payload: outbox.payload }).from(outbox).where(eq(outbox.orgId, orgId));
  assert.deepEqual(events.map(event => event.topic).sort(), ["shop/create", "shop/secret_set", "shop/update"]);
  assert.ok(!JSON.stringify(events).includes(secret));
  const loaded = await loadShopSettings(db, orgId);
  assert.ok(loaded.stripe.webhookSecret === secret);
  assert.equal(loaded.checkout.applePayDomainAssociation, "shop-file");
  withShopSettings(orgId, loaded, () => {
    assert.ok(shopSettings(orgId).stripe.webhookSecret === secret);
    assert.throws(() => shopSettings(randomUUID()));
  });
  await replayPlatformWrite("/admin/v1/platform/shops/" + orgId + "/disable", {});
  const [disabled] = await db.select().from(shops).where(eq(shops.orgId, orgId));
  assert.ok(disabled.disabledAt);
});

test("key rotation keeps old secrets readable and binds each value to its shop and name", () => {
  const a = randomUUID();
  const value = randomBytes(32).toString("hex");
  const keys = { old: testKey, current: randomBytes(32).toString("base64") };
  try {
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "old", keys });
    const previous = sealSecret(a, "customer.secret", value, randomUUID());
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "current", keys });
    assert.ok(openSecret(a, previous) === value);
    const next = sealSecret(a, "customer.secret", value, randomUUID());
    assert.equal(next.keyId, "current");
    assert.throws(() => openSecret(randomUUID(), next), /could not be opened/);
    assert.throws(() => openSecret(a, { ...next, name: "stripe.webhookSecret" }), /could not be opened/);
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "current", keys: { current: keys.current } });
    assert.throws(() => openSecret(a, previous), /key unavailable/);
  } finally {
    process.env.ARCHWAY_SECRETS_KEY = testKey;
  }
});

test("a platform credential verifies one shop's domain and cannot silently transfer its ownership", async () => {
  const a = await createShop(), b = await createShop();
  const host = randomUUID() + ".shop.example";
  const path = (orgId: string) => "/admin/v1/platform/shops/" + orgId + "/domains";
  assert.equal((await send(platform, path(a.orgId), "POST", a.staffKey, { host, verified: true })).status, 401);
  assert.equal((await send(platform, path(a.orgId), "POST", platformKey, { host, verified: false })).status, 200);
  await replayPlatformWrite(path(a.orgId), { host: host.toUpperCase(), verified: true });
  assert.equal((await send(platform, path(b.orgId), "POST", platformKey, { host, verified: true })).status, 409);
  const [row] = await db.select().from(shopDomains).where(eq(shopDomains.host, host));
  assert.deepEqual(row, { orgId: a.orgId, host, verified: true, verificationToken: null, verifiedAt: null, dnsCheckedAt: null });
});

test("a pending secret proposal becomes active only after another person approves", async () => {
  const a = await createShop();
  const staff = await createKey(db, { orgId: a.orgId, kind: "person", role: "staff", display: "Staff member" });
  const path = "/admin/v1/orgs/" + a.orgId;
  const value = randomBytes(32).toString("hex");
  const proposed = await send(admin, path + "/settings/secrets", "POST", staff.key, { name: "customer.secret", value });
  assert.equal(proposed.status, 202);
  const { requestId } = await proposed.json();
  assert.equal((await loadShopSettings(db, a.orgId)).customer.secret, undefined);
  const view = await (await send(admin, path + "/approvals/" + requestId, "GET", a.staffKey)).json();
  assert.deepEqual(view.approval.params, { name: "customer.secret" });
  assert.ok(!JSON.stringify(view).includes(value));
  assert.equal((await send(admin, path + "/approvals/" + requestId + "/approve", "POST", a.staffKey, {})).status, 200);
  assert.ok((await loadShopSettings(db, a.orgId)).customer.secret === value);
});

test("shop settings used as webhook headers accept only printable ASCII", async () => {
  const { orgId, staffKey } = await createShop();
  const path = "/admin/v1/orgs/" + orgId + "/settings";
  const destination = "https://store.shop.example/cache";
  assert.equal((await send(admin, path, "PATCH", staffKey, { webhooks: { storefrontUrl: destination } })).status, 200);
  const statuses = [];
  for (const value of ["domain☃.example", "shop\r\n.example"]) {
    statuses.push((await send(admin, path, "PATCH", staffKey, { urls: { shopDomain: value } })).status);
    statuses.push((await send(admin, path + "/secrets", "POST", staffKey, { name: "webhooks.storefrontProtectionBypass", value, destination })).status);
  }
  assert.deepEqual(statuses, [400, 400, 400, 400]);
});

test("changing a delivery destination revokes active credentials and supersedes pending proposals", async () => {
  const { orgId, staffKey } = await createShop();
  const proposer = await createKey(db, { orgId, kind: "person", role: "staff", display: "Mail administrator" });
  const base = "/admin/v1/orgs/" + orgId;
  const path = base + "/settings";
  const mail = { host: "mail.shop.example", port: 465, security: "tls", user: "orders" };
  const url = "https://store.shop.example/cache";
  const value = randomBytes(32).toString("base64");
  const patch = (body: unknown) => send(admin, path, "PATCH", staffKey, body);
  const set = (key: string, name: string, destination?: unknown) => send(admin, path + "/secrets", "POST", key, { name, value, destination });
  assert.equal((await patch({ email: { smtpHost: mail.host, smtpPort: "465", smtpUser: mail.user, smtpSecurity: "tls" }, webhooks: { storefrontUrl: url } })).status, 200);
  assert.equal((await set(staffKey, "email.smtpPassword")).status, 400);
  assert.equal((await set(staffKey, "email.smtpPassword", mail)).status, 200);
  assert.equal((await set(staffKey, "webhooks.storefrontProtectionBypass", url)).status, 200);
  assert.equal((await patch({ email: { senderName: "Updated Sender" }, webhooks: { storefrontUrl: url } })).status, 200);
  const unchanged = await loadShopSettings(db, orgId);
  assert.ok(unchanged.email.smtpPassword === value && unchanged.webhooks.storefrontProtectionBypass === value);
  const pending = await set(proposer.key, "email.smtpPassword", mail);
  assert.equal(pending.status, 202);
  const { requestId } = await pending.json();
  assert.equal((await patch({ email: { smtpUser: "accounts" }, webhooks: { storefrontUrl: "https://store.shop.example/another-route" } })).status, 200);
  const state = await loadShopSettings(db, orgId);
  assert.ok(!state.email.smtpPassword && !state.webhooks.storefrontProtectionBypass);
  const approved = await (await send(admin, base + "/approvals/" + requestId + "/approve", "POST", staffKey, {})).json();
  assert.equal(approved.approval.status, "failed");
  assert.equal((await set(staffKey, "email.smtpPassword", mail)).status, 409);
  assert.equal((await set(staffKey, "webhooks.storefrontProtectionBypass", url)).status, 409);

  // Either transaction may win. The other cannot leave the original credential paired with the new destination.
  const [change, replacement] = await Promise.all([
    patch({ email: { smtpHost: "new-mail.shop.example" } }),
    set(staffKey, "email.smtpPassword", { ...mail, user: "accounts" }),
  ]);
  assert.equal(change.status, 200);
  assert.ok([200, 409].includes(replacement.status));
  assert.ok(!(await loadShopSettings(db, orgId)).email.smtpPassword);
});

test("one save binds a replacement to its edited destination, including after approval", async () => {
  const { orgId, staffKey } = await createShop();
  const proposer = await createKey(db, { orgId, kind: "person", role: "staff", display: "Settings editor" });
  const base = `/admin/v1/orgs/${orgId}`;
  const path = base + "/settings/secrets";
  const mail = { host: "mail.example.com", user: "orders", security: "starttls", port: 587 };
  const url = "https://store.example.com/webhook";
  const replacement = randomBytes(32).toString("hex");
  const smtp = { name: "email.smtpPassword", value: replacement, destination: null,
    destinationSettings: { email: { smtpHost: mail.host, smtpUser: mail.user, smtpSecurity: null, smtpPort: null } } };
  const idem = randomUUID();
  assert.equal((await send(admin, path, "POST", staffKey, smtp, idem)).status, 200);
  assert.equal((await send(admin, path, "POST", staffKey, smtp, idem)).status, 200);
  const stored = await loadShopSettings(db, orgId);
  assert.equal(stored.email.smtpHost, mail.host);
  assert.ok(stored.email.smtpPassword === replacement);

  const bypass = { name: "webhooks.storefrontProtectionBypass", value: replacement, destination: null,
    destinationSettings: { webhooks: { storefrontUrl: url } } };
  const pending = await send(admin, path, "POST", proposer.key, bypass);
  assert.equal(pending.status, 202);
  assert.ok(!(await loadShopSettings(db, orgId)).webhooks.storefrontProtectionBypass);
  const { requestId } = await pending.json();
  await send(admin, `${base}/approvals/${requestId}/approve`, "POST", staffKey, {});
  const applied = await loadShopSettings(db, orgId);
  assert.equal(applied.webhooks.storefrontUrl, url);
  assert.ok(applied.webhooks.storefrontProtectionBypass === replacement);

  const rotation = randomBytes(32).toString("hex");
  const newUrl = "https://store.example.com/new-hook";
  const update = { ...bypass, destination: url, value: rotation, destinationSettings: { webhooks: { storefrontUrl: newUrl } } };
  await db.insert(govPolicy).values({ orgId, rules: { "cm.shop.settings_update": { level: 0 } } });
  assert.equal((await send(admin, path, "POST", staffKey, update)).status, 403);
  await db.update(govPolicy).set({ rules: { "cm.shop.settings_update": { level: 1, twoPeople: true } } }).where(eq(govPolicy.orgId, orgId));
  const held = await send(admin, path, "POST", staffKey, update);
  assert.equal(held.status, 202);
  const heldId = (await held.json()).requestId;
  await send(admin, `${base}/approvals/${heldId}/approve`, "POST", proposer.key, {});
  const moved = await loadShopSettings(db, orgId);
  assert.equal(moved.webhooks.storefrontUrl, newUrl);
  assert.ok(moved.webhooks.storefrontProtectionBypass === rotation);
  await db.delete(govPolicy).where(eq(govPolicy.orgId, orgId));

  const newHost = { ...smtp, destination: mail, destinationSettings: { email: { ...smtp.destinationSettings.email, smtpHost: "second.example.com" } } };
  assert.equal((await send(admin, path, "POST", staffKey, newHost, idem)).status, 409);
  const proposal = await send(admin, path, "POST", proposer.key, newHost);
  assert.equal(proposal.status, 202);
  assert.equal((await send(admin, base + "/settings", "PATCH", staffKey, { email: { smtpHost: null } })).status, 200);
  const approval = await send(admin, `${base}/approvals/${(await proposal.json()).requestId}/approve`, "POST", staffKey, {});
  assert.equal((await approval.json()).approval.status, "failed");
  assert.ok(!(await loadShopSettings(db, orgId)).email.smtpPassword);
  assert.equal((await send(admin, path, "POST", staffKey, { ...smtp, destinationSettings: { commerce: { currency: "EUR" } } })).status, 400);
});

test("a secret-set retry retains its identity after changing the active encryption key", async () => {
  const { orgId, staffKey } = await createShop();
  const keys = { first: testKey, second: randomBytes(32).toString("base64") };
  const input = { name: "customer.secret", value: randomBytes(32).toString("hex") };
  const key = randomUUID();
  const put = (body: unknown) => send(admin, "/admin/v1/orgs/" + orgId + "/settings/secrets", "POST", staffKey, body, key);
  try {
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "first", keys });
    const original = await put(input);
    assert.equal(original.status, 200);
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "second", keys });
    const replay = await put(input);
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get("x-governance-request"), original.headers.get("x-governance-request"));
    assert.equal((await put({ ...input, value: randomBytes(32).toString("hex") })).status, 409);
  } finally {
    process.env.ARCHWAY_SECRETS_KEY = testKey;
  }
});

test("newly provisioned platform shops receive an active default fulfillment location for immediate stock writes", async () => {
  const { orgId, staffKey } = await createShop();
  const base = `/admin/v1/orgs/${orgId}`;

  const locRows = await db.select().from(locations).where(eq(locations.orgId, orgId));
  assert.equal(locRows.length, 1);
  assert.equal(locRows[0]?.name, "Default");
  assert.equal(locRows[0]?.active, true);
  assert.equal(locRows[0]?.isDefault, true);
  assert.equal(locRows[0]?.fulfillsOnlineOrders, true);
  assert.deepEqual(locRows[0]?.address, { countryCode: "US" });

  const listed = await send(admin, `${base}/locations`, "GET", staffKey);
  assert.equal(listed.status, 200);
  const { locations: apiLocations } = await listed.json() as { locations: Array<{ id: string; name: string; active: boolean; isDefault: boolean }> };
  assert.equal(apiLocations.length, 1);
  assert.equal(apiLocations[0]?.id, locRows[0]?.id);
  assert.equal(apiLocations[0]?.active, true);
  assert.equal(apiLocations[0]?.isDefault, true);

  const productRes = await send(admin, `${base}/products`, "POST", staffKey, {
    handle: "storybook-hardcover",
    title: "Storybook Hardcover",
    status: "active",
  });
  assert.equal(productRes.status, 201);
  const product = await productRes.json() as { id: string };

  const variantRes = await send(admin, `${base}/products/${product.id}/variants`, "POST", staffKey, {
    sku: "SB-HC-001",
    priceMinor: 2999,
    inventoryTracked: true,
    options: [{ name: "Format", value: "Hardcover" }],
  });
  assert.equal(variantRes.status, 201);
  const variant = await variantRes.json() as { id: string; version: number };

  const stockRes = await send(admin, `${base}/variants/${variant.id}/stock`, "PUT", staffKey, {
    expectedVersion: variant.version,
    onHand: 42,
    reason: "received",
  });
  assert.equal(stockRes.status, 200);
  const stockBody = await stockRes.json() as { onHand: number };
  assert.equal(stockBody.onHand, 42);
});
