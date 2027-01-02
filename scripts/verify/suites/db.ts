// db: migration numbering, a fresh load of every migration, the hosted migrator applied twice to an empty database (the second run must be a no-op),
// a populated pre-0946 upgrade + pg_dump/pg_restore + forced tenant RLS + runtime proof + money/stock invariants check,
// and the schema, tenant RLS, governance and migration-ledger tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { checkInvariants, formatViolations } from "../../../src/checkout/invariants.ts";
import { appRoleGrant, runActivation } from "../../../src/db/app-role-grant.ts";
import { createDb } from "../../../src/db/client.ts";
import { withOrg } from "../../../src/db/org-scope.ts";
import {
  createPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  paypalOperationDigest,
  paypalRequestSnapshotId,
  RECONCILED_REFUND_PENDING_ERROR,
} from "../../../src/payments/paypal-adapter.ts";
import { PayPalClient } from "../../../src/payments/paypal-client.ts";
import { encodeOperationId, listPaymentReconciliationItems } from "../../../src/payments/reconciliation-api.ts";
import { loadCommerceMigrations } from "../../lib/commerce-migrations.ts";
import { migrate } from "../../lib/migrate.ts";
import { runtimeProof } from "../../runtime-proof.ts";
import { checkTarget, createEmptyDatabase, databaseUrl, dropDatabases } from "../db-lifecycle.ts";
import type { RunStep, Suite } from "../run.ts";
import { migrationOrder, repoTests, resetDatabase } from "./steps.ts";

const UPGRADE_MIGRATION = "0946_paypal_pending_refund_reconciliation.sql";
const RLS_CHECK_TABLES = [
  "cm__orders",
  "cm__order_lines",
  "cm__payment_transactions",
  "cm__refunds",
  "cm__provider_operations",
  "cm__inventory_levels",
  "cm__products",
] as const;

const CANDIDATE_PG_BIN_DIRS = [
  "",
  "/opt/homebrew/opt/postgresql@18/bin",
  "/usr/local/opt/postgresql@18/bin",
  "/usr/lib/postgresql/18/bin",
] as const;

type BinProbe = (cmd: string, args: string[]) => { ok: boolean; stdout?: string };

const defaultProbe: BinProbe = (cmd, args) => {
  if (cmd.startsWith("/") && !existsSync(cmd)) return { ok: false };
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  return { ok: !res.error && res.status === 0, stdout: res.stdout };
};

