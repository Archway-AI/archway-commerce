import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";
import { productReceiver, run } from "./index.ts";

const domain = "demo.myshopify.com";
const id = "gid://shopify/Product/42";
const token = "example-owner";

for (const scenario of ["success", "different ID", "duplicate draft", "refused write"]) {
  test(`Admin loop with ${scenario}`, async () => {
    const requests: string[] = [];
    const drafts = new Map<string, { id: string; title: string }>();
    let firstBody: string | undefined;
    let failure: unknown;
    await using server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/admin/api/2026-10/graphql.json");
        assert.equal(req.method, "POST");
        assert.equal(req.headers["x-shopify-access-token"], token);
        assert.equal(req.headers["content-type"], "application/json");
        const key = req.headers["idempotency-key"];
        const body = await text(req);
        const { query, variables } = JSON.parse(body);
        const reply = (data: object) => res.end(JSON.stringify({ data }));
        if (query.startsWith("query Overview")) {
          requests.push("read");
          assert.equal(key, undefined);
          assert.match(query, /shop { name myshopifyDomain }/);
          assert.match(query, /products\(first: 3\) { nodes { id title } }/);
          return reply({ shop: { name: "Demo", myshopifyDomain: domain }, products: { nodes: [{ id: "gid://shopify/Product/1", title: "Mug" }] } });
        }
        if (query.startsWith("mutation Draft")) {
          requests.push("write");
          assert.match(query, /productCreate\(product: \$product\)/);
          assert.ok(typeof key === "string" && key);
          const title = `Canvas tote ${key}`;
          assert.deepEqual(variables, { product: { title, status: "DRAFT" } });
          if (scenario === "refused write") return reply({ productCreate: { product: null, userErrors: [{ message: "Permission denied" }] } });
          if (!firstBody) {
            firstBody = body;
            drafts.set(key, { id, title });
          } else {
            assert.equal(body, firstBody);
            assert.ok(drafts.has(key));
            if (scenario === "different ID") return reply({ productCreate: { product: { id: "gid://shopify/Product/43", title }, userErrors: [] } });
            if (scenario === "duplicate draft") drafts.set("duplicate", { id: "gid://shopify/Product/43", title });
          }
          return reply({ productCreate: { product: drafts.get(key), userErrors: [] } });
        }
        requests.push("check");
        assert.equal(key, undefined);
        assert.match(query, /products\(first: 2, query: \$query\)/);
        const nodes = [...drafts.values()];
        assert.equal(variables.query, `title:"${nodes[0].title}"`);
        return reply({ products: { nodes } });
      } catch (error) {
        failure = error;
        res.writeHead(500).end("{}");
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      if (scenario === "success") {
        const { stdout } = await promisify(execFile)(process.execPath, ["index.ts"], {
          cwd: import.meta.dirname,
          env: { ARCHWAY_OWNER_KEY: token, ARCHWAY_API_URL: url },
        });
        assert.match(stdout, /Demo.*Mug/);
        assert.match(stdout, /fixture handled once/);
        assert.ok(stdout.includes(`One draft after two writes ${id}`));
        assert.deepEqual(requests, ["read", "write", "write", "check"]);
        assert.equal(drafts.size, 1);
      } else if (scenario === "refused write") {
        await assert.rejects(run(url, token), /Permission denied/);
        assert.deepEqual(requests, ["read", "write"]);
      } else {
        await assert.rejects(run(url, token), scenario === "different ID" ? /different product/ : /one matching product/);
      }
    } finally {
      if (failure) throw failure;
    }
  });
}

test("verify raw bytes and routing before accepting a delivery ID", () => {
  const secret = randomUUID();
  const receive = productReceiver(secret, domain, { id, title: "Tote" });
  const raw = Buffer.from(JSON.stringify({ admin_graphql_api_id: id, title: "Tote" }, null, 2));
  const headers = new Headers({
    "X-Shopify-Topic": "products/create",
    "X-Shopify-Shop-Domain": domain,
    "X-Shopify-Webhook-Id": randomUUID(),
    "X-Shopify-Hmac-Sha256": createHmac("sha256", secret).update(raw).digest("base64"),
  });
  for (const name of headers.keys()) {
    const missing = new Headers(headers);
    missing.delete(name);
    assert.throws(() => receive(missing, raw), /signature|headers/);
  }
  for (const [name, value] of [["X-Shopify-Topic", "products/update"], ["X-Shopify-Shop-Domain", "other.myshopify.com"]]) {
    const wrong = new Headers(headers);
    wrong.set(name, value);
    assert.throws(() => receive(wrong, raw), /headers/);
  }
  assert.throws(() => receive(headers, Buffer.from(raw.toString() + " ")), /signature/);
  const other = productReceiver(secret, domain, { id: "gid://shopify/Product/7", title: "Tote" });
  assert.throws(() => other(headers, raw), /does not match/);
  assert.equal(receive(headers, raw), "handled");
  assert.equal(receive(headers, raw), "repeat");
});
