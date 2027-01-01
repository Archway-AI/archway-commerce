import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { parseArgs } from "node:util";

export type Product = { id: string; title: string };
type Shop = { name: string; myshopifyDomain: string };
type Products = { products: { nodes: Product[] } };
type UserError = { field?: string[] | null; message: string; code?: string | null };
type Created = { productCreate: { product: Product | null; userErrors: UserError[] } };
type Subscribed = { webhookSubscriptionCreate: { webhookSubscription: { id: string } | null; userErrors: UserError[] } };
type Unsubscribed = { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: string | null; userErrors: UserError[] } };
type Answer<T> = { data?: T; errors?: string | { message: string }[] };

export type WebhookDelivery = {
  webhookId: string;
  eventId: string;
  topic: string;
  shopDomain: string;
  productId: string;
  title: string;
  raw: Buffer;
  headers: Record<string, string>;
  outcome: "handled" | "repeat";
};

export type RunOptions = {
  orgId?: string;
  cronSecret?: string;
  webhookSecret?: string;
  callbackHost?: string;
  deliveryTimeoutMs?: number;
  allowSkippedDelivery?: boolean;
};

export type RunResult = {
  product: Product;
  subscriptionId: string | null;
  deliveryMode: "live" | "skipped";
  delivery: WebhookDelivery | null;
  duplicateOutcome: "repeat" | null;
  skipReason: string | null;
};

const MAX_WEBHOOK_BYTES = 1_000_000;
const LOOPBACK_REFUSAL = /https|private|local host|loopback/i;

