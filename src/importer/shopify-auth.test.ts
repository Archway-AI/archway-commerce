import assert from "node:assert/strict";
import { test } from "node:test";
import { shopifySource } from "./shopify-api.ts";

const domain = "source.myshopify.com";
const credentials = { clientId: "fixture-id", clientSecret: "fixture+secret&=" };
const endpoint = "https://" + domain;
const exchange = endpoint + "/admin/oauth/access_token";
const document = "query ImportName { shop { name } }";
const answer = () => Response.json({ data: { shop: { name: "Fixture store" } } });
const issue = (n: number) => Response.json({ access_token: "fixture-grant-" + n, expires_in: 120 });

test("client credentials are exchanged once per source, then renewed inside the final minute", async () => {
  let now = 1_000;
  let grants = 0;
  const seen: string[] = [];
  const source = shopifySource(" SOURCE.myshopify.com ", credentials, {
    now: () => now,
    async fetcher(url, init) {
      const headers = new Headers(init?.headers);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal instanceof AbortSignal);
      if (url === exchange) {
        assert.equal(headers.has("X-Shopify-Access-Token"), false);
        assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
        assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
          grant_type: "client_credentials", client_id: credentials.clientId, client_secret: credentials.clientSecret,
        });
        return issue(++grants);
      }
      assert.equal(url, endpoint + "/admin/api/2026-10/graphql.json");
      assert.equal(String(init?.body).includes(credentials.clientSecret), false);
      seen.push(headers.get("X-Shopify-Access-Token")!);
      return answer();
    },
  });
  const query = () => source.query(document, {});
  assert.equal(grants, 0);
  await Promise.all([query(), query()]);
  now += 60_000;
  await query();
  now++;
  await Promise.all([query(), query()]);
  assert.deepEqual(seen, ["fixture-grant-1", "fixture-grant-1", "fixture-grant-1", "fixture-grant-2", "fixture-grant-2"]);
  assert.equal(grants, 2);
});

test("a rejected grant renews once even for overlapping reads, a static token never retries", async () => {
  for (const kind of ["valid-second", "denied", "static"] as const) {
    let grants = 0;
    let reads = 0;
    const source = shopifySource(domain, kind === "static" ? "fixture-static" : credentials, {
      async fetcher(url, init) {
        if (url === exchange) return issue(++grants);
        reads++;
        const token = new Headers(init?.headers).get("X-Shopify-Access-Token");
        return kind === "valid-second" && token === "fixture-grant-2" ? answer() : new Response(token, { status: 401 });
      },
    });
    if (kind === "valid-second") {
      await Promise.all([source.query(document, {}), source.query(document, {})]);
      assert.deepEqual({ grants, reads }, { grants: 2, reads: 4 });
    } else {
      await assert.rejects(source.query(document, {}), { message: "Shopify rejected the Admin token" });
      assert.deepEqual({ grants, reads }, kind === "static" ? { grants: 0, reads: 1 } : { grants: 2, reads: 2 });
    }
  }
});

test("the exchange refuses invalid hosts and never includes provider details in errors", async () => {
  let count = 0;
  for (const host of ["shop.example", "shop.myshopify.com:443", "shop.myshopify.com/path", "a.b.myshopify.com"]) {
    assert.throws(() => shopifySource(host, credentials, { async fetcher() { count++; return answer(); } }), /hostname/);
  }
  assert.equal(count, 0);
  assert.throws(() => shopifySource(domain, { ...credentials, clientSecret: "" }), /credentials/);
  for (const failure of [
    () => Promise.reject(new Error(credentials.clientSecret)),
    async () => new Response(credentials.clientSecret, { status: 403 }),
    async () => Response.json({ access_token: credentials.clientSecret, expires_in: 0 }),
    async () => Response.json({ access_token: "", expires_in: 86399 }),
    async () => new Response("fixture-grant-1"),
  ]) {
    const source = shopifySource(domain, credentials, { fetcher: failure });
    await assert.rejects(source.query(document, {}), { message: "Could not authorize the Shopify import" });
  }
});
