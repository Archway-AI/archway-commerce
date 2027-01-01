import { randomBytes, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import type pg from "pg";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { assertRestricted, grantAppRole, restrictedConnection, restrictedTestDatabase, type AdminDb, type AppDb } from "../db/rls-test-support.ts";
import * as cm from "../db/schema.ts";
import { opsHealth } from "../ops/health.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { paymentGatewayRegistry, type AdyenShopConfig } from "../shop/payments.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { adyenGateway } from "./adyen-adapter.ts";
import { withExperimentalEnv } from "./experimental.ts";
import { FakeAdyen } from "./fake-adyen.ts";
import type { Route } from "./port.ts";

export type SharedRestrictedDb = { admin: AdminDb; app: AppDb; role: string; close: () => Promise<void> };

export async function openSharedRestrictedDb(tag: string, max = 8): Promise<SharedRestrictedDb> {
  const admin = await testDatabase(tag);
  const role = `commerce_rls_app_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(32).toString("hex");
  const app = restrictedConnection(admin.url, role, password, max);
  let created = false;
  try {
    try {
      await admin.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
      created = true;
    } catch (error) {
      throw new Error(`Could not create the RLS test login (SQLSTATE ${(error as pg.DatabaseError).code})`);
    }
    await grantAppRole(admin.pool, role);
    await assertRestricted(app.pool, role);
  } catch (error) {
    try {
      await app.pool.end();
      if (created) await admin.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`);
    } finally {
      await admin.drop();
    }
    throw error;
  }
  return {
    admin,
    app,
    role,
    async close() {
      try {
        await app.pool.end();
        await admin.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`);
      } finally {
        await admin.drop();
      }
    },
  };
}

let activeSharedProvider: (() => Promise<SharedRestrictedDb>) | undefined;

export function useSharedAdyenDb(tag: string, max = 8): () => Promise<void> {
  let opened: Promise<SharedRestrictedDb> | undefined;
  const previous = activeSharedProvider;
  activeSharedProvider = () => (opened ??= openSharedRestrictedDb(tag, max));
  return async () => {
    activeSharedProvider = previous;
    if (opened) {
      const db = await opened.catch(() => undefined);
      await db?.close();
    }
  };
}

export async function world(t: TestContext, opts: { merchantCurrency?: string } = {}) {
  const { admin, app: { db } } = activeSharedProvider
    ? await activeSharedProvider()
    : await restrictedTestDatabase(t, "p3b", { max: 8 });
  const shop = await seedShop(admin.db);
  const { orgId } = shop;
  const fake = await new FakeAdyen().start();
  t.after(() => fake.stop());
  const account = await withOrg(orgId, () => registerPaymentAccount(admin.db, orgId, { paymentProvider: "adyen", merchantRef: `company-${randomUUID()}`, live: false, accepting: true }));
  const merchant = await withOrg(orgId, () => registerMerchantAccount(admin.db, orgId, { providerAccountId: account.id, externalRef: fake.merchantAccount, currency: opts.merchantCurrency ?? "EUR" }));
  const route: Route = Object.freeze({ orgId, paymentProvider: "adyen", accountId: account.id, merchantAccountId: merchant.id, live: false });
  const config: AdyenShopConfig = { merchantAccount: fake.merchantAccount, clientKey: "test_CLIENTKEYZQ6abc", apiKey: fake.apiKey, hmacKey: fake.hmacKeyHex, live: false };
  const gateway = adyenGateway(db, route, { apiKey: fake.apiKey, merchantAccount: fake.merchantAccount, environment: "test" }, { testEndpoint: fake.endpoint, singlePartialCapture: true });
  const deps = fakeDeps(new FakeStripe(), { adyen: () => config, registry: (o) => paymentGatewayRegistry(o, [gateway]) });
  const app = testApp(db, deps);
  const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
  const deliver = (body: string, headers: Record<string, string> = {}) => withExperimentalEnv(expEnv, () => app.request(`/webhooks/payments/adyen/${orgId}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body,
  }));
  const events = () => admin.db.select().from(cm.providerEvents).where(and(eq(cm.providerEvents.orgId, orgId), eq(cm.providerEvents.provider, "adyen")));
  const operations = () => admin.db.select().from(cm.providerOperations).where(eq(cm.providerOperations.orgId, orgId));
  return { admin, db, shop, orgId, fake, route, config, gateway, deps, app, deliver, events, operations };
}
export async function adyenPrimaryShop(t: TestContext) {
  const w = await world(t, { merchantCurrency: "CAD" });
  await w.admin.db.update(cm.shops).set({ defaultPaymentProvider: "adyen", defaultPaymentAccountId: w.route.accountId }).where(eq(cm.shops.orgId, w.orgId));
  const deps = fakeDeps(new FakeStripe(), { adyen: () => w.config, adyenPrimary: true, registry: (o) => paymentGatewayRegistry(o, [w.gateway]) });
  const app = testApp(w.db, deps);
  const delivery = { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1" };
  const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 2 }], [], "buyer@example.com", delivery);
  const page = (query = "") => withOrg(w.orgId, () => app.request(`/checkouts/cn/${cart.token}?key=${encodeURIComponent(cart.key)}${query}`));
  const returnPage = (query: string) => withOrg(w.orgId, () => app.request(`/checkouts/cn/${cart.token}?${query}`));
  const checkoutRow = async () => {
    const [row] = await w.admin.db.select().from(cm.checkouts).where(and(eq(cm.checkouts.orgId, w.orgId), eq(cm.checkouts.cartId, cart.id)));
    return row;
  };
  const drain = () => drainProviderEvents(w.db, deps, w.orgId, undefined, undefined, undefined, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
  const backlog = async () => (await withOrg(w.orgId, () => opsHealth(w.db, { orgId: w.orgId }))).stripeEvents;
  return { ...w, deps, app, cart, page, returnPage, checkoutRow, drain, backlog };
}