function verifySignature(secret: string, raw: Buffer, suppliedHeader: string | null | undefined): boolean {
  if (!suppliedHeader) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const supplied = Buffer.from(suppliedHeader, "base64");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function headerValue(headers: Headers | IncomingMessage["headers"], name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_WEBHOOK_BYTES) throw new RangeError("Webhook body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_WEBHOOK_BYTES) throw new RangeError("Webhook body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function productReceiver(secret: string, domain: string, product: Product) {
  const seen = new Set<string>();
  return (headers: Headers, raw: Buffer) => {
    if (!verifySignature(secret, raw, headers.get("X-Shopify-Hmac-Sha256"))) {
      throw new Error("Invalid webhook signature");
    }

    const webhookId = headers.get("X-Shopify-Webhook-Id");
    const eventId = headers.get("X-Shopify-Event-Id");
    if (
      !webhookId
      || !eventId
      || headers.get("X-Shopify-Topic") !== "products/create"
      || headers.get("X-Shopify-Shop-Domain") !== domain
    ) {
      throw new Error("Unexpected webhook headers");
    }

    const event = JSON.parse(raw.toString("utf8")) as { admin_graphql_api_id?: unknown; title?: unknown };
    if (event.admin_graphql_api_id !== product.id || event.title !== product.title) {
      throw new Error("Webhook does not match the new product");
    }
    if (seen.has(webhookId)) return "repeat";
    seen.add(webhookId);
    return "handled";
  };
}

export async function startWebhookReceiver(secret: string, domain: string, callbackHost = "127.0.0.1") {
  const seen = new Set<string>();
  const handled: WebhookDelivery[] = [];
  let duplicates = 0;
  let rejected = 0;
  const waiters: Array<{
    match: (delivery: WebhookDelivery) => boolean;
    resolve: (delivery: WebhookDelivery) => void;
  }> = [];

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      rejected++;
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }

    let raw: Buffer;
    try {
      raw = await readRawBody(req);
    } catch (error) {
      rejected++;
      res.writeHead(error instanceof RangeError ? 413 : 400).end();
      return;
    }

    const hmac = headerValue(req.headers, "x-shopify-hmac-sha256");
    if (!verifySignature(secret, raw, hmac)) {
      rejected++;
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_signature" }));
      return;
    }

    const webhookId = headerValue(req.headers, "x-shopify-webhook-id");
    const eventId = headerValue(req.headers, "x-shopify-event-id");
    const topic = headerValue(req.headers, "x-shopify-topic");
    const shopDomain = headerValue(req.headers, "x-shopify-shop-domain");
    if (!webhookId || !eventId || topic !== "products/create" || shopDomain !== domain) {
      rejected++;
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "unexpected_headers" }));
      return;
    }

    let payload: { admin_graphql_api_id?: unknown; title?: unknown };
    try {
      payload = JSON.parse(raw.toString("utf8")) as { admin_graphql_api_id?: unknown; title?: unknown };
    } catch {
      rejected++;
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_json" }));
      return;
    }

    const productId = typeof payload.admin_graphql_api_id === "string" ? payload.admin_graphql_api_id : "";
    const title = typeof payload.title === "string" ? payload.title : "";
    if (!productId || !title) {
      rejected++;
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "missing_product_fields" }));
      return;
    }

    const outcome: "handled" | "repeat" = seen.has(webhookId) ? "repeat" : "handled";
    if (outcome === "repeat") {
      duplicates++;
    } else {
      seen.add(webhookId);
      const delivery: WebhookDelivery = {
        webhookId,
        eventId,
        topic,
        shopDomain,
        productId,
        title,
        raw,
        headers: {
          "content-type": "application/json",
          "x-shopify-hmac-sha256": hmac!,
          "x-shopify-webhook-id": webhookId,
          "x-shopify-event-id": eventId,
          "x-shopify-topic": topic,
          "x-shopify-shop-domain": shopDomain,
        },
        outcome,
      };
      handled.push(delivery);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.match(delivery)) {
          const [waiter] = waiters.splice(i, 1);
          waiter!.resolve(delivery);
        }
      }
    }

    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ outcome, webhookId, eventId }));
  });

  const bindHost = callbackHost === "127.0.0.1" || callbackHost === "localhost" ? "127.0.0.1" : "0.0.0.0";
  server.listen(0, bindHost);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string", "Webhook receiver failed to bind to a port");
  const url = `http://${callbackHost}:${address.port}/webhooks/products-create`;

  async function waitForProduct(product: Product, timeoutMs: number): Promise<WebhookDelivery> {
    const match = (d: WebhookDelivery) => d.productId === product.id && d.title === product.title;
    const existing = handled.find(match);
    if (existing) return existing;

    return await new Promise<WebhookDelivery>((resolve, reject) => {
      const waiter = {
        match,
        resolve: (delivery: WebhookDelivery) => {
          clearTimeout(timer);
          resolve(delivery);
        },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for products/create delivery for ${product.id}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  async function close(): Promise<void> {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }

  return {
    url,
    waitForProduct,
    handledCount: () => handled.length,
    duplicateCount: () => duplicates,
    rejectedCount: () => rejected,
    close,
  };
}

export async function run(apiUrl: string, token: string, options: RunOptions = {}): Promise<RunResult> {
  const baseUrl = apiUrl.replace(/\/+$/, "");
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? 5_000;

  async function adminGraphql<T>(query: string, variables: object = {}, key?: string): Promise<T> {
    const response = await fetch(new URL("/admin/api/2026-10/graphql.json", baseUrl), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
        ...(key && { "Idempotency-Key": key }),
      },
      body: JSON.stringify({ query, variables }),
    });
    const { data, errors } = await response.json() as Answer<T>;
    const message = typeof errors === "string" ? errors : errors?.map(e => e.message).join(", ");
    if (!response.ok || message || !data) throw new Error(`Admin GraphQL HTTP ${response.status} ${message || "missing data"}`);
    return data;
  }

  async function adminRest<T>(path: string): Promise<{ status: number; body: T }> {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json().catch(() => ({})) as T;
    return { status: response.status, body };
  }

  async function resolveSigningSecret(): Promise<{ secret: string | null; skipReason: string | null }> {
    if (options.webhookSecret) return { secret: options.webhookSecret, skipReason: null };
    let orgId = options.orgId;
    if (!orgId) {
      const me = await adminRest<{ orgId?: string | null; error?: string }>("/admin/v1/me");
      if (me.status !== 200 || !me.body.orgId) {
        throw new Error(`Could not resolve orgId from GET /admin/v1/me (HTTP ${me.status})`);
      }
      orgId = me.body.orgId;
    }
    const secretRes = await adminRest<{ signingSecret?: string; error?: string; code?: string }>(
      `/admin/v1/orgs/${encodeURIComponent(orgId)}/webhooks/signing-secret`,
    );
    if (secretRes.status === 409 && options.allowSkippedDelivery) {
      return { secret: null, skipReason: secretRes.body.error ?? "Webhook signing is not configured on this server" };
    }
    if (secretRes.status !== 200 || !secretRes.body.signingSecret) {
      throw new Error(`GET /admin/v1/orgs/${orgId}/webhooks/signing-secret returned HTTP ${secretRes.status}: ${secretRes.body.error ?? "missing signingSecret"}`);
    }
    return { secret: secretRes.body.signingSecret, skipReason: null };
  }

  const { shop, products } = await adminGraphql<{ shop: Shop } & Products>(`query Overview {
    shop { name myshopifyDomain }
    products(first: 3) { nodes { id title } }
  }`);
  console.log(shop.name, products.nodes.map(p => p.title));

  const key = randomUUID();
  const title = `Canvas tote ${key}`;
  async function createDraft() {
    const { productCreate } = await adminGraphql<Created>(`mutation Draft($product: ProductCreateInput!) {
      productCreate(product: $product) { product { id title } userErrors { message } }
    }`, { product: { title, status: "DRAFT" } }, key);
    const { product, userErrors } = productCreate;
    if (userErrors.length) throw new Error(userErrors.map(e => e.message).join(", "));
    if (!product?.id || product.title !== title) throw new Error("Missing or unexpected draft");
    return product;
  }

  let receiver: Awaited<ReturnType<typeof startWebhookReceiver>> | null = null;
  let subscriptionId: string | null = null;
  let skipReason: string | null = null;

  try {
    const secretLookup = await resolveSigningSecret();
    skipReason = secretLookup.skipReason;

    if (secretLookup.secret) {
      receiver = await startWebhookReceiver(secretLookup.secret, shop.myshopifyDomain, options.callbackHost ?? "127.0.0.1");
      const { webhookSubscriptionCreate } = await adminGraphql<Subscribed>(`mutation Subscribe($topic: WebhookSubscriptionTopic!, $input: WebhookSubscriptionInput!) {
        webhookSubscriptionCreate(topic: $topic, webhookSubscription: $input) {
          webhookSubscription { id }
          userErrors { field message code }
        }
      }`, { topic: "PRODUCTS_CREATE", input: { uri: receiver.url, format: "JSON" } }, `sub-${key}`);

      if (webhookSubscriptionCreate.userErrors.length) {
        const message = webhookSubscriptionCreate.userErrors.map(e => e.message).join(", ");
        if (options.allowSkippedDelivery && LOOPBACK_REFUSAL.test(message)) {
          skipReason = message;
          await receiver.close();
          receiver = null;
        } else {
          throw new Error(
            LOOPBACK_REFUSAL.test(message)
              ? `Webhook subscription refused loopback HTTP callback (${message}). Set ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 on a local dev engine, or pass --allow-http-skip on a remote HTTPS-only host.`
              : `webhookSubscriptionCreate failed: ${message}`,
          );
        }
      } else {
        subscriptionId = webhookSubscriptionCreate.webhookSubscription?.id ?? null;
        if (!subscriptionId) throw new Error("webhookSubscriptionCreate returned no subscription ID");
      }
    }

    const draft = await createDraft();

    let delivery: WebhookDelivery | null = null;
    let duplicateOutcome: "repeat" | null = null;

    if (receiver && subscriptionId) {
      if (options.cronSecret && receiver.handledCount() === 0) {
        const drain = await fetch(`${baseUrl}/internal/webhooks/deliver`, {
          method: "POST",
          redirect: "error",
          headers: { Authorization: `Bearer ${options.cronSecret}` },
        });
        if (!drain.ok) throw new Error(`POST /internal/webhooks/deliver returned HTTP ${drain.status}`);
      }

      delivery = await receiver.waitForProduct(draft, deliveryTimeoutMs);
      assert.equal(delivery.outcome, "handled");
      assert.equal(delivery.topic, "products/create");
      assert.equal(delivery.shopDomain, shop.myshopifyDomain);
      assert.ok(delivery.webhookId, "Missing X-Shopify-Webhook-Id");
      assert.ok(delivery.eventId, "Missing X-Shopify-Event-Id");

      const tamperedRes = await fetch(receiver.url, {
        method: "POST",
        headers: delivery.headers,
        body: new Uint8Array(Buffer.concat([delivery.raw, Buffer.from(" ")])),
      });
      assert.equal(tamperedRes.status, 401, "Expected tampered webhook body to be rejected with HTTP 401");

      const replayRes = await fetch(receiver.url, {
        method: "POST",
        headers: delivery.headers,
        body: new Uint8Array(delivery.raw),
      });
      assert.equal(replayRes.status, 200, "Expected duplicate webhook replay to return HTTP 200");
      const replayBody = await replayRes.json() as { outcome?: string };
      assert.equal(replayBody.outcome, "repeat", "Expected receiver to deduplicate repeat X-Shopify-Webhook-Id");
      duplicateOutcome = "repeat";
      assert.equal(receiver.handledCount(), 1, "Expected exactly one handled delivery");
      assert.equal(receiver.duplicateCount(), 1, "Expected exactly one deduplicated repeat");
      console.log(
        `Verified live ${delivery.topic} delivery (event ${delivery.eventId}, webhook ${delivery.webhookId}), rejected tampered HMAC (401), and deduplicated repeat.`,
      );
    } else {
      console.log(
        `SKIPPED live webhook subscription and delivery: ${skipReason}. Set ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 on a local dev engine to verify real HTTP delivery.`,
      );
    }

    const retry = await createDraft();
    if (retry.id !== draft.id) throw new Error("Retry returned a different product");
    const result = await adminGraphql<Products>(`query Check($query: String!) {
      products(first: 2, query: $query) { nodes { id title } }
    }`, { query: `title:"${title}"` });
    const matches = result.products.nodes;
    if (matches.length !== 1 || matches[0]!.id !== draft.id || matches[0]!.title !== title) {
      throw new Error("Expected one matching product after retry");
    }
    console.log("One draft after two writes", draft.id);

    return {
      product: draft,
      subscriptionId,
      deliveryMode: delivery ? "live" : "skipped",
      delivery,
      duplicateOutcome,
      skipReason,
    };
  } finally {
    if (subscriptionId) {
      try {
        await adminGraphql<Unsubscribed>(`mutation Unsubscribe($id: ID!) {
          webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } }
        }`, { id: subscriptionId }, `unsub-${key}`);
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        console.error(`Warning: failed to delete temporary webhook subscription ${subscriptionId}: ${message}`);
      }
    }
    if (receiver) await receiver.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "allow-http-skip": { type: "boolean", default: false },
    },
  });
  const token = process.env.ARCHWAY_OWNER_KEY || process.env.ARCHWAY_ADMIN_KEY || process.env.ARCHWAY_ADMIN_TOKEN;
  if (!token) throw new Error("Set ARCHWAY_OWNER_KEY to the owner key printed by ./scripts/quickstart.sh");
  await run(process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318", token, {
    orgId: process.env.ARCHWAY_ORG_ID,
    cronSecret: process.env.ARCHWAY_CRON_SECRET || process.env.CRON_SECRET,
    webhookSecret: process.env.ARCHWAY_WEBHOOK_SECRET,
    callbackHost: process.env.ARCHWAY_WEBHOOK_CALLBACK_HOST,
    allowSkippedDelivery: values["allow-http-skip"],
  });
}