function parseMajorVersion(output: string | undefined): number {
  const match = /\b(\d+)\.\d+/.exec(output ?? "");
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

export function resolvePgBackupBinary(
  bin: "pg_dump" | "pg_restore",
  minMajor = 0,
  probe: BinProbe = defaultProbe,
): string | null {
  let fallback: string | null = null;
  let best: { path: string; major: number } | null = null;
  for (const dir of CANDIDATE_PG_BIN_DIRS) {
    const candidate = dir ? join(dir, bin) : bin;
    const res = probe(candidate, ["--version"]);
    if (!res.ok) continue;
    const major = parseMajorVersion(res.stdout);
    if (!fallback) fallback = candidate;
    if (major >= minMajor && (!best || major > best.major)) {
      best = { path: candidate, major };
    }
  }
  return best?.path ?? (minMajor === 0 ? fallback : null);
}

export function pgBackupToolsProblem(probe: BinProbe = defaultProbe): string | undefined {
  const missing: string[] = [];
  for (const bin of ["pg_dump", "pg_restore"] as const) {
    if (!resolvePgBackupBinary(bin, 0, probe)) missing.push(bin);
  }
  if (!missing.length) return undefined;
  return `${missing.join(" and ")} not found in PATH; install PostgreSQL client tools to run populated upgrade and backup-restore verification`;
}

function pgCliTarget(url: string): { cleanUrl: string; childEnv: NodeJS.ProcessEnv } {
  const parsed = new URL(url);
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  parsed.password = "";
  const childEnv: NodeJS.ProcessEnv = password ? { ...process.env, PGPASSWORD: password } : { ...process.env };
  return { cleanUrl: parsed.href, childEnv };
}

function runPgBinary(binPath: string, args: string[], env: NodeJS.ProcessEnv): void {
  const res = spawnSync(binPath, args, { env, encoding: "utf8", timeout: 60_000 });
  if (res.error) throw new Error(`${binPath} failed to start: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`${binPath} exited ${res.status}: ${(res.stderr || res.stdout || "no output").trim().slice(0, 400)}`);
  }
}

type DbSnapshot = {
  orders: { count: number; totalMinor: string; capturedMinor: string; refundedMinor: string };
  payments: { count: number; succeededMinor: string; pendingRefundMinor: string };
  refunds: { count: number; pendingMinor: string };
  scheduledPayPalOps: number;
  legacyReversalOps: number;
  inventory: { onHand: number; committed: number; reserved: number };
  tenants: { orgId: string; products: number }[];
};

type SeededUpgradeFixture = {
  orgA: string;
  orgB: string;
  orderId: string;
  opKey: string;
  paypalAccountId: string;
  paypalMerchantAccountId: string;
  paypalMerchantRef: string;
  legacyReversals: {
    pending: { parentKey: string; captureId: string; refundId: string; amountMinor: string };
    succeeded: { parentKey: string; captureId: string; refundId: string; amountMinor: string };
    ambiguous: { parentKey: string; captureId: string };
  };
};

async function captureSnapshot(client: pg.Client, tenantOrgIds: [string, string]): Promise<DbSnapshot> {
  const orderRow = (await client.query(`
    SELECT count(*)::int AS count,
      coalesce(sum(total_minor), 0)::text AS "totalMinor",
      coalesce(sum(captured_minor), 0)::text AS "capturedMinor",
      coalesce(sum(refunded_minor), 0)::text AS "refundedMinor"
    FROM base.cm__orders
  `)).rows[0];
  const paymentRow = (await client.query(`
    SELECT count(*)::int AS count,
      coalesce(sum(amount_minor) FILTER (WHERE kind IN ('sale', 'capture') AND status = 'succeeded'), 0)::text AS "succeededMinor",
      coalesce(sum(amount_minor) FILTER (WHERE kind = 'refund' AND status = 'pending'), 0)::text AS "pendingRefundMinor"
    FROM base.cm__payment_transactions
  `)).rows[0];
  const refundRow = (await client.query(`
    SELECT count(*)::int AS count,
      coalesce(sum(amount_minor) FILTER (WHERE status = 'pending'), 0)::text AS "pendingMinor"
    FROM base.cm__refunds
  `)).rows[0];
  const opsRow = (await client.query(`
    SELECT count(*)::int AS scheduled
    FROM base.cm__provider_operations
    WHERE payment_provider = 'paypal' AND operation = 'refund' AND next_due_at IS NOT NULL
  `)).rows[0];
  const legacyOpsRow = (await client.query(`
    SELECT count(*)::int AS count
    FROM base.cm__provider_operations
    WHERE payment_provider = 'paypal'
      AND operation = 'refund'
      AND operation_key ~ '^recon_refund_.*_[0-9a-f]{8}$'
  `)).rows[0];
  const invRow = (await client.query(`
    SELECT coalesce(sum(on_hand), 0)::int AS "onHand",
      coalesce(sum(committed), 0)::int AS committed,
      coalesce(sum(reserved), 0)::int AS reserved
    FROM base.cm__inventory_levels
  `)).rows[0];
  const tenantRows = (await client.query(
    `SELECT org_id AS "orgId", count(*)::int AS products
     FROM base.cm__products
     WHERE org_id = ANY($1::uuid[])
     GROUP BY org_id
     ORDER BY org_id`,
    [tenantOrgIds],
  )).rows as { orgId: string; products: number }[];
  return {
    orders: orderRow,
    payments: paymentRow,
    refunds: refundRow,
    scheduledPayPalOps: opsRow.scheduled,
    legacyReversalOps: legacyOpsRow.count,
    inventory: invRow,
    tenants: tenantRows,
  };
}

async function seedPopulatedTenants(client: pg.Client): Promise<SeededUpgradeFixture> {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const locA = randomUUID();
  const locB = randomUUID();
  const prodA = randomUUID();
  const prodB = randomUUID();
  const varA = randomUUID();
  const varB = randomUUID();
  const accountId = randomUUID();
  const merchantAccountId = randomUUID();
  const merchantRef = `pp_upgrade_${orgA.slice(0, 8)}`;
  const orderId = randomUUID();
  const orderLineId = randomUUID();
  const refundId = randomUUID();
  const opKey = refundId;
  const captureId = "PP-CAP-UPGRADE-1";
  const refundRef = "PP-REF-UPGRADE-1";
  const tokenHashA = createHash("sha256").update(`upgrade-shop-a-${orgA}`).digest("hex");
  const tokenHashB = createHash("sha256").update(`upgrade-shop-b-${orgB}`).digest("hex");

  const ppRoute = {
    orgId: orgA,
    paymentProvider: "paypal" as const,
    accountId,
    merchantAccountId,
    live: false,
  };
  const legacyPending = {
    parentKey: `paypal_confirm_${randomUUID()}`,
    captureId: "PP-CAP-LEGACY-PEND",
    refundId: "PP-REF-LEGACY-PEND",
    amountMinor: "1500",
  };
  const legacySucceeded = {
    parentKey: `paypal_confirm_${randomUUID()}`,
    captureId: "PP-CAP-LEGACY-SUCC",
    refundId: "PP-REF-LEGACY-SUCC",
    amountMinor: "1800",
  };
  const legacyAmbiguous = {
    parentKey: `paypal_confirm_${randomUUID()}`,
    captureId: "PP-CAP-LEGACY-AMB",
  };
  const legacyBaseAt = new Date("2026-06-01T12:00:00.000Z");

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
    await client.query("INSERT INTO base.orgs (id, name) VALUES ($1, 'Upgrade Tenant A')", [orgA]);
    await client.query(
      "INSERT INTO base.cm__shops (org_id, name, currency, country, storefront_token_sha256) VALUES ($1, 'Upgrade Shop A', 'USD', 'US', $2)",
      [orgA, tokenHashA],
    );
    await client.query(
      "UPDATE base.cm__shop_counters SET next_order_number = 1002 WHERE org_id = $1",
      [orgA],
    );
    await client.query(
      "INSERT INTO base.cm__locations (org_id, id, name, is_default) VALUES ($1, $2, 'Primary Warehouse', true)",
      [orgA, locA],
    );
    await client.query(
      "INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title, status) VALUES ($1, $2, 1001, 'upgrade-tee', 'Upgrade Tee', 'active')",
      [orgA, prodA],
    );
    await client.query(
      "INSERT INTO base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency) VALUES ($1, $2, 2001, $3, 'Medium', 1, 2500, 'USD')",
      [orgA, varA, prodA],
    );
    await client.query(
      "INSERT INTO base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, committed, reserved) VALUES ($1, $2, $3, 10, 1, 0)",
      [orgA, varA, locA],
    );
    await client.query(
      `INSERT INTO base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, committed_delta, reason)
       VALUES ($1, $2, $3, $4, 10, 0, 'seed'), ($1, $5, $3, $4, 0, 1, 'order_placed')`,
      [orgA, randomUUID(), varA, locA, randomUUID()],
    );
    await client.query(
      `INSERT INTO base.cm__payment_accounts (org_id, id, payment_provider, merchant_ref, live, accepting)
       VALUES ($1, $2, 'paypal', $3, false, true)`,
      [orgA, accountId, merchantRef],
    );
    await client.query(
      `INSERT INTO base.cm__payment_merchant_accounts (org_id, id, payment_provider, provider_account_id, external_ref, currency, is_default, active)
       VALUES ($1, $2, 'paypal', $3, $4, 'USD', true, true)`,
      [orgA, merchantAccountId, accountId, `pp_mid_${orgA.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO base.cm__orders (
         org_id, id, legacy_id, number, email, currency,
         subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor,
         stripe_amount_total_minor, provider_amount_total_minor, captured_minor, refunded_minor,
         financial_status, fulfillment_status, status, capture_method,
         payment_provider, provider_account_id, merchant_account_id, provider_payment_id, placed_at
       ) VALUES (
         $1, $2, 3001, 1001, 'buyer@example.test', 'USD',
         2500, 0, 0, 0, 2500,
         2500, 2500, 2500, 0,
         'paid', 'unfulfilled', 'open', 'automatic',
         'paypal', $3, $4, $5, now()
       )`,
      [orgA, orderId, accountId, merchantAccountId, captureId],
    );
    await client.query(
      `INSERT INTO base.cm__order_lines (
         org_id, id, order_id, variant_id, product_id, product_title, variant_title, quantity, unit_price_minor, requires_shipping
       ) VALUES ($1, $2, $3, $4, $5, 'Upgrade Tee', 'Medium', 1, 2500, true)`,
      [orgA, orderLineId, orderId, varA, prodA],
    );
    await client.query(
      `INSERT INTO base.cm__payment_transactions (
         org_id, id, order_id, kind, status, amount_minor, currency, provider,
         provider_account_id, merchant_account_id, provider_object_id, provider_payment_id, provider_event_id
       ) VALUES (
         $1, $2, $3, 'sale', 'succeeded', 2500, 'USD', 'paypal',
         $4, $5, $6, $6, 'paypal:capture:upgrade-1'
       )`,
      [orgA, randomUUID(), orderId, accountId, merchantAccountId, captureId],
    );
    await client.query(
      `INSERT INTO base.cm__refunds (
         org_id, id, order_id, amount_minor, shipping_minor, tax_minor, reason, status,
         payment_provider, provider_account_id, merchant_account_id, provider_refund_id, provider_payment_id
       ) VALUES (
         $1, $2, $3, 1000, 0, 0, 'Pre-upgrade pending PayPal refund', 'pending',
         'paypal', $4, $5, $6, $7
       )`,
      [orgA, refundId, orderId, accountId, merchantAccountId, refundRef, captureId],
    );
    await client.query(
      `INSERT INTO base.cm__payment_transactions (
         org_id, id, order_id, kind, status, amount_minor, currency, provider,
         provider_account_id, merchant_account_id, provider_object_id, provider_payment_id, provider_event_id
       ) VALUES (
         $1, $2, $3, 'refund', 'pending', 1000, 'USD', 'paypal',
         $4, $5, $6, $7, 'paypal:refund:upgrade-1'
       )`,
      [orgA, randomUUID(), orderId, accountId, merchantAccountId, refundRef, captureId],
    );
    await client.query(
      `INSERT INTO base.cm__provider_operations (
         org_id, payment_provider, provider_account_id, merchant_account_id,
         operation_key, operation, request_digest, state, remote_id, next_due_at
       ) VALUES ($1, 'paypal', $2, $3, $4, 'refund', 'upgrade-digest-1', 'confirmed', $5, NULL)`,
      [orgA, accountId, merchantAccountId, opKey, refundRef],
    );

    const insertLegacyOp = async (
      key: string,
      operation: "confirm" | "refund",
      reqFacts: Record<string, unknown>,
      state: "confirmed" | "refused" | "unknown",
      remoteId: string | null,
      lastErrorCode: string | null,
      nextDueAt: Date | null,
      createdAt: Date,
    ) => {
      const reqDigest = paypalOperationDigest(ppRoute, operation, key, reqFacts);
      await client.query(
        `INSERT INTO base.cm__payment_snapshots (org_id, id, money, currency, lines, tax, created_at)
         VALUES ($1, $2, $3::jsonb, 'USD', '[]'::jsonb, '{}'::jsonb, $4)`,
        [orgA, paypalRequestSnapshotId(reqDigest), JSON.stringify({ operation, ...reqFacts }), createdAt],
      );
      await client.query(
        `INSERT INTO base.cm__provider_operations (
           org_id, payment_provider, provider_account_id, merchant_account_id,
           operation_key, operation, request_digest, state, remote_id, last_error_code, next_due_at, created_at, updated_at
         ) VALUES ($1, 'paypal', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [orgA, accountId, merchantAccountId, key, operation, reqDigest, state, remoteId, lastErrorCode, nextDueAt, createdAt],
      );
    };

    // Beta.10 legacy 8-hex reversal fixture 1: failed base attempt + pending legacy 8-hex retry.
    await insertLegacyOp(
      legacyPending.parentKey,
      "confirm",
      { sessionId: "PP-SESS-LEGACY-PEND" },
      "unknown",
      legacyPending.captureId,
      RECONCILED_REFUND_PENDING_ERROR,
      legacyBaseAt,
      legacyBaseAt,
    );
    await insertLegacyOp(
      `recon_refund_${legacyPending.parentKey}`,
      "refund",
      { paymentId: legacyPending.captureId, amount: { currency: "USD", minor: legacyPending.amountMinor } },
      "refused",
      "PP-REF-LEGACY-PEND-FAIL",
      "paypal_refund_failed",
      null,
      new Date(legacyBaseAt.getTime() + 1_000),
    );
    await insertLegacyOp(
      `recon_refund_${legacyPending.parentKey}_019c1111`,
      "refund",
      { paymentId: legacyPending.captureId, amount: { currency: "USD", minor: legacyPending.amountMinor } },
      "confirmed",
      legacyPending.refundId,
      null,
      null,
      new Date(legacyBaseAt.getTime() + 2_000),
    );

    // Beta.10 legacy 8-hex reversal fixture 2: failed base attempt + succeeded legacy 8-hex retry.
    await insertLegacyOp(
      legacySucceeded.parentKey,
      "confirm",
      { sessionId: "PP-SESS-LEGACY-SUCC" },
      "unknown",
      legacySucceeded.captureId,
      RECONCILED_REFUND_PENDING_ERROR,
      legacyBaseAt,
      legacyBaseAt,
    );
    await insertLegacyOp(
      `recon_refund_${legacySucceeded.parentKey}`,
      "refund",
      { paymentId: legacySucceeded.captureId, amount: { currency: "USD", minor: legacySucceeded.amountMinor } },
      "refused",
      "PP-REF-LEGACY-SUCC-FAIL",
      "paypal_refund_failed",
      null,
      new Date(legacyBaseAt.getTime() + 1_000),
    );
    await insertLegacyOp(
      `recon_refund_${legacySucceeded.parentKey}_019c2222`,
      "refund",
      { paymentId: legacySucceeded.captureId, amount: { currency: "USD", minor: legacySucceeded.amountMinor } },
      "confirmed",
      legacySucceeded.refundId,
      null,
      null,
      new Date(legacyBaseAt.getTime() + 2_000),
    );

    // Beta.10 legacy 8-hex reversal fixture 3: failed base attempt + two non-refused legacy 8-hex retries (ambiguous history).
    await insertLegacyOp(
      legacyAmbiguous.parentKey,
      "confirm",
      { sessionId: "PP-SESS-LEGACY-AMB" },
      "unknown",
      legacyAmbiguous.captureId,
      RECONCILED_REFUND_PENDING_ERROR,
      legacyBaseAt,
      legacyBaseAt,
    );
    await insertLegacyOp(
      `recon_refund_${legacyAmbiguous.parentKey}`,
      "refund",
      { paymentId: legacyAmbiguous.captureId, amount: { currency: "USD", minor: "1200" } },
      "refused",
      "PP-REF-LEGACY-AMB-FAIL",
      "paypal_refund_failed",
      null,
      new Date(legacyBaseAt.getTime() + 1_000),
    );
    await insertLegacyOp(
      `recon_refund_${legacyAmbiguous.parentKey}_019c3333`,
      "refund",
      { paymentId: legacyAmbiguous.captureId, amount: { currency: "USD", minor: "1200" } },
      "unknown",
      null,
      null,
      null,
      new Date(legacyBaseAt.getTime() + 2_000),
    );
    await insertLegacyOp(
      `recon_refund_${legacyAmbiguous.parentKey}_019c4444`,
      "refund",
      { paymentId: legacyAmbiguous.captureId, amount: { currency: "USD", minor: "1200" } },
      "unknown",
      null,
      null,
      null,
      new Date(legacyBaseAt.getTime() + 3_000),
    );

    await client.query("SELECT set_config('app.org_id', $1, true)", [orgB]);
    await client.query("INSERT INTO base.orgs (id, name) VALUES ($1, 'Upgrade Tenant B')", [orgB]);
    await client.query(
      "INSERT INTO base.cm__shops (org_id, name, currency, country, storefront_token_sha256) VALUES ($1, 'Upgrade Shop B', 'CAD', 'CA', $2)",
      [orgB, tokenHashB],
    );
    await client.query(
      "INSERT INTO base.cm__locations (org_id, id, name, is_default) VALUES ($1, $2, 'Tenant B Warehouse', true)",
      [orgB, locB],
    );
    await client.query(
      "INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title, status) VALUES ($1, $2, 1002, 'tenant-b-hoodie', 'Tenant B Hoodie', 'active')",
      [orgB, prodB],
    );
    await client.query(
      "INSERT INTO base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency) VALUES ($1, $2, 2002, $3, 'Large', 1, 4000, 'CAD')",
      [orgB, varB, prodB],
    );
    await client.query(
      "INSERT INTO base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, committed, reserved) VALUES ($1, $2, $3, 7, 0, 0)",
      [orgB, varB, locB],
    );
    await client.query(
      "INSERT INTO base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, committed_delta, reason) VALUES ($1, $2, $3, $4, 7, 0, 'seed')",
      [orgB, randomUUID(), varB, locB],
    );

    await client.query("SELECT set_config('app.org_id', '', true)");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return {
    orgA,
    orgB,
    orderId,
    opKey,
    paypalAccountId: accountId,
    paypalMerchantAccountId: merchantAccountId,
    paypalMerchantRef: merchantRef,
    legacyReversals: {
      pending: legacyPending,
      succeeded: legacySucceeded,
      ambiguous: legacyAmbiguous,
    },
  };
}

async function verifyRestoredBeta10LegacyReversalRecovery(
  restoreUrl: string,
  seeded: SeededUpgradeFixture,
): Promise<void> {
  const { pool, db: restoreDb } = createDb(restoreUrl, 4);
  const client = new pg.Client({ connectionString: restoreUrl });
  await client.connect();
  try {
    let providerWriteCalls = 0;
    const controlledFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/oauth2/token") {
        return Response.json({ access_token: "legacy-upgrade-token", token_type: "Bearer", expires_in: 3600 });
      }
      if (req.method === "POST") {
        providerWriteCalls += 1;
        return Response.json({ name: "UNEXPECTED_WRITE" }, { status: 500 });
      }
      if (url.pathname === `/v2/payments/refunds/${seeded.legacyReversals.pending.refundId}`) {
        return Response.json({
          id: seeded.legacyReversals.pending.refundId,
          status: "PENDING",
          amount: { currency_code: "USD", value: "15.00" },
          supplementary_data: { related_ids: { capture_id: seeded.legacyReversals.pending.captureId } },
        });
      }
      if (url.pathname === `/v2/payments/refunds/${seeded.legacyReversals.succeeded.refundId}`) {
        return Response.json({
          id: seeded.legacyReversals.succeeded.refundId,
          status: "COMPLETED",
          amount: { currency_code: "USD", value: "18.00" },
          supplementary_data: { related_ids: { capture_id: seeded.legacyReversals.succeeded.captureId } },
        });
      }
      return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
    };

    const recoveryNow = Date.parse("2026-06-01T12:10:00.000Z");
    const route = {
      orgId: seeded.orgA,
      paymentProvider: "paypal" as const,
      accountId: seeded.paypalAccountId,
      merchantAccountId: seeded.paypalMerchantAccountId,
      live: false,
    };
    const gateway = createPayPalGateway(
      route,
      new PayPalClient({
        clientId: "upgrade-test",
        clientSecret: "upgrade-secret",
        merchantId: seeded.paypalMerchantRef,
        fetch: controlledFetch,
        now: () => recoveryNow,
      }),
      { db: restoreDb, now: () => recoveryNow },
    );

    const callOpts = { timeoutMs: 5_000, retries: 0 } as const;
    await withOrg(seeded.orgA, async () => {
      assert.deepEqual(await gateway.findOperation(seeded.legacyReversals.pending.parentKey, callOpts), { ok: true, value: null });
      assert.deepEqual(await gateway.findOperation(seeded.legacyReversals.succeeded.parentKey, callOpts), { ok: true, value: null });
      assert.deepEqual(await gateway.findOperation(seeded.legacyReversals.ambiguous.parentKey, callOpts), { ok: true, value: null });
    });

    assert.equal(providerWriteCalls, 0, "beta.10 legacy reversal recovery must issue zero duplicate provider writes");

    const { rows } = await client.query<{
      operation_key: string;
      state: string;
      last_error_code: string | null;
      next_due_at: Date | null;
    }>(
      `SELECT operation_key, state, last_error_code, next_due_at
       FROM base.cm__provider_operations
       WHERE org_id = $1 AND operation_key = ANY($2::text[])`,
      [seeded.orgA, [
        seeded.legacyReversals.pending.parentKey,
        seeded.legacyReversals.succeeded.parentKey,
        seeded.legacyReversals.ambiguous.parentKey,
      ]],
    );
    const byKey = new Map(rows.map((r) => [r.operation_key, r]));

    const pendingParent = byKey.get(seeded.legacyReversals.pending.parentKey);
    assert.equal(pendingParent?.state, "unknown");
    assert.equal(pendingParent?.last_error_code, RECONCILED_REFUND_PENDING_ERROR);
    assert.ok(pendingParent?.next_due_at instanceof Date, "pending beta.10 legacy retry must stay reconciling");

    const succeededParent = byKey.get(seeded.legacyReversals.succeeded.parentKey);
    assert.equal(succeededParent?.state, "refused");
    assert.equal(succeededParent?.last_error_code, "reconciled_refunded");
    assert.equal(succeededParent?.next_due_at, null, "succeeded beta.10 legacy retry must complete cleanly");

    const ambiguousParent = byKey.get(seeded.legacyReversals.ambiguous.parentKey);
    assert.equal(ambiguousParent?.state, "unknown");
    assert.equal(ambiguousParent?.last_error_code, PAYPAL_AMBIGUOUS_REFUND_ERROR);
    assert.equal(ambiguousParent?.next_due_at, null, "ambiguous beta.10 legacy history must quarantine to manual review");

    const queue = await withOrg(seeded.orgA, () => listPaymentReconciliationItems(restoreDb, seeded.orgA, { provider: "paypal" }));
    const opIdFor = (operationKey: string) => encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: seeded.paypalAccountId,
      merchantAccountId: seeded.paypalMerchantAccountId,
      operationKey,
    });
    const pendingItem = queue.items.find((i) => i.operationId === opIdFor(seeded.legacyReversals.pending.parentKey));
    const succeededItem = queue.items.find((i) => i.operationId === opIdFor(seeded.legacyReversals.succeeded.parentKey));
    const ambiguousItem = queue.items.find((i) => i.operationId === opIdFor(seeded.legacyReversals.ambiguous.parentKey));
    assert.equal(pendingItem?.state, "reconciling");
    assert.equal(succeededItem, undefined);
    assert.equal(ambiguousItem?.state, "needs_manual_resolution");

    const postRecoveryViolations = await checkInvariants(client);
    assert.equal(postRecoveryViolations.length, 0, `post-recovery invariants failed:\n${formatViolations(postRecoveryViolations)}`);
  } finally {
    await client.end().catch(() => {});
    await pool.end().catch(() => {});
  }
}

