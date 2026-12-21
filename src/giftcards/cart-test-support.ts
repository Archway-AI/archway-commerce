import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before } from "node:test";
import { eq } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { codeHash, issueGiftCard } from "./store.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

export const ADMIN_KEY = testKey("gift-card-cart-tests");

export const GIFT_CARD_IN_TEXT = /[A-Z0-9]{4}(-[A-Z0-9]{4}){3}/;

export function responseWithoutUuids(body: unknown) {
  return JSON.stringify(body).replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g, "<uuid>");
}

type Client = { clientIp: string; server: { buyerIp: string | null } | null };

export function cartFixture(client: () => Client = () => ({ clientIp: "192.0.2.1", server: null })) {
  let counter = 0;
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let stripe: FakeStripe;
  let token = "";

  const MONEY = "{ amount currencyCode }";
  const CART = `id checkoutUrl cost { subtotalAmount ${MONEY} totalAmount ${MONEY} }
    appliedGiftCards { id lastCharacters amountUsed ${MONEY} amountUsedV2 ${MONEY} presentmentAmountUsed ${MONEY} balance ${MONEY} balanceV2 ${MONEY} }`;
  const PAYLOAD = `cart { ${CART} } userErrors { code field message } warnings { code message target }`;
  const call = async (query: string, variables: Record<string, unknown> = {}) => {
    const { server, clientIp } = client();
    const res = await app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", ...(server
      ? { "shopify-storefront-private-token": token, ...(server.buyerIp ? { "shopify-storefront-buyer-ip": server.buyerIp } : {}) }
      : { "x-shopify-storefront-access-token": token }) }, body: JSON.stringify({ query, variables }) }, { incoming: { socket: { remoteAddress: clientIp } } });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const create = async (input: Record<string, unknown>) => (await call(`mutation($input: CartInput!) { cartCreate(input: $input) { ${PAYLOAD} } }`, { input })).cartCreate;

  /** A card of `minor` in the shop's currency, with the code given (any spelling). */
  const card = (minor: number, code: string) => withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
    initialMinor: minor, currency: "CAD", codeSha256: codeHash(code.replace(/[\s-]/g, "").toUpperCase()), lastCharacters: code.replace(/[\s-]/g, "").toUpperCase().slice(-4), expiresAt: null, note: null,
  }, "test", randomUUIDv7())).then((r) => r.card);
  const line = (variant: { gid: string }, quantity = 1) => ({ merchandiseId: variant.gid, quantity });

  before(async () => { t = await testDatabase("r_cart"); });
  after(async () => { await t.drop(); });

  const setup = async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    await seedKey(t.db, shop.orgId, ADMIN_KEY);
    token = `storefront-token-for-gift-card-tests-${++counter}`;
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), opsDepsFromEnv({}, t.db));
    return { t, shop, app, stripe, token };
  };

  return { setup, MONEY, CART, PAYLOAD, call, create, card, line };
}
