// A seeded mock shop behind the real app, for the discovery tests: the Storefront API (as the storefront calls it), the admin API (as an
// operator calls it), and the statement counter the query-count tests use. Not imported by production code.
import assert from "node:assert/strict";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "../http/api-version.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import type { HydrogenDeps } from "../hydrogen/routes.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

export const ADMIN_TOKEN = testKey("admin-token-for-discovery-tests");
type Json = any;

export async function mockShop(tag: string, extra: { events?: EventsConfig; hydrogen?: Partial<HydrogenDeps> } = {}) {
  const t = await testDatabase(tag, { seeded: true });
  let orgId: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    const { rows: [shop] } = await t.pool.query<{ org_id: string }>("select org_id from base.cm__shops limit 1");
    orgId = shop.org_id;
    await seedKey(t.db, orgId, ADMIN_TOKEN);
    app = await createApp(t.db, undefined, {
      admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: extra.events, hydrogen: { orgId, ...extra.hydrogen },
    });
  } catch (error) {
    try { await t.drop(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Mock shop setup and cleanup failed"); }
    throw error;
  }

  let statements: string[] = [];
  let counting = false;
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  const startCounting = () => {
    if (counting) return;
    counting = true;
    (pg.Client.prototype as unknown as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
      statements.push(typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "?"));
      return original.apply(this, args);
    };
  };

  return {
    ...t, app, orgId,
    /** A Storefront API request. Returns the whole response body and the number of statements it cost. */
    async gql(query: string, variables: Record<string, unknown> = {}): Promise<{ data: Json; errors?: Json; statements: number; sql: string[] }> {
      startCounting();
      statements = [];
      const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" }, body: JSON.stringify({ query, variables }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: Json; errors?: Json };
      return { ...body, statements: statements.length, sql: [...statements] };
    },
    /** An admin API request under the shop's org. */
    async admin(method: string, path: string, body?: unknown, token: string | null = ADMIN_TOKEN): Promise<{ status: number; json: Json }> {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    },
    /** An admin write that must succeed. */
    async ok(method: string, path: string, body?: unknown, status = 200): Promise<Json> {
      const res = await this.admin(method, path, body);
      assert.equal(res.status, status, JSON.stringify(res.json));
      return res.json;
    },
    async topics(): Promise<string[]> {
      const { rows } = await t.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 order by created_at, id", [orgId]);
      return rows.map((r) => r.topic);
    },
    async one<T = Json>(sql: string, params: unknown[] = []): Promise<T> {
      const { rows } = await t.pool.query(sql, params);
      return rows[0] as T;
    },
    async t_pool_rows(sql: string, params: unknown[] = []): Promise<Json[]> { return (await t.pool.query(sql, params)).rows; },
    async t_pool_rows_raw(sql: string, params: unknown[] = []): Promise<{ rows: Json[] }> { return t.pool.query(sql, params); },
    async dropAll() {
      (pg.Client.prototype as unknown as { query: unknown }).query = original;
      await t.drop();
    },
  };
}
export type MockShop = Awaited<ReturnType<typeof mockShop>>;
