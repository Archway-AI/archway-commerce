// Email "Send test" and media "Test connection" on the Archway Commerce pages: governed (cm.email.send_test, cm.media.test_connection),
// rate-limited per shop, and run through the shop's own settings. The transport and the storage are fakes: no provider is called.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { FailureLimiter, type LimiterFactory } from "../orders/rate-limit.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { govRequests } from "../db/schema.ts";
import { EmailSendError, type EmailMessage, type EmailTransport } from "../email/transport.ts";
import { WriteError } from "../admin/input.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { memoryStorage } from "../storage/memory.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { platformShopRoutes } from "./platform.ts";
import type { SettingsProbes } from "./platform-tests.ts";
import type { ShopSettings } from "./settings.ts";

let fixture: Awaited<ReturnType<typeof testDatabase>>;
let admin: ReturnType<typeof adminRoutes>;
const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
const oldAllowed = process.env.EMAIL_ALLOWED_RECIPIENTS;
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");

// What the fakes saw: each message the transport was asked to send, and each storage the probe built with the shop's media settings.
const sent: { settings: ShopSettings["email"]; message: EmailMessage }[] = [];
let failSend = false;
const stores: { media: ShopSettings["media"]; puts: string[]; deletes: string[] }[] = [];
let storage: () => MediaStoragePort = () => memoryStorage();
/** The storage the probe is given, recording the keys it is asked to put and to delete. */
const recording = (port: MediaStoragePort, seen: { puts: string[]; deletes: string[] }): MediaStoragePort => ({
  kind: port.kind,
  async put(input) { const stored = await port.put(input); seen.puts.push(stored.key); return stored; },
  ...(port.delete ? { async delete(key: string) { seen.deletes.push(key); await port.delete!(key); } } : {}),
});
const probes: SettingsProbes = {
  transportFor: (settings) => ({
    name: settings.email.provider ?? "log",
    async send(message) {
      if (failSend) throw new EmailSendError("resend HTTP 403 validation_error: The domain is not verified");
      sent.push({ settings: settings.email, message });
    },
  } satisfies EmailTransport),
  storageFor: (media) => { const seen = { media, puts: [], deletes: [] }; stores.push(seen); return recording(storage(), seen); },
};

before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  // Outside production a deployment mails only the addresses it allows; the test shops' senders are under these domains.
  process.env.EMAIL_ALLOWED_RECIPIENTS = "*@probe.example,*@other.example";
  fixture = await testDatabase("setxprobe");
  // One admin app for every shop, as the server has: the rate limit is the app's, counted per shop.
  admin = adminRoutes(fixture.db, { runtime: runtimeFor(fixture.db, standaloneGovernance(fixture.db), { probes }) });
});
after(async () => {
  if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
  if (oldAllowed === undefined) delete process.env.EMAIL_ALLOWED_RECIPIENTS; else process.env.EMAIL_ALLOWED_RECIPIENTS = oldAllowed;
  await fixture?.drop();
});

async function newShop(routes = admin) {
  const platform = platformShopRoutes(fixture.db, platformKey);
  const made = await platform.request("/admin/v1/platform/shops", { method: "POST", headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" }, body: JSON.stringify({ name: "Probe shop", handle: "probe-" + randomUUID() }) });
  const { orgId, staffKey } = (await made.json()) as { orgId: string; staffKey: string };
  const call = (path: string, method = "POST", body?: unknown, key = staffKey) => routes.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": randomUUID() }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
  return {
    orgId, call,
    patch: async (settings: unknown) => assert.equal((await call("/settings", "PATCH", settings)).status, 200),
    secret: async (name: string, value: string) => assert.equal((await call("/settings/secrets", "POST", { name, value })).status, 200),
  };
}
const actionsRun = async (orgId: string, action: string) => (await fixture.db.select({ id: govRequests.id }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, action)))).length;

