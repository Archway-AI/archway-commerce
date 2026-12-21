import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { mockShop, type MockShop } from "../content/test-support.ts";
import { createShopApp } from "../server.ts";

const token = "prototype-not-a-secret";
const categories = { analytics: false, marketing: false, preferences: true, sale_of_data: false };
const record = () => ({
  schema: "archway.consent_record.v1", request_id: randomUUID(), occurred_at: new Date().toISOString(),
  shop: "shop.test", tenant: "demo", client_id: "client-42", customer_id: "customer-1",
  action: "custom", source: "banner", categories, choice: categories, consent_scope: "denied",
  region: "US-CA", region_rule: "US", consent_model: "opt-out", policy_revision: "2026-10",
  gpc: false, library: { name: "@archwayai/cmp", version: "1.0.0" },
});

describe("consent records", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("consent"); });
  after(async () => { await shop.dropAll(); });
  const post = (body: unknown, headers: Record<string, string> = {}) => shop.app.request("/api/consent", {
    method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  test("withdrawal and retries expire collector cookies and the legacy ID until reconsent", async () => {
    const timestamp = new Date().toISOString();
    const collected = await shop.app.request("https://localhost/api/collect", {
      method: "POST", body: JSON.stringify({
        token, sentAt: timestamp, consent: { analytics: true },
        events: [{ event_id: randomUUID(), name: "page_viewed", timestamp, clientId: "client-42" }],
      }),
    });
    assert.equal(collected.status, 202);
    const issued = collected.headers.getSetCookie();
    const attrs = "Path=/; Max-Age=31536000; SameSite=Lax; Secure";
    assert.deepEqual(issued, [`_archway_cid=client-42; ${attrs}`, `_archway_cid_server=1; ${attrs}`]);
    const cookie = issued.map(line => line.split(";")[0]).join("; ") + "; archway_cid=legacy";
    const withdrawal = { ...record(), action: "withdraw" };
    const expired = ["_archway_cid", "_archway_cid_server", "archway_cid"]
      .map(name => `${name}=; Path=/; Max-Age=0; SameSite=Lax; Secure`);
    const response = await shop.app.request("https://localhost/api/consent", {
      method: "POST", headers: { cookie }, body: JSON.stringify(withdrawal),
    });
    assert.equal(response.status, 202);
    assert.deepEqual(response.headers.getSetCookie(), expired);
    const retry = await post(withdrawal, { cookie, "x-forwarded-proto": "HTTPS , http" });
    assert.equal(retry.status, 202);
    assert.deepEqual(await retry.json(), { accepted: 0, duplicate: 1 });
    assert.deepEqual(retry.headers.getSetCookie(), expired);

    const all = { analytics: true, marketing: true, preferences: true, sale_of_data: true };
    const accepted = await post({ ...record(), action: "accept_all", categories: all, choice: all, consent_scope: "marketing" });
    assert.equal(accepted.status, 202);
    assert.deepEqual(accepted.headers.getSetCookie(), []);
  });

  test("analytics denial clears IDs regardless of action and uses the first forwarded protocol", async () => {
    for (const action of ["reject_all", "custom", "gpc"]) {
      const response = await post({ ...record(), action }, { "x-forwarded-proto": "http, https" });
      assert.equal(response.status, 202);
      assert.deepEqual(response.headers.getSetCookie(), ["_archway_cid", "_archway_cid_server", "archway_cid"]
        .map(name => `${name}=; Path=/; Max-Age=0; SameSite=Lax`));
    }
  });

  test("a tokenless beacon logs a denied choice once, without network identifiers", async () => {
    const body = record();
    const first = await post(body, { "user-agent": "private-agent", "x-forwarded-for": "192.0.2.22" });
    assert.equal(first.status, 202);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.deepEqual(await first.json(), { accepted: 1, duplicate: 0 });
    const retry = await post({ ...body, action: "withdraw", token });
    assert.equal(retry.status, 202);
    assert.deepEqual(await retry.json(), { accepted: 0, duplicate: 1 });
    const { rows } = await shop.pool.query("select * from base.cm__consent_records where org_id=$1 and request_id=$2", [shop.orgId, body.request_id]);
    assert.equal(rows.length, 1);
    const { org_id, id, received_at, occurred_at, ...stored } = rows[0];
    assert.ok(org_id && id && received_at);
    assert.deepEqual({ ...stored, occurred_at: occurred_at.toISOString() }, body);
    for (const sql of ["update base.cm__consent_records set action='load'", "delete from base.cm__consent_records"]) {
      await assert.rejects(shop.pool.query(sql), /append_only/);
    }
  });

  test("both credential headers take precedence, and invalid credentials never fall back to the deployment", async () => {
    for (const header of ["X-Shopify-Storefront-Access-Token", "Shopify-Storefront-Private-Token"]) {
      assert.equal((await post({ ...record(), choice: null, token: "wrong" }, { [header]: token, "content-type": "application/json" })).status, 202);
      assert.equal((await post({ ...record(), token }, { [header]: "wrong" })).status, 401);
    }
    for (const bad of ["wrong", "", null, 5]) assert.equal((await post({ ...record(), token: bad })).status, 401);
  });

  test("only a verified storefront host selects a shop without a token in production", async () => {
    await shop.pool.query("insert into base.cm__domains (org_id, host, verified) values ($1, 'cmp.shop.test', true), ($1, 'pending.shop.test', false)", [shop.orgId]);
    const app = await createShopApp(shop.db);
    const beacon = (host: string) => app.request(`https://${host}/api/consent`, { method: "POST", body: JSON.stringify(record()) });
    assert.equal((await beacon("cmp.shop.test")).status, 202);
    assert.equal((await beacon("pending.shop.test")).status, 404);
  });

  test("the production dispatcher bounds the routing read and resolves a body token", async () => {
    const app = await createShopApp(shop.db);
    const send = (body: string) => app.request("/api/consent", { method: "POST", body });
    assert.equal((await send(JSON.stringify({ ...record(), token }))).status, 202);
    assert.equal((await send("x".repeat(32769))).status, 413);
  });

  test("library fields accept one through 64 characters", async () => {
    const library = { name: "a", version: "v".repeat(64) };
    assert.equal((await post({ ...record(), library })).status, 202);
  });

  test("invalid records and oversized bodies leave no audit row", async () => {
    const body = record();
    const invalid = [
      { schema: "v2" }, { request_id: "abc" }, { occurred_at: "today" }, { occurred_at: "2026-02-30T12:00:00Z" },
      { occurred_at: new Date(Date.now() + 600000).toISOString() }, { occurred_at: new Date(0).toISOString() },
      { shop: "s".repeat(256) }, { tenant: {} }, { client_id: 12 }, { customer_id: "a".repeat(129) },
      { action: "allow" }, { source: "other" }, { categories: { ...categories, email: "hidden" } }, { categories: { analytics: true } },
      { choice: { ...categories, preferences: 1 } }, { consent_scope: "" }, { region: "r".repeat(17) }, { region_rule: null },
      { consent_model: "implicit" }, { policy_revision: "v".repeat(65) }, { gpc: "true" }, { library: { name: "cmp" } },
      ...["name", "version"].flatMap(key => ["", "x".repeat(65)].map(value => ({ library: { ...body.library, [key]: value } }))),
      { library: { ...body.library, ip: "192.0.2.22" } },
    ];
    for (const patch of invalid) {
      const response = await post({ ...body, ...patch });
      assert.equal(response.status, 400, JSON.stringify(patch));
      assert.deepEqual(response.headers.getSetCookie(), []);
    }
    assert.equal((await post("{")).status, 400);
    assert.equal((await post("x".repeat(32769))).status, 413);
    assert.equal((await shop.pool.query("select id from base.cm__consent_records where request_id=$1", [body.request_id])).rowCount, 0);
  });
});
