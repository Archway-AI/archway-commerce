import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { customPixels, outbox } from "../db/schema.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { buildExecutors } from "../governance/executors.ts";
import { pixelFrame } from "../pixels/custom.ts";
import { listPixels, servablePixel } from "../pixels/store.ts";

const create = `mutation($settings: JSON!) {
  result: webPixelCreate(webPixel: {settings: $settings}) { webPixel { id settings } userErrors { code field message } }
}`;
const read = `query($id: ID!) {
  webPixel(id: $id) { id settings }
  node(id: $id) { ... on WebPixel { id settings } }
}`;
const change = `mutation($id: ID!, $settings: JSON!) {
  result: webPixelUpdate(id: $id, webPixel: {settings: $settings}) { webPixel { id settings } userErrors { code field message } }
}`;
const remove = `mutation($id: ID!) {
  result: webPixelDelete(id: $id) { deletedWebPixelId userErrors { code field message } }
}`;

async function call(w: OrderWorld, token: string, query: string, variables: Json = {}, key = randomUUID()) {
  const response = await w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ query, variables }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Json;
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}

async function install(w: OrderWorld, scopes = ["write_pixels", "read_customer_events"], extension = true) {
  const orgId = w.shop.orgId;
  return withTx(w.db, async tx => {
    const id = randomUUID();
    const app = await createApp(tx, orgId, { title: "Pixel " + id, kind: "custom", scopes }, "test");
    const result = await installApp(tx, orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false });
    if (extension) await tx.insert(customPixels).values({
      orgId, id, name: "Source " + id, appId: app.id, code: "analytics.subscribe('checkout_completed', () => { self.recorded = settings; });",
    });
    return { token: result.token!.token, id, appId: app.id, installationId: result.installation.id };
  });
}

test("a web pixel is bound once under concurrent requests and only its app can read, replace or delete settings", async t => {
  const w = await orderWorld("apppixel");
  t.after(() => w.done());
  const orgId = w.shop.orgId;
  const { token, id: source } = await install(w);
  const sibling = await install(w);
  const settings = { accountID: "merchant-789", nested: [true, 4] };
  const key = randomUUID();
  const submit = () => call(w, token, create, { settings: JSON.stringify(settings) }, key);
  const race = await Promise.all([submit(), submit()]);
  const first = await submit();
  assert.deepEqual(first.result.userErrors, []);
  assert.ok(race.some(r => r.result.webPixel?.id === first.result.webPixel.id));
  for (const r of race) {
    if (r.result.webPixel) assert.deepEqual(r, first);
    else assert.match(r.result.userErrors[0].message, /already being run/);
  }
  const { id } = first.result.webPixel;
  assert.deepEqual(first.result.webPixel.settings, settings);
  const events = await w.db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "shop/update")));
  assert.equal(events.filter(e => (e.payload as Json).customPixel?.id === source).length, 1);
  assert.doesNotMatch(JSON.stringify(events), /merchant-789/);
  assert.doesNotMatch(JSON.stringify(await listPixels(w.db, orgId)), /merchant-789/);
  assert.equal(await servablePixel(w.db, orgId, source), null);
  assert.deepEqual(await call(w, token, read, { id }), { webPixel: { id, settings }, node: { id, settings } });
  assert.deepEqual(await call(w, token, "{ webPixel { id } }"), { webPixel: { id } });
  for (const other of [sibling.token, ADMIN_TOKEN]) {
    assert.deepEqual(await call(w, other, read, { id }), { webPixel: null, node: null });
    assert.equal((await call(w, other, remove, { id })).result.userErrors.length, 1);
  }
  assert.equal((await call(w, token, create, { settings })).result.userErrors[0].code, "TAKEN");
  assert.equal((await call(w, token, create, { settings: {} }, key)).result.userErrors[0].code, "TAKEN");
  assert.equal((await call(w, sibling.token, change, { id, settings })).result.userErrors[0].code, "NOT_FOUND");

  await w.ok("POST", `/custom-pixels/${source}/connect`, { expectedVersion: 2 });
  const replacement = { value: "</script><script>unsafe()</script><!--", path: "a\\b\"c" };
  const updated = await call(w, token, change, { id, settings: replacement });
  assert.deepEqual(updated.result, { webPixel: { id, settings: replacement }, userErrors: [] });
  const pixel = await servablePixel(w.db, orgId, source);
  assert.ok(pixel);
  const runtime = readFileSync(new URL("../checkout/assets/pixel-runtime.js", import.meta.url), "utf8");
  const { html, csp } = pixelFrame(pixel, runtime);
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), m => m[1]);
  assert.equal(scripts.length, 2);
  assert.ok(csp.includes(createHash("sha256").update(scripts[1]).digest("base64")));
  const parent = { postMessage() {} };
  const port = { postMessage() {}, onmessage: (_: Json) => {} };
  const self: Json = {};
  const origin = "https://checkout.example";
  let receive!: (event: Json) => void;
  runInNewContext(scripts.join("\n"), {
    self, parent, URL, location: { href: origin },
    addEventListener(name: string, fn: typeof receive) { if (name === "message") receive = fn; },
  }, { timeout: 500 });
  receive({ source: parent, origin, ports: [port], data: { type: "archway:pixel:init", init: {} } });
  port.onmessage({ data: { type: "event", event: { name: "checkout_started" } } });
  assert.equal(self.recorded, undefined);
  port.onmessage({ data: { type: "event", event: { name: "checkout_completed" } } });
  assert.deepEqual(JSON.parse(JSON.stringify(self.recorded)), replacement);
  const deleteKey = randomUUID();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await call(w, token, remove, { id }, deleteKey)).result, { deletedWebPixelId: id, userErrors: [] });
  }
  assert.equal(await servablePixel(w.db, orgId, source), null);
  assert.equal((await call(w, token, read, { id })).webPixel, null);
  const next = await call(w, token, create, { settings });
  assert.notEqual(next.result.webPixel.id, id);
  assert.equal((await call(w, token, remove, { id })).result.userErrors[0].code, "NOT_FOUND");
  assert.equal(await servablePixel(w.db, orgId, source), null);
});