describe("Email delivery: Send test", () => {
  test("sends one message from the shop's sender to the shop's sender address, through the shop's own email settings, as a governed action", async () => {
    const shop = await newShop();
    await shop.patch({ email: { provider: "resend", senderName: "Probe Goods", senderAddress: "orders@probe.example" } });
    await shop.secret("email.resendApiKey", "re_test_" + randomBytes(8).toString("hex"));
    const before = sent.length;
    const res = await shop.call("/settings-pages/email/test-send");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { sent: true, provider: "resend", to: "or***@probe.example" });
    const mine = sent.slice(before);
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.message.to, "orders@probe.example");
    assert.equal(mine[0]!.message.from, "Probe Goods <orders@probe.example>");
    assert.equal(mine[0]!.settings.provider, "resend", "the shop's own settings choose the transport");
    assert.equal(await actionsRun(shop.orgId, "cm.email.send_test"), 1);
  });

  test("without a sender email it says where to set one and sends nothing", async () => {
    const shop = await newShop();
    const before = sent.length;
    const res = await shop.call("/settings-pages/email/test-send");
    assert.equal(res.status, 422);
    const body = (await res.json()) as { userErrors: { field: string[] }[] };
    assert.deepEqual(body.userErrors[0]!.field, ["email", "senderAddress"]);
    assert.equal(sent.length, before);
  });

  test("an email service that is chosen but not set up, or a sender the deployment may not mail, is a 422 and nothing is sent", async () => {
    const shop = await newShop();
    await shop.patch({ email: { provider: "resend", senderAddress: "orders@probe.example" } });
    const before = sent.length;
    const unset = await shop.call("/settings-pages/email/test-send");
    assert.equal(unset.status, 422);
    assert.match(await unset.text(), /RESEND_API_KEY/);
    await shop.patch({ email: { provider: "log", senderAddress: "someone@elsewhere.example" } });
    const outside = await shop.call("/settings-pages/email/test-send");
    assert.equal(outside.status, 422);
    assert.match(await outside.text(), /EMAIL_ALLOWED_RECIPIENTS/);
    assert.equal(sent.length, before);
  });

  test("a provider the service refuses is a 502 with the service's reason; nothing is reported as sent", async () => {
    const shop = await newShop();
    await shop.patch({ email: { provider: "resend", senderAddress: "orders@probe.example" } });
    await shop.secret("email.resendApiKey", "re_test_" + randomBytes(8).toString("hex"));
    failSend = true;
    try {
      const res = await shop.call("/settings-pages/email/test-send");
      assert.equal(res.status, 502);
      assert.match(await res.text(), /domain is not verified/);
    } finally { failSend = false; }
  });

  test("the sixth test in ten minutes is refused with 429, before governance is asked", async () => {
    const shop = await newShop();
    await shop.patch({ email: { senderAddress: "orders@probe.example" } });
    for (let i = 0; i < 5; i++) assert.equal((await shop.call("/settings-pages/email/test-send")).status, 200);
    const sixth = await shop.call("/settings-pages/email/test-send");
    assert.equal(sixth.status, 429);
    const wait = Number(sixth.headers.get("Retry-After"));
    assert.ok(wait > 0 && wait <= 600);
    assert.equal(await actionsRun(shop.orgId, "cm.email.send_test"), 5);
    const other = await newShop();
    await other.patch({ email: { senderAddress: "orders@other.example" } });
    assert.equal((await other.call("/settings-pages/email/test-send")).status, 200, "the limit is per shop");
  });
});

test("agent requests cannot run either check or consume a person's allowance", async () => {
  const shop = await newShop();
  const person = await createKey(fixture.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Probe staff" });
  const agent = await createKey(fixture.db, { orgId: shop.orgId, kind: "agent", onBehalfOf: person.id, display: "Probe agent" });
  await shop.patch({ email: { senderAddress: "orders@probe.example" } });
  for (const [path, action] of [
    ["/settings-pages/email/test-send", "cm.email.send_test"],
    ["/settings-pages/media/test-connection", "cm.media.test_connection"],
  ] as const) {
    assert.equal((await shop.call(path, "POST", {}, agent.key)).status, 403);
    assert.equal(await actionsRun(shop.orgId, action), 0);
    for (let i = 0; i < 5; i++) assert.equal((await shop.call(path)).status, 200);
    assert.equal((await shop.call(path)).status, 429);
  }
});

test("a concurrent burst admits five tests and refused retries leave the next window free", async () => {
  let now = 0;
  const slow: LimiterFactory = (spec) => {
    const local = new FailureLimiter({ ...spec, now: () => now });
    const later = <T>(f: () => T) => new Promise<T>((done) => setImmediate(() => done(f())));
    return {
      consume: (k) => later(() => local.consume(k)),
      retryAfterSeconds: (k) => later(() => local.retryAfterSeconds(k)),
      fail: (k) => later(() => local.fail(k)),
      clear: (k) => later(() => local.clear(k)),
    };
  };
  const networked = adminRoutes(fixture.db, { runtime: runtimeFor(fixture.db, standaloneGovernance(fixture.db), { probes }) }, undefined, slow);
  const shop = await newShop(networked);
  await shop.patch({ email: { senderAddress: "orders@probe.example" } });
  const send = () => shop.call("/settings-pages/email/test-send");
  const answers = await Promise.all(Array.from({ length: 8 }, send));
  assert.equal(answers.filter((r) => r.status === 200).length, 5);
  assert.equal(answers.filter((r) => r.status === 429).length, 3);
  assert.equal(await actionsRun(shop.orgId, "cm.email.send_test"), 5);

  now += 9 * 60_000;
  for (let i = 0; i < 5; i++) {
    const refused = await send();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("Retry-After"), "60");
  }
  now += 60_000;
  for (let i = 0; i < 5; i++) assert.equal((await send()).status, 200);
});

