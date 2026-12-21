// Builds the input of crates/reconciler: one versioned JSON snapshot of what Commerce and Stripe each say happened to a shop's money.
// The format is the one crates/reconciler/src parses (format "archway-reconciler-snapshot", version 1). Everything here reads; nothing writes.
//
// Commerce set: cm__orders, cm__payment_transactions and cm__refunds of the named orgs, read in one READ ONLY, REPEATABLE READ transaction, so
// the three tables are one moment. Amounts stay exact: Postgres sends them as text and they go into the JSON as integer literals (JSON.rawJSON),
// never through a JS number.
//
// Provider set, from two sources:
// - stored_event: the Stripe event payloads Commerce kept in cm__provider_events (paid checkout sessions; refund objects of refund events). This is
//   Commerce's own copy of what Stripe sent: the same facts the money writer booked from. The reconciler never compares it, so it can never make
//   a shop agree; it only shows where Commerce's copy differs from Stripe's listing.
// - provider_export: a file in this same snapshot format whose `provider` set holds what Stripe itself lists (payments and refunds) for the shops
//   in `merchants` and the time in `period`, made offline from saved Stripe list JSON by scripts/stripe-listing-to-provider-export.ts
//   (scripts/lib/stripe-listing.ts). Only this source claims coverage.
//
// The export refuses to run where row-level security (db/activation/tenant_rls.sql) would hide rows: there every read is empty, and an empty
// Commerce set compared with Stripe's listing would read as Commerce missing money, or with no listing as nothing to compare.
//
// Provider facts Commerce does not store, so only a provider export can show them: a charge's amount_captured and amount_refunded as Stripe holds
// them now; refunds made in the Stripe dashboard whose webhook never arrived; a refund that failed after it succeeded when refund.failed was lost;
// balance transactions, fees and payouts; disputes whose events were lost. The stored events say only what Stripe sent and Commerce received.
import type pg from "pg";

export const SNAPSHOT_FORMAT = "archway-reconciler-snapshot";
export const SNAPSHOT_VERSION = 1;

type Source = "stored_event" | "provider_export";
/** An integer amount in minor units, kept as its decimal text until it is written into the JSON. */
type Minor = string;
/** The time a listing covers, in Unix seconds: start <= created < end. */
export type Period = { start: number; end: number };

export type ProviderPayment = { id: string; merchant: string; currency: string; captured_minor: Minor; status: string; source: Source; created?: number };
export type ProviderRefund = { id: string; merchant: string; payment_id: string; currency: string; amount_minor: Minor; status: string; source: Source; created?: number };
/** A listed Stripe charge or refund that moved money and whose shop could not be told. A charge also names the payment it belongs to. */
export type Unattributed = { set: "payments" | "refunds"; id: string; payment_id?: string };
export type ProviderSet = { name: "stripe"; merchants: string[]; period: Period | null; payments: ProviderPayment[]; refunds: ProviderRefund[]; unattributed: Unattributed[] };

export type CommerceOrder = { id: string; merchant: string; number: number; currency: string; total_minor: Minor; captured_minor: Minor; refunded_minor: Minor; payment_id: string | null };
export type CommerceTransaction = {
  id: string; merchant: string; order_id: string; kind: string; status: string; provider: string; amount_minor: Minor; currency: string;
  provider_object_id: string; payment_id: string | null; created: number;
};
export type CommerceRefund = {
  id: string; merchant: string; order_id: string; amount_minor: Minor; status: string; provider_refund_id: string | null; payment_id: string | null;
  tender: "stripe" | "gift_card"; created: number;
};
export type CommerceSet = { merchants: string[]; orders: CommerceOrder[]; payment_transactions: CommerceTransaction[]; refunds: CommerceRefund[] };

export type Snapshot = { format: typeof SNAPSHOT_FORMAT; version: typeof SNAPSHOT_VERSION; provider: ProviderSet | null; commerce: CommerceSet | null; ledger: null };

const MINOR = /^\d+$/;
export const minor = (value: unknown, what: string): Minor => {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !MINOR.test(text)) throw new Error(`${what} is not a whole number of minor units: ${String(value)}`);
  return text;
};
const intentOf = (value: unknown): string | null =>
  typeof value === "string" ? value : value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An org id as Postgres prints a uuid (lowercase), so ids from the command line, the database and a listing compare equal. */
export function canonicalOrg(id: string): string {
  const lower = id.trim().toLowerCase();
  if (!UUID.test(lower)) throw new Error(`Org ${JSON.stringify(id)} is not a uuid`);
  return lower;
}

/** The tables the export reads. Under row-level security a session sees only the org bound in app.org_id. */
const READ_TABLES = ["base.orgs", "base.cm__orders", "base.cm__payment_transactions", "base.cm__refunds", "base.cm__provider_events"];

