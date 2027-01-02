import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";
import { productReceiver, run } from "./index.ts";

const domain = "demo.myshopify.com";
const orgId = "00000000-0000-4000-8000-000000000001";
const id = "gid://shopify/Product/42";
const subscriptionGid = "gid://shopify/WebhookSubscription/901";
const token = "example-owner";
const signingSecret = "whsec_demo_test_secret_123456";
const cronSecret = "cron-demo-secret";

type Scenario =
  | "success"
  | "cron-drain"
  | "http-blocked-fails-closed"
  | "http-blocked-skip"
  | "different ID"
  | "duplicate draft"
  | "refused write";

for (const scenario of [
  "success",
  "cron-drain",
  "http-blocked-fails-closed",
  "http-blocked-skip",
  "different ID",
  "duplicate draft",
  "refused write",
] as const satisfies readonly Scenario[]) {
  test(`Admin webhook loop with ${scenario}`, async () => {
    const requests: string[] = [];
    const drafts = new Map<string, { id: string; title: string }>();
    let callbackUrl: string | null = null;
    let unsubscribedId: string | null = null;
    let pendingDelivery: { webhookId: string; eventId: string; product: { id: string; title: string } } | null = null;
    let deliveriesSent = 0;
    let firstBody: string | undefined;
    let failure: unknown;

    async function sendSignedWebhook(targetUrl: string, webhookId: string, eventId: string, product: { id: string; title: string }) {
      const payload = JSON.stringify({ id: 42, admin_graphql_api_id: product.id, title: product.title, status: "draft" });
      const hmac = createHmac("sha256", signingSecret).update(payload, "utf8").digest("base64");
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Topic": "products/create",
          "X-Shopify-Shop-Domain": domain,
          "X-Shopify-API-Version": "2026-10",
          "X-Shopify-Webhook-Id": webhookId,
          "X-Shopify-Event-Id": eventId,
          "X-Shopify-Hmac-Sha256": hmac,
        },
        body: payload,
      });
      assert.equal(response.status, 200);
      deliveriesSent++;
    }

    await using server = createServer(async (req, res) => {
      try {
        if (req.method === "GET" && req.url === "/admin/v1/me") {
          assert.equal(req.headers.authorization, `Bearer ${token}`);
          requests.push("me");
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ orgId }));
          return;
        }
        if (req.method === "GET" && req.url === `/admin/v1/orgs/${orgId}/webhooks/signing-secret`) {
          assert.equal(req.headers.authorization, `Bearer ${token}`);
          requests.push("secret");
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ signingSecret }));
          return;
        }
        if (req.method === "POST" && req.url === "/internal/webhooks/deliver") {
          assert.equal(req.headers.authorization, `Bearer ${cronSecret}`);
          requests.push("cron-deliver");
          if (pendingDelivery && callbackUrl) {
            const job = pendingDelivery;
            pendingDelivery = null;
            await sendSignedWebhook(callbackUrl, job.webhookId, job.eventId, job.product);
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ delivered: 1 }));
          return;
        }

        assert.equal(req.url, "/admin/api/2026-10/graphql.json");
        assert.equal(req.method, "POST");
        assert.equal(req.headers["x-shopify-access-token"], token);
        assert.equal(req.headers["content-type"], "application/json");
        const key = req.headers["idempotency-key"];
        const body = await text(req);
        const { query, variables } = JSON.parse(body);
        const reply = (data: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));

        if (query.startsWith("query Overview")) {
          requests.push("read");
          assert.equal(key, undefined);
          return reply({
            shop: { name: "Demo", myshopifyDomain: domain },
            products: { nodes: [{ id: "gid://shopify/Product/1", title: "Mug" }] },
          });
        }
        if (query.startsWith("mutation Subscribe")) {
          requests.push("subscribe");
          assert.equal(variables.topic, "PRODUCTS_CREATE");
          assert.equal(variables.input.format, "JSON");
          assert.match(variables.input.uri, /^http:\/\/127\.0\.0\.1:\d+\/webhooks\/products-create$/);
          if (scenario === "http-blocked-fails-closed" || scenario === "http-blocked-skip") {
            return reply({
              webhookSubscriptionCreate: {
                webhookSubscription: null,
                userErrors: [{ field: ["webhookSubscription", "uri"], message: "callbackUrl must be an https address", code: "INVALID" }],
              },
            });
          }
          callbackUrl = variables.input.uri;
          return reply({
            webhookSubscriptionCreate: {
              webhookSubscription: { id: subscriptionGid },
              userErrors: [],
            },
          });
        }
        if (query.startsWith("mutation Unsubscribe")) {
          requests.push("unsubscribe");
          assert.equal(variables.id, subscriptionGid);
          unsubscribedId = variables.id;
          return reply({
            webhookSubscriptionDelete: {
              deletedWebhookSubscriptionId: subscriptionGid,
              userErrors: [],
            },
          });
        }
        if (query.startsWith("mutation Draft")) {
          requests.push("write");
          assert.ok(typeof key === "string" && key);
          const title = `Canvas tote ${key}`;
          assert.deepEqual(variables, { product: { title, status: "DRAFT" } });
          if (scenario === "refused write") {
            return reply({ productCreate: { product: null, userErrors: [{ message: "Permission denied" }] } });
          }
          if (!firstBody) {
            firstBody = body;
            const created = { id, title };
            drafts.set(key, created);
            if (callbackUrl) {
              const job = { webhookId: randomUUID(), eventId: randomUUID(), product: created };
              if (scenario === "cron-drain") {
                pendingDelivery = job;
              } else {
                await sendSignedWebhook(callbackUrl, job.webhookId, job.eventId, job.product);
              }
            }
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
        const nodes = [...drafts.values()];
        assert.equal(variables.query, `title:"${nodes[0]!.title}"`);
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
        assert.match(stdout, /Verified live products\/create delivery/);
        assert.match(stdout, /rejected tampered HMAC \(401\)/);
        assert.match(stdout, /deduplicated repeat/);
        assert.ok(stdout.includes(`One draft after two writes ${id}`));
        assert.deepEqual(requests, ["read", "me", "secret", "subscribe", "write", "write", "check", "unsubscribe"]);
        assert.equal(deliveriesSent, 1);
        assert.equal(unsubscribedId, subscriptionGid);
        assert.equal(drafts.size, 1);
      } else if (scenario === "cron-drain") {
        const result = await run(url, token, { cronSecret });
        assert.equal(result.deliveryMode, "live");
        assert.equal(result.duplicateOutcome, "repeat");
        assert.equal(result.delivery?.productId, id);
        assert.equal(result.subscriptionId, subscriptionGid);
        assert.deepEqual(requests, ["read", "me", "secret", "subscribe", "write", "cron-deliver", "write", "check", "unsubscribe"]);
        assert.equal(deliveriesSent, 1);
      } else if (scenario === "http-blocked-fails-closed") {
        await assert.rejects(run(url, token), /ARCHWAY_WEBHOOKS_ALLOW_HTTP=1/);
        assert.deepEqual(requests, ["read", "me", "secret", "subscribe"]);
      } else if (scenario === "http-blocked-skip") {
        const { stdout } = await promisify(execFile)(process.execPath, ["index.ts", "--allow-http-skip"], {
          cwd: import.meta.dirname,
          env: { ARCHWAY_OWNER_KEY: token, ARCHWAY_API_URL: url },
        });
        assert.match(stdout, /SKIPPED live webhook subscription and delivery/);
        assert.ok(stdout.includes(`One draft after two writes ${id}`));
        assert.deepEqual(requests, ["read", "me", "secret", "subscribe", "write", "write", "check"]);
        assert.equal(deliveriesSent, 0);
      } else if (scenario === "refused write") {
        await assert.rejects(run(url, token), /Permission denied/);
        assert.deepEqual(requests, ["read", "me", "secret", "subscribe", "write", "unsubscribe"]);
      } else {
        await assert.rejects(run(url, token), scenario === "different ID" ? /different product/ : /one matching product/);
        assert.equal(unsubscribedId, subscriptionGid);
      }
    } finally {
      if (failure) throw failure;
    }
  });
}

test("verify raw bytes, HMAC, event ID, and routing before accepting a delivery ID", () => {
  const secret = randomUUID();
  const receive = productReceiver(secret, domain, { id, title: "Tote" });
  const raw = Buffer.from(JSON.stringify({ admin_graphql_api_id: id, title: "Tote" }, null, 2));
  const headers = new Headers({
    "X-Shopify-Topic": "products/create",
    "X-Shopify-Shop-Domain": domain,
    "X-Shopify-Webhook-Id": randomUUID(),
    "X-Shopify-Event-Id": randomUUID(),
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
