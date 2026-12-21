// A shop, a fake Stripe and the real app for the agent checkout tests (UCP and ACP). Not imported by production code.
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { shops } from "../db/schema.ts";
import { customerDepsFromEnv } from "../customer/config.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import type { CheckoutDeps } from "./config.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

export type Json = Record<string, any>;

/** The secret order-status links are signed with (at least 32 characters). */
export const STATUS_SECRET = "agent-harness-status-link-secret-0123456789";

export const UCP_PROFILE = "https://shopping-agent.example/ucp/profile.json";
export const ACP_PROFILE = "https://chatgpt-agent.example/acp/profile.json";
export const UCP_ADDRESS = {
  id: "dest_1", type: "shipping_address", first_name: "Ada", last_name: "Lovelace", street_address: "1 Main St",
  address_locality: "Toronto", address_region: "ON", postal_code: "M5V 1A1", address_country: "CA",
};
export const ACP_ADDRESS = { name: "Ada Lovelace", line_one: "1 Main St", city: "Toronto", state: "ON", country: "CA", postal_code: "M5V 1A1" };

export async function agentHarness(tag: string, opts: { taxMode?: "none" | "stripe_tax"; token?: string; deps?: Partial<CheckoutDeps> } = {}) {
  const t = await testDatabase(tag);
  const shop: Shop = await seedShop(t.db, { stockA: 40, flatShippingMinor: 500n });
  const token = opts.token ?? `${tag}-storefront-token`;
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex"), ...(opts.taxMode ? { taxMode: opts.taxMode } : {}) }).where(eq(shops.orgId, shop.orgId));
  const stripe = new FakeStripe();
  const email = emailDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: STATUS_SECRET });
  const app = await createApp(t.db, fakeDeps(stripe, { statusLinkSecret: STATUS_SECRET, ...opts.deps }), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email, customer: customerDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: STATUS_SECRET }, email) });

  let rpcId = 0;
  const ucp = async (tool: string, args: Json, o: { idempotencyKey?: string } = {}) => {
    const res = await app.request("/api/ucp/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({
        jsonrpc: "2.0", id: ++rpcId, method: "tools/call",
        params: { name: tool, arguments: { meta: { "ucp-agent": { profile: UCP_PROFILE }, ...(o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {}) }, ...args } },
      }),
    });
    const json = (await res.json()) as Json;
    return { status: res.status, json, out: json.result?.structuredContent as Json };
  };
  let keySeq = 0;
  const acp = async (method: "GET" | "POST", path: string, body?: unknown, o: { idempotencyKey?: string; token?: string } = {}) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${o.token ?? token}`, "API-Version": "2026-04-17", "ACP-Agent-Profile": ACP_PROFILE };
    if (method === "POST") { headers["Content-Type"] = "application/json"; headers["Idempotency-Key"] = o.idempotencyKey ?? `acp-${tag}-${++keySeq}`; }
    const res = await app.request(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
  };

  const ucpCreate = (extra: Json = {}, qty = 1) => ucp("create_checkout", {
    checkout: {
      line_items: [{ item: { id: shop.A.gid }, quantity: qty }],
      buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace" },
      fulfillment: { methods: [{ type: "shipping", destinations: [UCP_ADDRESS], selected_destination_id: "dest_1" }] },
      ...extra,
    },
  });
  const ucpComplete = (id: string, key: string, tokenValue = "spt_test_1", instrument: Json = {}) => ucp("complete_checkout", {
    id,
    checkout: { payment: { instruments: [{ id: "i1", handler_id: "stripe_payments", type: "card", selected: true, credential: { type: "stripe_payment_token", token: tokenValue }, ...instrument }] } },
  }, { idempotencyKey: key });
  const acpCreate = (extra: Json = {}, qty = 1) => acp("POST", "/api/acp/checkout_sessions", {
    line_items: [{ id: shop.A.gid, quantity: qty }],
    buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace" },
    fulfillment_details: { name: "Ada Lovelace", address: ACP_ADDRESS },
    ...extra,
  });
  const acpComplete = (id: string, tokenValue: string, key?: string) => acp("POST", `/api/acp/checkout_sessions/${id}/complete`, {
    payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: tokenValue } } },
  }, { idempotencyKey: key });

  return { t, shop, stripe, app, token, ucp, acp, ucpCreate, ucpComplete, acpCreate, acpComplete, async close() { await t.drop(); } };
}