describe("Media: Test connection", () => {
  test("puts a small file with the shop's media settings and deletes it again", async () => {
    const shop = await newShop();
    await shop.patch({ media: { storage: "s3", s3Bucket: "probe-bucket", s3Region: "auto" } });
    const before = stores.length;
    const res = await shop.call("/settings-pages/media/test-connection");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { ok: true, storage: "memory", deleted: true });
    const used = stores.slice(before);
    assert.equal(used.length, 1);
    assert.equal(used[0]!.media.s3Bucket, "probe-bucket", "the probe got the shop's own media settings");
    assert.equal(used[0]!.puts.length, 1);
    assert.ok(used[0]!.puts[0]!.startsWith(shop.orgId), "under the shop's own folder");
    assert.deepEqual(used[0]!.deletes, used[0]!.puts, "the test file is deleted again");
    assert.equal(await actionsRun(shop.orgId, "cm.media.test_connection"), 1);
  });

  test("a storage that cannot delete says the test file stayed, and a failed delete is the storage's answer", async () => {
    const shop = await newShop();
    storage = () => { const m = memoryStorage(); return { kind: "local", put: (i) => m.put(i) }; };
    try {
      const kept = await shop.call("/settings-pages/media/test-connection");
      assert.equal(kept.status, 200);
      assert.deepEqual(await kept.json(), { ok: true, storage: "local", deleted: false });
      storage = () => { const m = memoryStorage(); return { kind: "local", put: (i) => m.put(i), async delete() { throw new Error("AccessDenied: no delete"); } }; };
      const refused = await shop.call("/settings-pages/media/test-connection");
      assert.equal(refused.status, 502);
      assert.match(await refused.text(), /AccessDenied/);
    } finally { storage = () => memoryStorage(); }
  });

  test("a storage that refuses uploads answers 422 with its reason", async () => {
    const shop = await newShop();
    storage = () => ({ kind: "local", async put() { throw new WriteError(503, "Uploads are off: a deployed engine cannot keep files on local disk."); } });
    try {
      const res = await shop.call("/settings-pages/media/test-connection");
      assert.equal(res.status, 422);
      assert.match(await res.text(), /Uploads are off/);
    } finally { storage = () => memoryStorage(); }
  });
});

describe("Clearing a setting (Archway Commerce pages say 'leave empty' for a default)", () => {
  const read = async (shop: Awaited<ReturnType<typeof newShop>>, page: string) =>
    ((await (await shop.call(`/settings-pages/${page}`, "GET")).json()) as { settings: Record<string, string | null> }).settings;

  test("null removes a stored setting and the rest of the same save is kept", async () => {
    const shop = await newShop();
    await shop.patch({ media: { storage: "s3", s3Bucket: "first", s3Endpoint: "https://r2.example.com" } });
    await shop.patch({ media: { s3Endpoint: null, s3Bucket: "second" } });
    const media = await read(shop, "media");
    assert.equal(media["media.s3Endpoint"], null);
    assert.equal(media["media.s3Bucket"], "second");
    assert.equal(media["media.storage"], "s3");
  });

  test("the store's currency and tax mode cannot be cleared, and an empty string is still refused", async () => {
    const shop = await newShop();
    assert.equal((await shop.call("/settings", "PATCH", { commerce: { currency: null } })).status, 400);
    assert.equal((await shop.call("/settings", "PATCH", { urls: { checkoutUrl: "" } })).status, 400);
  });
});
