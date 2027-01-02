// append(tx, orgId, orderId, command): the one writer of the order money ledger (LEDGER-DESIGN v3.2, 3.2). Step 1: nothing calls it
// outside tests; step 2 calls it from every write site in the same transaction as today's rows.
// In order: lock the order; decide replay on the command row before planning; plan; insert the group with its shop amounts; open and
// close flags; insert the command row; write financial_status. The caller owns the transaction, so the command row and the group
// commit together or not at all.
import { randomUUID } from "node:crypto";
import { BLANK, derive, plan, shopAmounts, commandHash, type Command, type Entry, type Header } from "./ledger.ts";

/** What append needs from a transaction-bound client (a pg PoolClient inside BEGIN). */
export type Sql = { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export class ReplayConflict extends Error {
  readonly code = "replay_conflict";
  readonly groupKey: string;
  constructor(groupKey: string) { super(`replay_conflict: key ${groupKey} was recorded with other inputs`); this.groupKey = groupKey; }
}

export type FlagRow = { rule: string; opened_seq: number; closed_seq: number | null; resolution: string | null };
export type AppendResult =
  | { replayed: true; entries: Entry[] }
  | { replayed: false; entries: Entry[]; issued?: bigint; cap?: bigint | null }
  | { refused: { code: string; message: string } };

const COLUMNS = Object.keys(BLANK).filter((k) => k !== "shop_run") as (keyof Entry)[];
const BIG = new Set(["amount_minor", "tax_minor", "included_tax_minor", "shop_amount_minor", "shop_tax_minor", "quantity"]);

/** Locks the order row for the money ledger (section 6). Locks by id and throws no person-facing error.
 * Lock order: the order row first, then the ledger rows. append takes this lock before it reads or inserts anything, and it is what
 * serialises appenders on one order. It is FOR NO KEY UPDATE: a child row of the order (a refund, an edit) takes a key-share lock on the
 * order through its foreign key, which FOR UPDATE conflicts with (two such transactions deadlock) and FOR NO KEY UPDATE does not.
 * A transaction that appends to several orders locks them all first with lockOrdersMoney. */
export async function lockOrderMoney(tx: Sql, orgId: string, orderId: string) {
  const { rows } = await tx.query("select 1 from base.cm__orders where org_id = $1 and id = $2 for no key update", [orgId, orderId]);
  if (!rows.length) throw new Error(`order ${orderId} not found`);
}

/** A uuid as Postgres prints it (lowercase), so the lock order and the org check agree with the database whatever case a caller used. */
const uuid = (id: string) => id.toLowerCase();

/** Locks several orders for the money ledger, in id order, before a transaction appends to any of them (section 6). Two transactions that
 * name the same orders in any order then take the locks in the same order and wait for each other instead of deadlocking. */
export async function lockOrdersMoney(tx: Sql, orgId: string, orderIds: readonly string[]) {
  for (const id of [...new Set(orderIds.map(uuid))].sort()) await lockOrderMoney(tx, orgId, id);
}

/** An entry row as the planner reads it: money and quantities as bigint, seqs as numbers, the hash as hex. */
export function entryOf(row: Record<string, unknown>): Entry {
  const e: Record<string, unknown> = { ...BLANK };
  for (const k of [...COLUMNS, "shop_run"]) {
    const v = row[k];
    e[k] = v == null ? null : BIG.has(k) ? BigInt(v as string | number) : k === "command_hash" ? (v as Buffer).toString("hex") : v;
  }
  return e as unknown as Entry;
}

export async function readEntries(tx: Sql, orgId: string, orderId: string): Promise<Entry[]> {
  const { rows } = await tx.query(
    `select ${[...COLUMNS, "shop_run"].join(", ")} from base.cm__order_money_entries where org_id = $1 and order_id = $2 order by seq`,
    [orgId, orderId]);
  return rows.map(entryOf);
}

/** The header the planner reads, from the order row; total is the sum of sale entries (2.5), set once the order is placed (its placement
 * command row exists, so a placement with no line has total 0, as the planner keeps it). An order with
 * an import source (cm__orders.source, 0015) keeps its stored financial status, as derive does for an imported header. */
export async function readHeader(tx: Sql, orgId: string, orderId: string, entries: Entry[]): Promise<Header> {
  const { rows: [o] } = await tx.query(
    `select currency, taxes_included, shop_currency, shop_total_minor::text as shop_total, exchange_rate::text as exchange_rate, status, source, financial_status,
            authorized_minor::text as authorized_minor,
            exists (select 1 from base.cm__order_payment_schedules s where s.org_id = $1 and s.order_id = $2 and s.status in ('pending', 'overdue')) as deferred_balance
     from base.cm__orders where org_id = $1 and id = $2`,
    [orgId, orderId]);
  const sales = entries.filter((e) => e.kind === "sale");
  const placed = sales.length > 0 || (await tx.query(
    "select 1 from base.cm__money_commands where org_id = $1 and order_id = $2 and command = 'place'", [orgId, orderId])).rows.length > 0;
  const total = placed ? sales.reduce((s, e) => s + e.amount_minor, 0n) : undefined;
  const shopCurrency = (o.shop_currency as string | null) ?? null;
  let exchangeRate = shopCurrency != null ? ((o.exchange_rate as string | null) ?? null) : null;
  let shopRateFromCommand = false;
  let shopAnchor: Header["shopAnchor"];
  if (shopCurrency != null && (total === 0n || total === undefined)) {
    const { rows: conv } = await tx.query(
      `select shop_exchange_rate::text as rate, shop_anchor_total_minor::text as total, shop_anchor_shop_minor::text as shop
       from base.cm__money_commands
       where org_id = $1 and order_id = $2
         and (shop_exchange_rate is not null or shop_anchor_total_minor is not null)`,
      [orgId, orderId]);
    const anchorRow = conv.find((r) => r.total != null);
    if (anchorRow) shopAnchor = { total: BigInt(anchorRow.total as string), shopTotal: BigInt(anchorRow.shop as string) };
    const rateRow = conv.find((r) => r.rate != null);
    if (rateRow) { exchangeRate = rateRow.rate as string; shopRateFromCommand = true; }
  }
  return {
    orderId, currency: o.currency as string, taxesIncluded: o.taxes_included as boolean, shopCurrency,
    shopTotal: o.shop_total == null ? undefined : BigInt(o.shop_total as string), exchangeRate, shopRateFromCommand, shopAnchor, cancelled: o.status === "cancelled",
    authorizedMinor: BigInt(o.authorized_minor as string),
    imported: o.source != null, importedStatus: o.financial_status as string, deferredBalance: o.deferred_balance as boolean,
    total,
  };
}

/** Under row-level security (db/activation/tenant_rls.sql) a transaction sees only the org bound in app.org_id. With no org, or another
 * one, bound, every read is empty and every rule query returns no row, so append refuses instead of answering "order not found". */
async function orgNotBound(tx: Sql, orgId: string): Promise<string | null> {
  const { rows: [r] } = await tx.query(
    "select row_security_active('base.cm__orders'::regclass) as rls, nullif(current_setting('app.org_id', true), '') as bound");
  return r.rls && (r.bound == null || uuid(r.bound as string) !== uuid(orgId)) ? `no org bound: row-level security is on for base.cm__orders and app.org_id is ${r.bound ?? "unset"}, not ${orgId}` : null;
}

/** First-touch placement helper (step 2A entry condition 2): locks the order and appends a placement marked origin = 'first_touch'
 * only if the order has neither a prior 'place' command nor any 'sale' entry. Idempotent under retries; returns null when already placed. */
export async function ensurePlaced(
  tx: Sql,
  orgId: string,
  orderId: string,
  buildPlacement: () => Command | Promise<Command>,
): Promise<AppendResult | null> {
  const unbound = await orgNotBound(tx, orgId);
  if (unbound) return { refused: { code: "no_org_bound", message: unbound } };
  await lockOrderMoney(tx, orgId, orderId);
  const { rows: [existing] } = await tx.query(
    `select exists (select 1 from base.cm__money_commands where org_id = $1 and order_id = $2 and command = 'place')
         or exists (select 1 from base.cm__order_money_entries where org_id = $1 and order_id = $2 and kind = 'sale') as placed`,
    [orgId, orderId]);
  if (existing?.placed) return null;
  const cmd = await buildPlacement();
  if (cmd == null || typeof cmd !== "object" || cmd.type !== "place") {
    return { refused: { code: "bad_command", message: "ensurePlaced requires a place command" } };
  }
  return append(tx, orgId, orderId, { ...cmd, origin: cmd.origin ?? "first_touch" });
}

export async function append(tx: Sql, orgId: string, orderId: string, cmd: Command): Promise<AppendResult> {
  if (cmd == null || typeof cmd !== "object") return { refused: { code: "bad_command", message: "the command is not an object" } };
  const unbound = await orgNotBound(tx, orgId);
  if (unbound) return { refused: { code: "no_org_bound", message: unbound } };
  await lockOrderMoney(tx, orgId, orderId);
  const hash = commandHash(cmd);
  // Replay, before anything else (3.2 step 2): the command row decides, so a command that wrote no entry replays too.
  const { rows: [recorded] } = await tx.query(
    "select command_hash from base.cm__money_commands where org_id = $1 and order_id = $2 and group_key = $3", [orgId, orderId, cmd.key]);
  if (recorded) {
    if ((recorded.command_hash as Buffer).toString("hex") !== hash) throw new ReplayConflict(cmd.key);
    return { replayed: true, entries: (await readEntries(tx, orgId, orderId)).filter((e) => e.group_key === cmd.key) };
  }
  const prior = await readEntries(tx, orgId, orderId);
  const header = await readHeader(tx, orgId, orderId, prior);
  const { rows: flagRows } = await tx.query(
    "select rule, opened_seq, closed_seq, resolution from base.cm__money_flags where org_id = $1 and order_id = $2", [orgId, orderId]);
  const p = plan(cmd, header, prior, flagRows as FlagRow[]);
  if ("refused" in p && p.refused) return { refused: p.refused };
  if (p.header) Object.assign(header, p.header);
  if (cmd.type === "place") header.total = p.entries.filter((e) => e.kind === "sale").reduce((s, e) => s + e.amount_minor, 0n);
  const fresh = shopAmounts(header, prior, p.entries.map((e) => ({ ...e, command_hash: hash })));
  for (const e of fresh) {
    const cols = COLUMNS.filter((k) => k !== "currency" && k !== "command_hash");
    await tx.query(
      `insert into base.cm__order_money_entries (org_id, order_id, id, currency, command_hash, ${cols.join(", ")})
       values ($1, $2, $3, $4, decode($5, 'hex'), ${cols.map((_, i) => `$${i + 6}`).join(", ")})`,
      [orgId, orderId, randomUUID(), header.currency, hash, ...cols.map((k) => { const v = e[k]; return typeof v === "bigint" ? v.toString() : v; })]);
  }
  // Flags (3.2 step 6): the plan names them; one open flag per rule (the partial unique index refuses a second).
  const lastSeq = prior.length + fresh.length;
  for (const f of p.flags) {
    const open = (flagRows as FlagRow[]).find((x) => x.rule === f.rule && x.closed_seq == null);
    if (f.op === "open" && !open)
      await tx.query("insert into base.cm__money_flags (org_id, id, order_id, rule, opened_seq) values ($1, $2, $3, $4, $5)",
        [orgId, randomUUID(), orderId, f.rule, lastSeq]);
    if (f.op === "close" && open)
      await tx.query(
        `update base.cm__money_flags set closed_seq = $4, closed_at = now(), closed_by_kind = 'entry', resolution = $5
         where org_id = $1 and order_id = $2 and rule = $3 and closed_at is null`, [orgId, orderId, f.rule, lastSeq, f.resolution]);
  }
  // The command row (1.4), in the same transaction as the group; a second row for the key fails on the primary key.
  const persistedRate = p.header?.shopRateFromCommand ? (p.header.exchangeRate ?? null) : null;
  const persistedAnchor = p.header?.shopAnchor ?? null;
  await tx.query(
    `insert into base.cm__money_commands
       (org_id, order_id, group_key, command_hash, command, first_seq, shop_exchange_rate, shop_anchor_total_minor, shop_anchor_shop_minor)
     values ($1, $2, $3, decode($4, 'hex'), $5, $6, $7::numeric, $8::bigint, $9::bigint)`,
    [orgId, orderId, cmd.key, hash, cmd.type, fresh.length ? fresh[0].group_seq : null,
      persistedRate, persistedAnchor ? persistedAnchor.total.toString() : null, persistedAnchor ? persistedAnchor.shopTotal.toString() : null]);
  await tx.query("update base.cm__orders set financial_status = $3 where org_id = $1 and id = $2",
    [orgId, orderId, derive(header, [...prior, ...fresh]).status]);
  return { replayed: false, entries: fresh, issued: p.issued, cap: p.cap };
}