/** Why row-level security would hide rows of `orgs` from this session, or null when it hides none. */
async function rowsHidden(client: pg.ClientBase, orgs: readonly string[]): Promise<string | null> {
  const { rows: [r] } = await client.query(
    `SELECT array_agg(t) FILTER (WHERE row_security_active(t::regclass)) AS tables, nullif(current_setting('app.org_id', true), '') AS bound
     FROM unnest($1::text[]) t`, [READ_TABLES]);
  const tables: string[] = r.tables ?? [];
  if (tables.length === 0 || (orgs.length === 1 && r.bound === orgs[0])) return null;
  return `row-level security applies to ${tables.join(", ")} for this session and app.org_id is ${r.bound ?? "unset"}, so rows of ${orgs.join(", ")} would be hidden. `
    + "Run the export as a role that bypasses row security, or for one org with app.org_id bound to it.";
}

/** Reads the Commerce set and the stored-event provider records of `orgs` in one read-only transaction. Every org must name a shop. */
export async function readSnapshot(client: pg.ClientBase, orgs: readonly string[]): Promise<{ commerce: CommerceSet; storedProvider: Pick<ProviderSet, "payments" | "refunds"> }> {
  if (orgs.length === 0) throw new Error("Name at least one org");
  orgs = [...new Set(orgs.map(canonicalOrg))];
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const hidden = await rowsHidden(client, orgs);
    if (hidden) throw new Error(`Refusing to export: ${hidden}`);
    const { rows: shops } = await client.query("SELECT id::text FROM base.orgs WHERE id = ANY($1::uuid[])", [orgs]);
    const unknown = orgs.filter((o) => !shops.some((s) => s.id === o));
    if (unknown.length) throw new Error(`No shop has the org id ${unknown.join(", ")}`);
    const orders = await client.query(
      `SELECT org_id::text, id::text, number, currency, total_minor::text, captured_minor::text, refunded_minor::text, stripe_payment_intent_id
       FROM base.cm__orders WHERE org_id = ANY($1::uuid[]) ORDER BY org_id, id`, [orgs]);
    // The payment id of a sale or capture: the provider payment id when it is a payment intent, else the object id when it is one, else the
    // order's own payment intent when the row is the order's own checkout (an edit's payment link has a session and an intent of its own).
    const transactions = await client.query(
      `SELECT t.org_id::text, t.id::text, t.order_id::text, t.kind, t.status, t.provider, t.amount_minor::text, t.currency, t.stripe_object_id,
              floor(extract(epoch FROM t.created_at))::bigint::text AS created,
              CASE WHEN t.kind IN ('sale', 'capture') AND t.provider = 'stripe' THEN coalesce(
                CASE WHEN starts_with(t.provider_payment_id, 'pi_') THEN t.provider_payment_id END,
                CASE WHEN starts_with(t.stripe_object_id, 'pi_') THEN t.stripe_object_id END,
                CASE WHEN t.stripe_session_id IS NULL OR t.stripe_session_id = o.stripe_checkout_session_id THEN o.stripe_payment_intent_id END) END AS payment_id
       FROM base.cm__payment_transactions t JOIN base.cm__orders o ON o.org_id = t.org_id AND o.id = t.order_id
       WHERE t.org_id = ANY($1::uuid[]) ORDER BY t.org_id, t.id`, [orgs]);
    const refunds = await client.query(
      `SELECT r.org_id::text, r.id::text, r.order_id::text, r.amount_minor::text, r.status, r.stripe_refund_id,
              floor(extract(epoch FROM r.created_at))::bigint::text AS created,
              coalesce(r.payment_intent, o.stripe_payment_intent_id) AS payment_id, r.gift_transaction_id IS NOT NULL AS gift
       FROM base.cm__refunds r JOIN base.cm__orders o ON o.org_id = r.org_id AND o.id = r.order_id
       WHERE r.org_id = ANY($1::uuid[]) ORDER BY r.org_id, r.id`, [orgs]);
    // Paid checkout sessions: one capture of amount_total in the session's currency, under its payment intent.
    const sessions = await client.query(
      `SELECT DISTINCT ON (org_id, payload #>> '{data,object,payment_intent}') org_id::text, payload #> '{data,object}' AS object
       FROM base.cm__provider_events
       WHERE org_id = ANY($1::uuid[]) AND provider = 'stripe' AND type IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')
         AND payload #>> '{data,object,payment_status}' = 'paid' AND payload #>> '{data,object,payment_intent}' IS NOT NULL
       ORDER BY org_id, payload #>> '{data,object,payment_intent}', received_at DESC, event_id`, [orgs]);
    // Refund objects: each refund event's own object, and the refunds a charge.refunded event lists. The latest event of each refund wins.
    const refundObjects = await client.query(
      `SELECT DISTINCT ON (org_id, refund ->> 'id') org_id::text, refund, coalesce(charge_intent, refund -> 'payment_intent') AS intent, charge_currency
       FROM (
         SELECT org_id, received_at, event_id, payload #> '{data,object}' AS refund, NULL::jsonb AS charge_intent, NULL::text AS charge_currency
         FROM base.cm__provider_events
         WHERE org_id = ANY($1::uuid[]) AND provider = 'stripe' AND type IN ('refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated')
         UNION ALL
         SELECT e.org_id, e.received_at, e.event_id, r.value, e.payload #> '{data,object,payment_intent}', e.payload #>> '{data,object,currency}'
         FROM base.cm__provider_events e, jsonb_array_elements(coalesce(e.payload #> '{data,object,refunds,data}', '[]'::jsonb)) r
         WHERE e.org_id = ANY($1::uuid[]) AND e.provider = 'stripe' AND e.type = 'charge.refunded'
       ) x
       WHERE refund ->> 'id' IS NOT NULL
       ORDER BY org_id, refund ->> 'id', received_at DESC, event_id`, [orgs]);
    await client.query("COMMIT");
    return {
      commerce: {
        merchants: [...orgs].sort(),
        orders: orders.rows.map((r) => ({
          id: r.id, merchant: r.org_id, number: r.number, currency: r.currency, total_minor: minor(r.total_minor, "order total"),
          captured_minor: minor(r.captured_minor, "order captured"), refunded_minor: minor(r.refunded_minor, "order refunded"), payment_id: r.stripe_payment_intent_id,
        })),
        payment_transactions: transactions.rows.map((r) => ({
          id: r.id, merchant: r.org_id, order_id: r.order_id, kind: r.kind, status: r.status, provider: r.provider, amount_minor: minor(r.amount_minor, "transaction amount"),
          currency: r.currency, provider_object_id: r.stripe_object_id, payment_id: r.payment_id, created: Number(r.created),
        })),
        refunds: refunds.rows.map((r) => ({
          id: r.id, merchant: r.org_id, order_id: r.order_id, amount_minor: minor(r.amount_minor, "refund amount"), status: r.status,
          provider_refund_id: r.stripe_refund_id, payment_id: r.payment_id, tender: r.gift ? "gift_card" : "stripe", created: Number(r.created),
        })),
      },
      storedProvider: {
        payments: sessions.rows.map((r) => ({
          id: r.object.payment_intent, merchant: r.org_id, currency: String(r.object.currency).toUpperCase(),
          captured_minor: minor(r.object.amount_total, "session amount_total"), status: "succeeded", source: "stored_event" as const,
        })),
        refunds: refundObjects.rows.flatMap((r) => {
          const paymentId = intentOf(r.intent);
          const currency = r.refund.currency ?? r.charge_currency;
          if (!paymentId || typeof currency !== "string") return [];
          return [{
            id: r.refund.id, merchant: r.org_id, payment_id: paymentId, currency: currency.toUpperCase(), amount_minor: minor(r.refund.amount, "refund amount"),
            status: r.refund.status ?? "succeeded", source: "stored_event" as const,
          }];
        }),
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Parses a provider export file: a snapshot whose provider set is filled and whose commerce set is null. Every record is marked provider_export. */
export function parseProviderExport(text: string): ProviderSet {
  const file = JSON.parse(text) as Partial<Snapshot>;
  if (file.format !== SNAPSHOT_FORMAT || file.version !== SNAPSHOT_VERSION) throw new Error(`A provider export must be a ${SNAPSHOT_FORMAT} version ${SNAPSHOT_VERSION} file`);
  if (!file.provider || file.commerce) throw new Error("A provider export holds a provider set and no commerce set");
  const p = file.provider;
  return {
    name: "stripe",
    merchants: [...new Set(p.merchants.map(canonicalOrg))].sort(),
    period: p.period ?? null,
    payments: p.payments.map((x) => ({ ...x, merchant: canonicalOrg(x.merchant), captured_minor: minor(x.captured_minor, `payment ${x.id}`), source: "provider_export" })),
    refunds: p.refunds.map((x) => ({ ...x, merchant: canonicalOrg(x.merchant), amount_minor: minor(x.amount_minor, `refund ${x.id}`), source: "provider_export" })),
    unattributed: p.unattributed ?? [],
  };
}

/** The snapshot of `orgs`: the Commerce set, and the provider set of stored events plus the provider export when one is given. */
export async function exportSnapshot(client: pg.ClientBase, orgIds: readonly string[], providerExport: ProviderSet | null): Promise<Snapshot> {
  const { commerce, storedProvider } = await readSnapshot(client, orgIds);
  const orgs = commerce.merchants;
  const provider: ProviderSet = {
    name: "stripe",
    merchants: providerExport ? providerExport.merchants.filter((m) => orgs.includes(m)) : [],
    period: providerExport?.period ?? null,
    payments: [...storedProvider.payments, ...(providerExport?.payments.filter((p) => orgs.includes(p.merchant)) ?? [])],
    refunds: [...storedProvider.refunds, ...(providerExport?.refunds.filter((r) => orgs.includes(r.merchant)) ?? [])],
    unattributed: providerExport?.unattributed ?? [],
  };
  return { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, provider, commerce, ledger: null };
}

/** Node's JSON.rawJSON (Node 21+), which the TypeScript lib this repo targets does not declare yet. */
const rawJSON = (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON;

/** The snapshot as JSON text: every amount an integer literal written from its exact decimal text. */
export function snapshotJson(snapshot: Snapshot): string {
  return JSON.stringify(snapshot, (key, value) => (key.endsWith("_minor") && typeof value === "string" ? rawJSON(value) : value), 2);
}