test("a second extension preserves the bound pixel and a withdrawn grant stops delivery and delayed writes", async t => {
  const w = await orderWorld("pixelupgrade");
  t.after(() => w.done());
  const orgId = w.shop.orgId;
  const { token, id: source, appId, installationId } = await install(w);
  const settings = { accountID: "first" };
  const { id } = (await call(w, token, create, { settings })).result.webPixel;
  await w.ok("POST", `/custom-pixels/${source}/connect`, { expectedVersion: 2 });
  await w.db.insert(customPixels).values({ orgId, id: randomUUID(), appId, name: "Unconfigured", code: "void 0;" });
  assert.deepEqual((await call(w, token, read, { id })).webPixel, { id, settings });
  assert.deepEqual((await call(w, token, change, { id, settings })).result.userErrors, []);
  assert.ok(await servablePixel(w.db, orgId, source));
  await withTx(w.db, tx => installApp(tx, orgId, appId, ["write_pixels"], { display: "test", keyId: null }, { merge: false }));
  assert.equal(await servablePixel(w.db, orgId, source), null);
  const execute = buildExecutors({})["cm.web_pixel.configure"]!;
  await assert.rejects(execute({ db: w.db, orgId, requestId: randomUUID(), requester: {
    orgId, role: "staff", kind: "agent", id: installationId, display: "Pixel app",
    app: { appId, installationId, title: "Pixel", clientId: "test" },
  } }, { id: source, appId, webPixelId: id.split("/").at(-1), expectedVersion: 4, operation: "update", settings: {} }), /grant/);
  assert.deepEqual((await call(w, token, remove, { id })).result, { deletedWebPixelId: id, userErrors: [] });
  await withTx(w.db, tx => installApp(tx, orgId, appId, ["write_pixels", "read_customer_events"], { display: "test", keyId: null }, { merge: false }));
  assert.equal((await call(w, token, create, { settings })).result.userErrors[0].code, "NO_EXTENSION");
});

test("web pixels require an installed extension, a customer event grant and a bounded public object", async t => {
  const w = await orderWorld("apppixelgrant");
  t.after(() => w.done());
  const { token } = await install(w);
  const restricted = await install(w, ["write_pixels"]);
  const missing = await install(w, undefined, false);
  assert.equal((await call(w, missing.token, create, { settings: {} })).result.userErrors[0].code, "NO_EXTENSION");
  assert.equal((await call(w, restricted.token, create, { settings: {} })).result.userErrors[0].code, "GOVERNANCE_DENIED");
  for (const settings of ["broken", [], { value: "x".repeat(16385) }, '{"__proto__":"value"}']) {
    const error = (await call(w, token, create, { settings })).result.userErrors[0];
    assert.equal(error.code, "INVALID_SETTINGS");
    assert.deepEqual(error.field, ["webPixel", "settings"]);
  }
  assert.equal((await call(w, token, "{ webPixel { id } }")).webPixel, null);
});
