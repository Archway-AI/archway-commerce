// One chaos scenario's world: a Toxiproxy server, the Stripe stand-in, and the real engine (node src/server.ts) whose Postgres and Stripe traffic
// both pass through Toxiproxy. Shops are seeded straight into the scenario's database (not through the proxy) with fresh org ids, so scenarios
// sharing one database never see each other's rows. Everything listens on 127.0.0.1; the database must pass db-lifecycle's loopback guard.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkTarget } from "../db-lifecycle.ts";
import { freePort } from "../run.ts";
import { loopbackAddress } from "./guard.ts";
import { StripeStandIn } from "./stripe-standin.ts";
import { Toxiproxy } from "./toxiproxy.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const ACP_VERSION = "2026-04-17";

export type Shop = { orgId: string; token: string; ownerKey: string; variantLegacyId: string };

/** Throws unless `url` is a commerce_t_ database on a loopback server (db-lifecycle's checkTarget). Returns the database name. */
export function assertLocalDatabase(url: string | undefined): string {
  if (!url) throw new Error("DATABASE_URL is not set");
  const name = new URL(url).pathname.slice(1);
  const check = checkTarget(url, name);
  if (!check.ok) throw new Error(`chaos refuses this database: ${check.reason}`);
  loopbackAddress(`${new URL(url).hostname}:${new URL(url).port || "5432"}`);
  return name;
}

export class Fixture {
  readonly admin: pg.Pool;
  toxi!: Toxiproxy;
  stripe!: StripeStandIn;
  engine!: ChildProcess;
  engineUrl = "";
  pgProxy = "";
  stripeProxy = "";
  readonly cronSecret = randomBytes(24).toString("base64url");
  /** A throwaway keyring for this run's shop secrets; the seeder seals each shop's test key under it and the engine opens it. */
  readonly secretsKey = randomBytes(32).toString("base64");
  private extra: (() => Promise<void>)[] = [];

  readonly dbUrl: string;
  readonly dbName: string;
  readonly dir: string;
  private constructor(dbUrl: string, dbName: string, dir: string) {
    this.dbUrl = dbUrl;
    this.dbName = dbName;
    this.dir = dir;
    this.admin = new pg.Pool({ connectionString: dbUrl, max: 3, application_name: "chaos-admin" });
  }

  static async start(opts: { dbUrl: string; dir: string; bin: string; engineEnv?: Record<string, string> }): Promise<Fixture> {
    const dbName = assertLocalDatabase(opts.dbUrl);
    mkdirSync(opts.dir, { recursive: true });
    const f = new Fixture(opts.dbUrl, dbName, opts.dir);
    try {
      f.toxi = await Toxiproxy.start(opts.bin, join(opts.dir, "toxiproxy.log"));
      f.stripe = await StripeStandIn.start(opts.dir);
      const db = new URL(opts.dbUrl);
      f.pgProxy = await f.toxi.proxy("postgres", `${db.hostname}:${db.port || "5432"}`);
      f.stripeProxy = await f.toxi.proxy("stripe", `127.0.0.1:${f.stripe.port}`);
      await f.startEngine(opts.engineEnv ?? {});
      return f;
    } catch (error) {
      await f.stop();
      throw error;
    }
  }

  /** The engine's DATABASE_URL: the scenario database, reached through the Toxiproxy listener. */
  private proxiedDbUrl(): string {
    const u = new URL(this.dbUrl);
    const [host, port] = this.pgProxy.split(":");
    u.hostname = host;
    u.port = port;
    return u.toString();
  }