async function verifyForcedRlsTables(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ relname: string; rls: boolean; forced: boolean }>(
    `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'base' AND c.relname = ANY($1::text[])
     ORDER BY c.relname`,
    [RLS_CHECK_TABLES],
  );
  assert.equal(rows.length, RLS_CHECK_TABLES.length, `expected ${RLS_CHECK_TABLES.length} RLS tables, found ${rows.length}`);
  for (const row of rows) {
    assert.equal(row.rls && row.forced, true, `base.${row.relname} must have ENABLE + FORCE ROW LEVEL SECURITY after restore`);
  }
}

async function verifyRestoredTenantIsolation(restoreUrl: string, restoreDbName: string, orgA: string, orgB: string): Promise<void> {
  const role = `commerce_restore_rls_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  const owner = new pg.Client({ connectionString: restoreUrl });
  let roleCreated = false;
  await owner.connect();
  try {
    await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    roleCreated = true;
    await owner.query(`
      REVOKE ALL ON DATABASE "${restoreDbName.replaceAll('"', '""')}" FROM PUBLIC, ${role};
      GRANT CONNECT ON DATABASE "${restoreDbName.replaceAll('"', '""')}" TO ${role};
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      REVOKE ALL ON SCHEMA base FROM PUBLIC;
      REVOKE ALL ON ALL TABLES IN SCHEMA base FROM PUBLIC;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA base FROM PUBLIC;
      GRANT USAGE ON SCHEMA base TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA base TO ${role};
      REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON base.cm__schema_migrations FROM ${role};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA base TO ${role};
      ${appRoleGrant(role)}
    `);
    await runActivation(restoreUrl, "revoke_public_lookups.sql");

    const roleTarget = new URL(restoreUrl);
    roleTarget.username = role;
    roleTarget.password = password;
    const roleUrl = roleTarget.href;

    const appClient = new pg.Client({ connectionString: roleUrl });
    await appClient.connect();
    try {
      const readAs = async (orgId: string | null) => {
        await appClient.query("BEGIN");
        try {
          if (orgId) await appClient.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
          const orders = (await appClient.query<{ org_id: string }>("SELECT org_id FROM base.cm__orders")).rows;
          const products = (await appClient.query<{ org_id: string }>("SELECT org_id FROM base.cm__products")).rows;
          return { orders, products };
        } finally {
          await appClient.query("ROLLBACK");
        }
      };
      const seenA = await readAs(orgA);
      assert.equal(seenA.orders.length, 1);
      assert.equal(seenA.orders[0].org_id, orgA);
      assert.deepEqual(seenA.products.map((r) => r.org_id), [orgA]);

      const seenB = await readAs(orgB);
      assert.equal(seenB.orders.length, 0);
      assert.deepEqual(seenB.products.map((r) => r.org_id), [orgB]);

      const unscoped = await readAs(null);
      assert.equal(unscoped.orders.length, 0);
      assert.equal(unscoped.products.length, 0);
    } finally {
      await appClient.end();
    }

    await runtimeProof(roleUrl, role);
  } finally {
    if (roleCreated) {
      await owner.query(`REASSIGN OWNED BY ${role} TO current_user; DROP OWNED BY ${role}; DROP ROLE ${role}`).catch(() => {});
    }
    await owner.end();
  }
}

export async function runPopulatedUpgradeAndRestore(sourceUrl: string, restoreUrl: string, restoreDbName: string): Promise<void> {
  const missingTools = pgBackupToolsProblem();
  if (missingTools) throw new Error(missingTools);
  const sourceDbName = decodeURIComponent(new URL(sourceUrl).pathname.replace(/^\/+/, ""));
  const checkedSource = checkTarget(sourceUrl, sourceDbName);
  if (!checkedSource.ok) throw new Error(`Refusing upgrade source target ${sourceDbName}: ${checkedSource.reason}`);
  const checked = checkTarget(restoreUrl, restoreDbName);
  if (!checked.ok) throw new Error(`Refusing restore target ${restoreDbName}: ${checked.reason}`);

  await createEmptyDatabase(sourceUrl, sourceDbName);
  const source = new pg.Client({ connectionString: sourceUrl });
  await source.connect();
  const dumpDir = mkdtempSync(join(tmpdir(), "archway-pg-restore-"));
  const dumpFile = join(dumpDir, "populated.dump");
  try {
    const migrations = loadCommerceMigrations();
    const preUpgradeMigrations = migrations.filter((m) => m.name.includes("/") || m.name < UPGRADE_MIGRATION);
    assert.ok(preUpgradeMigrations.some((m) => !m.name.includes("/")), `expected core migrations before ${UPGRADE_MIGRATION}`);
    await migrate(source, preUpgradeMigrations);
    await runActivation(sourceUrl, "tenant_rls.sql");

    const seeded = await seedPopulatedTenants(source);
    const firstUpgrade = await migrate(source, migrations);
    assert.ok(firstUpgrade.applied.includes(UPGRADE_MIGRATION), `expected ${UPGRADE_MIGRATION} to apply during populated upgrade`);
    const secondUpgrade = await migrate(source, migrations);
    assert.deepEqual(secondUpgrade.applied, [], "second migrate pass on populated database must be a no-op");
    await runActivation(sourceUrl, "tenant_rls.sql");

    const scheduled = await source.query<{ next_due_at: Date | null }>(
      "SELECT next_due_at FROM base.cm__provider_operations WHERE org_id = $1 AND operation_key = $2",
      [seeded.orgA, seeded.opKey],
    );
    assert.ok(scheduled.rows[0]?.next_due_at instanceof Date, "0946 backfill must schedule pre-existing pending PayPal refund");

    const sourceViolations = await checkInvariants(source);
    assert.equal(sourceViolations.length, 0, `source invariants failed:\n${formatViolations(sourceViolations)}`);
    const sourceSnap = await captureSnapshot(source, [seeded.orgA, seeded.orgB]);
    assert.equal(sourceSnap.scheduledPayPalOps, 1);
    assert.equal(sourceSnap.legacyReversalOps, 4, "populated beta.10 fixture must seed 4 legacy 8-hex reversal keys");

    await createEmptyDatabase(sourceUrl, restoreDbName);
    const serverMajor = parseMajorVersion((await source.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version);
    const pgDumpBin = resolvePgBackupBinary("pg_dump", serverMajor) ?? resolvePgBackupBinary("pg_dump", 0);
    const pgRestoreBin = resolvePgBackupBinary("pg_restore", serverMajor) ?? resolvePgBackupBinary("pg_restore", 0);
    if (!pgDumpBin || !pgRestoreBin) {
      throw new Error(`PostgreSQL ${serverMajor || 18} pg_dump/pg_restore binaries are required`);
    }
    const dumpTarget = pgCliTarget(sourceUrl);
    runPgBinary(pgDumpBin, ["--format=custom", "--no-owner", "--no-privileges", "--file", dumpFile, dumpTarget.cleanUrl], dumpTarget.childEnv);
    const restoreTarget = pgCliTarget(restoreUrl);
    runPgBinary(pgRestoreBin, ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", restoreTarget.cleanUrl, dumpFile], restoreTarget.childEnv);

    const restored = new pg.Client({ connectionString: restoreUrl });
    await restored.connect();
    try {
      await verifyForcedRlsTables(restored);
      const restoredViolations = await checkInvariants(restored);
      assert.equal(restoredViolations.length, 0, `restored invariants failed:\n${formatViolations(restoredViolations)}`);
      const restoredSnap = await captureSnapshot(restored, [seeded.orgA, seeded.orgB]);
      assert.deepEqual(restoredSnap, sourceSnap, "restored database totals and tenant counts must equal source");
    } finally {
      await restored.end();
    }

    await verifyRestoredTenantIsolation(restoreUrl, restoreDbName, seeded.orgA, seeded.orgB);
    await verifyRestoredBeta10LegacyReversalRecovery(restoreUrl, seeded);
    console.log(
      `upgrade+restore ok: upgraded ${UPGRADE_MIGRATION} (1 pending PayPal refund scheduled), pg_dump/pg_restore matched source totals, beta.10 legacy 8-hex reversal recovery verified (0 duplicate writes), forced RLS + runtime-proof + 0 invariant violations across 2 tenants`,
    );
  } finally {
    await source.end().catch(() => {});
    rmSync(dumpDir, { recursive: true, force: true });
  }
}

export const db: Suite = {
  name: "db",
  summary: "check-migration-order, db-reset (all db/*.sql + tenant RLS), db-migrate-remote.ts applied twice to an empty database (second run: nothing to apply), populated upgrade + pg_dump/pg_restore + forced RLS + invariants, schema, tenant-rls, governance and migration-ledger tests",
  estimate: "about 5-10 min",
  needs: ["database"],
  async plan(ctx) {
    const ledger = ctx.db("ledger");
    const upgrade = ctx.db("upgrade");
    const restore = ctx.db("restore");
    const migrator = (name: string, expect?: RegExp) => ({
      kind: "run" as const, name, command: ["node", "scripts/db-migrate-remote.ts", "--expect-db", ledger.name, "--expect-host", new URL(ledger.url).hostname],
      env: { DATABASE_URL: ledger.url, DATABASE_URL_UNPOOLED: ledger.url }, ...(expect ? { expect } : {}), timeoutMs: 10 * 60_000,
    });
    const backupMissing = pgBackupToolsProblem();
    const upgradeRestoreStep: RunStep = {
      kind: "run",
      name: "populated upgrade, pg_dump/pg_restore, tenant RLS and invariants",
      command: ["node", "scripts/verify/suites/db.ts", "--run-upgrade-restore", "--restore-db", restore.name],
      env: { DATABASE_URL: upgrade.url },
      timeoutMs: 10 * 60_000,
      ...(backupMissing
        ? { skip: backupMissing, required: ctx.env.ARCHWAY_RELEASE_QUALIFICATION === "1" }
        : { required: true, expect: /upgrade\+restore ok:/ }),
    };
    return [
      migrationOrder(ctx),
      resetDatabase(ctx),
      { kind: "run", name: `create empty ${ledger.name}`, command: ["node", "scripts/verify/db-lifecycle.ts", "create-empty", ledger.name], env: { DATABASE_URL: ctx.db().url }, gate: true },
      // One "applied <file>.sql" line at least: "up to date: nothing to apply" must fail the first run (it would mean the database was not empty).
      migrator("migrator: first apply to the empty database", /^applied \S+\.sql$/m),
      migrator("migrator: second apply is a no-op", /up to date: nothing to apply/),
      upgradeRestoreStep,
      repoTests(ctx, "schema, tenant-rls, governance and migration-ledger tests", [
        "src/db/schema.test.ts", "src/db/tenant-rls.test.ts", "src/governance/**/*.test.ts", "scripts/lib/migrate.test.ts", "scripts/check-migration-order.test.ts",
      ]),
    ];
  },
};

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      "run-upgrade-restore": { type: "boolean", default: false },
      "source-db": { type: "string" },
      "restore-db": { type: "string" },
      cleanup: { type: "boolean", default: false },
    },
  });
  if (!values["run-upgrade-restore"] || !values["restore-db"]) {
    console.error("usage: node scripts/verify/suites/db.ts --run-upgrade-restore [--source-db <name>] --restore-db <name> [--cleanup]");
    process.exit(2);
  }
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    console.error("Set DATABASE_URL");
    process.exit(2);
  }
  const sourceUrl = values["source-db"] ? databaseUrl(baseUrl, values["source-db"]) : baseUrl;
  const restoreUrl = databaseUrl(baseUrl, values["restore-db"]);
  try {
    await runPopulatedUpgradeAndRestore(sourceUrl, restoreUrl, values["restore-db"]);
  } finally {
    if (values.cleanup) {
      const sourceDbName = decodeURIComponent(new URL(sourceUrl).pathname.replace(/^\/+/, ""));
      await dropDatabases(baseUrl, [sourceDbName, values["restore-db"]]).catch(() => {});
    }
  }
}