  private async startEngine(extra: Record<string, string>) {
    const port = await freePort();
    this.engineUrl = `http://127.0.0.1:${port}`;
    const env: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => (k === "PATH" || k === "HOME") && v !== undefined)) as Record<string, string>, NODE_ENV: "development", ARCHWAY_ENV: "local",
      DATABASE_URL: this.proxiedDbUrl(), PORT: String(port), ARCHWAY_PUBLIC_URL: this.engineUrl,
      ARCHWAY_ALLOW_LIVE_STRIPE: "0",
      ARCHWAY_ALLOW_LIVE_PAYMENTS: "0",
      CHAOS_STRIPE_TARGET: this.stripeProxy, CHAOS_STRIPE_CA: this.stripe.certFile,
      ARCHWAY_SECRETS_KEY: this.secretsKey, ARCHWAY_WEBHOOKS_ALLOW_HTTP: "1", CRON_SECRET: this.cronSecret,
      ARCHWAY_CUSTOMER_SECRET: randomBytes(32).toString("base64url"), EMAIL_PROVIDER: "log",
      ...extra,
    };
    const log = createWriteStream(join(this.dir, "engine.log"));
    // Not detached: the engine is in this scenario's process group, so the verify CLI's group kill (Ctrl-C, timeout) stops it too.
    // The engine runs from the scenario's own folder, not the repository: src/server.ts loads ./.env for every variable that is not set, and a
    // repository .env must not reach a chaos engine (its environment is exactly the one above).
    this.engine = spawn(process.execPath, ["--import", join(REPO, "scripts/verify/chaos/stripe-redirect.ts"), join(REPO, "src/server.ts")], { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"] });
    this.engine.stdout!.pipe(log);
    this.engine.stderr!.pipe(log);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (this.engine.exitCode !== null) throw new Error(`the engine exited (${this.engine.exitCode}) before it was ready; see ${join(this.dir, "engine.log")}`);
      try { if ((await fetch(`${this.engineUrl}/health`, { signal: AbortSignal.timeout(1000) })).status < 500) return; } catch { /* not up */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("the engine did not answer /health within 60 s");
  }

  /** Runs `fn` at stop time (a receiver server, for example). */
  onStop(fn: () => Promise<void>) { this.extra.push(fn); }

  async stop() {
    if (this.engine && this.engine.exitCode === null) {
      this.engine.kill("SIGTERM");
      await new Promise<void>((r) => { const t = setTimeout(() => { this.engine.kill("SIGKILL"); r(); }, 5000); this.engine.once("exit", () => { clearTimeout(t); r(); }); });
    }
    for (const fn of this.extra) await fn().catch(() => {});
    await this.stripe?.stop().catch(() => {});
    await this.toxi?.stop().catch(() => {});
    await this.admin.end().catch(() => {});
  }

  /** One shop with a storefront token, an owner governance key, a location and one variant with 1000 in stock (price 25.00 USD). */
  async seedShop(label: string): Promise<Shop> {
    const { createDb } = await import("../../../src/db/client.ts");
    const s = await import("../../../src/db/schema.ts");
    const { createKey } = await import("../../../src/governance/keys.ts");
    // sealSecret reads the keyring from this process's environment; the engine gets the same one.
    process.env.ARCHWAY_SECRETS_KEY = this.secretsKey;
    const { sealSecret } = await import("../../../src/shop/secrets.ts");
    const orgId = randomUUID();
    const token = `chaos-${label}-${randomBytes(6).toString("hex")}`;
    const { pool, db } = createDb(this.dbUrl, 2);
    try {
      const legacy = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
      await db.insert(s.orgs).values({ id: orgId, name: `Chaos ${label}` });
      await db.insert(s.shops).values({ orgId, name: `Chaos ${label}`, currency: "USD", country: "US", storefrontTokenSha256: createHash("sha256").update(token).digest("hex"), flatShippingMinor: 500n });
      const locationId = randomUUID();
      await db.insert(s.locations).values({ orgId, id: locationId, name: "Chaos warehouse", isDefault: true });
      const productId = randomUUID();
      await db.insert(s.products).values({ orgId, id: productId, legacyId: legacy, handle: `chaos-${label}`, title: `Chaos ${label}`, description: "chaos", descriptionHtml: "chaos", status: "active" });
      const variantId = randomUUID();
      await db.insert(s.variants).values({ orgId, id: variantId, legacyId: legacy + 1n, productId, title: "One", position: 1, priceMinor: 2500n, currency: "USD" });
      await db.insert(s.inventoryLevels).values({ orgId, variantId, locationId, onHand: 1000 });
      await db.insert(s.inventoryAdjustments).values({ orgId, id: randomUUID(), variantId, locationId, onHandDelta: 1000, reason: "seed" });
      // Each shop's own made-up TEST key: the stand-in accepts any, and it never leaves this host (stripe-redirect.ts).
      // and its own webhook signing key (shop secret webhooks.signingKey), so webhook subscriptions work for it.
      for (const [name, value] of [["stripe.secretKey", `sk_test_chaos${randomBytes(8).toString("hex")}`], ["webhooks.signingKey", randomBytes(32).toString("base64url")]]) {
        const sealed = sealSecret(orgId, name, value, randomUUID());
        await db.insert(s.shopSecrets).values({ orgId, name: sealed.name, keyId: sealed.keyId, ciphertext: sealed.ciphertext });
      }
      const owner = await createKey(db, { orgId, kind: "person", display: "Chaos owner", role: "owner" });
      return { orgId, token, ownerKey: owner.key, variantLegacyId: String(legacy + 1n) };
    } finally {
      await pool.end();
    }
  }

  /** An HTTP call to the engine with a hard deadline; never throws (a timeout or a reset is a status of 0 with the error). */
  async call(method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown; timeoutMs: number }): Promise<{ status: number; ms: number; json: any; error?: string }> {
    const started = Date.now();
    try {
      const res = await fetch(`${this.engineUrl}${path}`, {
        method, headers: { "content-type": "application/json", ...opts.headers }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(opts.timeoutMs),
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { json = text.slice(0, 300); }
      return { status: res.status, ms: Date.now() - started, json };
    } catch (error) {
      return { status: 0, ms: Date.now() - started, json: null, error: (error as Error).name === "TimeoutError" ? `no answer within ${opts.timeoutMs} ms` : (error as Error).message };
    }
  }

  acpHeaders(shop: Shop, key?: string): Record<string, string> {
    return { Authorization: `Bearer ${shop.token}`, "API-Version": ACP_VERSION, ...(key ? { "Idempotency-Key": key } : {}) };
  }

  /** An ACP checkout session for one unit of the shop's variant. Returns its id (throws when the engine refuses). */
  async acpSession(shop: Shop, timeoutMs = 20_000): Promise<string> {
    const r = await this.call("POST", "/api/acp/checkout_sessions", {
      headers: this.acpHeaders(shop, `session-${randomUUID()}`), timeoutMs,
      body: {
        line_items: [{ id: shop.variantLegacyId, quantity: 1 }], buyer: { email: "chaos@example.com", first_name: "Chaos", last_name: "Monkey" },
        fulfillment_details: { name: "Chaos Monkey", address: { name: "Chaos Monkey", line_one: "1 Main St", city: "Springfield", state: "IL", country: "US", postal_code: "62701" } },
      },
    });
    if (r.status !== 201 || !r.json?.id) throw new Error(`ACP session create: ${r.status} ${r.error ?? JSON.stringify(r.json).slice(0, 300)}`);
    return r.json.id as string;
  }

  /** Completes an ACP session with Stripe's test PaymentMethod (the engine confirms a PaymentIntent server-side, key agentpay_<attempt>). */
  acpComplete(shop: Shop, session: string, key: string, timeoutMs: number) {
    return this.call("POST", `/api/acp/checkout_sessions/${session}/complete`, {
      headers: this.acpHeaders(shop, key), timeoutMs,
      body: { payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: "pm_card_visa" } } } },
    });
  }

  async query<T extends pg.QueryResultRow = any>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.admin.query<T>(text, values)).rows;
  }

  /** Orders, sale transactions and payment attempts of one shop (each sub-case seeds its own shop, so these are its own). */
  async shopRows(orgId: string): Promise<{ orders: number; sales: number; attempts: Record<string, number>; providerIds: string[] }> {
    const [o] = await this.query(`select count(*)::int as n from base.cm__orders where org_id = $1`, [orgId]);
    const [t] = await this.query(`select count(*)::int as n from base.cm__payment_transactions where org_id = $1 and kind = 'sale'`, [orgId]);
    const a = await this.query(`select status, count(*)::int as n, array_agg(provider_payment_id) as ids from base.cm__agent_payment_attempts where org_id = $1 group by status`, [orgId]);
    return { orders: o.n, sales: t.n, attempts: Object.fromEntries(a.map((r) => [r.status, r.n])), providerIds: a.flatMap((r) => r.ids).filter(Boolean) };
  }

  /** Backends connected to the scenario database other than this fixture's own, by state. */
  async backends(): Promise<Record<string, number>> {
    const rows = await this.query<{ state: string | null; n: string }>(
      `select coalesce(state, 'none') as state, count(*)::text as n from pg_stat_activity where datname = $1 and pid <> pg_backend_pid() and application_name <> 'chaos-admin' group by 1`, [this.dbName]);
    return Object.fromEntries(rows.map((r) => [r.state ?? "none", Number(r.n)]));
  }
}

/** The repository's money invariants (scripts/check-invariants.sql through scripts/check-invariants.ts) on the scenario database: violations found. */
export async function invariantViolations(dbUrl: string, log: string): Promise<{ violations: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/check-invariants.ts"], { cwd: REPO, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("close", () => {
      clearTimeout(t);
      createWriteStream(log).end(out);
      const m = /\b(\d+) violation\(s\)/.exec(out);
      resolve({ violations: m ? Number(m[1]) : null, output: out.trim().split("\n").slice(-15).join("\n") });
    });
  });
}
