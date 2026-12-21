// A code discount's extra codes (db/0738), Shopify's discountRedeemCodeBulkAdd and discountCodeRedeemCodeBulkDelete. Each function runs inside
// the governed action's one transaction and locks the discount row, so two bulk writes to one discount run one after the other.
// A bulk add judges every code on its own: a bad or taken code is refused with its own error and the rest are added. Shopify runs the add as a job;
// here it finishes inside the call, so the creation is stored done.
import { randomUUIDv7 } from "node:crypto";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { discountCodes, discountRedeemCodeBulkCreations, discountRedeemCodes } from "../db/schema.ts";
import type { BulkCodeResult } from "../db/schema.ts";
import { uuid, WriteError } from "./input.ts";

/** Shopify's `codes` argument: "Maximum: 250 codes." */
export const MAX_BULK_CODES = 250;
/** The most codes one discount holds (Shopify: up to 20,000,000 unique codes per discount). */
export const MAX_DISCOUNT_CODES = 20_000_000;
const MAX_CODE_LENGTH = 255;

/** Shopify's answer for a discountId that names no code discount of this shop. */
export const NO_CODE_DISCOUNT = "Code discount does not exist.";

type CodeError = BulkCodeResult["errors"][number];
const refuse = (code: CodeError["code"], message: string): CodeError => ({ field: ["code"], message, code });
const REPEATED = refuse(null, "Codes must be unique within BulkDiscountCodeCreation");
const TAKEN = refuse("TAKEN", "Code must be unique. Please try a different code.");

/** What a code is refused for before the shop is asked, or null. `sent` is the code as sent; `stored` as the database keeps it (trimmed, upper case). */
function shapeError(sent: string, stored: string): CodeError | null {
  if (/[\r\n]/.test(sent)) return refuse("INVALID", "Code can't contain a line break");
  // As discountCodeBasicCreate (pricing-input.ts): outside ASCII a code is stored as no shopper types it (maße as MASSE), or shares a lower case
  // with another code (U+212A KELVIN SIGN and K), and the cart, which matches a code in both cases, would not find it.
  if (/[^\x00-\x7F]/.test(sent)) return refuse("INVALID", "Code can only contain ASCII characters");
  if (stored === "") return refuse("BLANK", "Code can't be blank");
  if ([...stored].length > MAX_CODE_LENGTH) return refuse("TOO_LONG", `Code is too long (maximum is ${MAX_CODE_LENGTH} characters)`);
  return null;
}

/** The codes of a bulk add, as the route and the executor read them: a list of at most MAX_BULK_CODES strings. */
export function codesInput(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new WriteError(400, "codes must be a list of strings");
  if (value.length > MAX_BULK_CODES) throw new WriteError(400, `Provide at most ${MAX_BULK_CODES} codes`, [{ field: ["codes"], message: `Provide at most ${MAX_BULK_CODES} codes`, code: "TOO_MANY_ARGUMENTS" }]);
  return value;
}

/** The redeem code ids of a bulk delete. */
export function codeIdsInput(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new WriteError(400, "ids must be a list of one or more ids");
  return value.map((v, i) => uuid(v, `ids[${i}]`));
}

async function lockCodeDiscount(tx: Tx, orgId: string, discountId: string) {
  const [row] = await tx.select({ id: discountCodes.id }).from(discountCodes)
    .where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, discountId), eq(discountCodes.method, "code"))).for("no key update");
  if (!row) throw new WriteError(404, NO_CODE_DISCOUNT, [{ field: ["discountId"], message: NO_CODE_DISCOUNT, code: "INVALID" }]);
}

export type BulkCreationRow = typeof discountRedeemCodeBulkCreations.$inferSelect;

/** Adds `codes` to the code discount `discountId`, in one statement, and records the creation with each code's result. */
export async function addRedeemCodes(tx: Tx, orgId: string, discountId: string, codes: readonly string[]): Promise<BulkCreationRow> {
  await lockCodeDiscount(tx, orgId, discountId);
  // The shop's code lock (db/0738's trigger takes the same one) before the read: a code another writer makes is either seen here or waits for this add.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('cm__discount_code:' || ${orgId}::text, 0))`);
  // Upper case as every lookup of a code does it (src/cart/store.ts) and as a discount's first code is stored (pricing-input.ts).
  const stored = codes.map((code) => code.trim().toUpperCase());
  const taken = stored.length ? await tx.execute<{ code: string }>(sql`
    select code from base.cm__discount_codes where org_id = ${orgId} and code = any(${sql.param(stored)}::text[])
    union all
    select code from base.cm__discount_redeem_codes where org_id = ${orgId} and code = any(${sql.param(stored)}::text[])`) : { rows: [] };
  const held = await tx.select({ n: count() }).from(discountRedeemCodes).where(and(eq(discountRedeemCodes.orgId, orgId), eq(discountRedeemCodes.discountId, discountId)));
  const takenCodes = new Set(taken.rows.map((r) => r.code));
  // The discount's own first code counts as one of its codes.
  let room = MAX_DISCOUNT_CODES - 1 - held[0].n;

  // Ids in the order the codes were sent: a discount's codes page by id, and uuidv7s made in one millisecond are not in order by themselves.
  const ids = stored.map(() => randomUUIDv7()).sort();
  const seen = new Set<string>();
  const results: BulkCodeResult[] = stored.map((code, i) => {
    const error = shapeError(codes[i], code) ?? (seen.has(code) ? REPEATED : takenCodes.has(code) ? TAKEN : null);
    seen.add(code);
    if (!error && room <= 0) return { code: codes[i], redeemCodeId: null, errors: [refuse("EXCEEDED_MAX", `A discount holds at most ${MAX_DISCOUNT_CODES} codes`)] };
    if (!error) room--;
    return { code: codes[i], redeemCodeId: error ? null : ids[i], errors: error ? [error] : [] };
  });

  const creationId = randomUUIDv7();
  const accepted = results.flatMap((r, i) => (r.redeemCodeId ? [{ orgId, id: r.redeemCodeId, discountId, code: stored[i], bulkCreationId: creationId }] : []));
  // A code another shop writer took since the read above is skipped by the unique index and refused here as taken.
  const inserted = accepted.length
    ? new Set((await tx.insert(discountRedeemCodes).values(accepted).onConflictDoNothing({ target: [discountRedeemCodes.orgId, discountRedeemCodes.code] })
      .returning({ id: discountRedeemCodes.id })).map((r) => r.id))
    : new Set<string>();
  for (const r of results) {
    if (r.redeemCodeId && !inserted.has(r.redeemCodeId)) Object.assign(r, { redeemCodeId: null, errors: [TAKEN] });
  }

  const importedCount = results.filter((r) => r.redeemCodeId).length;
  const [creation] = await tx.insert(discountRedeemCodeBulkCreations).values({
    orgId, id: creationId, discountId, codesCount: results.length, importedCount, failedCount: results.length - importedCount, done: true, codes: results,
  }).returning();
  return creation;
}

/**
 * Deletes the discount's bulk-added codes named by `ids`, all or none. The discount's first code is the discount's own and is not deleted here.
 * A code that an open checkout or a not-cancelled order's checkout carries is refused: its use is given back by the code's text (countCodeUse),
 * so the code deleted and added again would take that use back and be used past its limit.
 */
export async function deleteRedeemCodes(tx: Tx, orgId: string, discountId: string, ids: readonly string[]) {
  await lockCodeDiscount(tx, orgId, discountId);
  if (ids.includes(discountId)) throw new WriteError(400, "The discount's first code can't be deleted; delete the discount instead", [{ field: ["ids"], message: "The discount's first code can't be deleted; delete the discount instead", code: "INVALID" }]);
  const unique = [...new Set(ids)];
  const rows = await tx.select({ id: discountRedeemCodes.id, code: discountRedeemCodes.code }).from(discountRedeemCodes)
    .where(and(eq(discountRedeemCodes.orgId, orgId), eq(discountRedeemCodes.discountId, discountId), inArray(discountRedeemCodes.id, unique))).for("update");
  if (rows.length !== unique.length) throw new WriteError(404, "A code id is not a code of this discount", [{ field: ["ids"], message: "A code id is not a code of this discount", code: "INVALID" }]);
  const codes = rows.map((r) => r.code);
  const carried = await tx.execute<{ code: string }>(sql`
    select distinct c.code from base.cm__checkouts k cross join unnest(k.discount_codes) c(code)
    where k.org_id = ${orgId} and k.discount_codes && ${sql.param(codes)}::text[] and c.code = any(${sql.param(codes)}::text[])
      and (k.status = 'open' or exists (select 1 from base.cm__orders o where o.org_id = k.org_id and o.checkout_id = k.id and o.status <> 'cancelled'))`);
  const inUse = new Set(carried.rows.map((r) => r.code));
  const codeOf = new Map(rows.map((r) => [r.id, r.code]));
  const refusals = ids.flatMap((id, i) => {
    const code = codeOf.get(id)!;
    return inUse.has(code) ? [{ field: ["ids", String(i)], message: `Code ${code} can't be deleted: an open checkout or an order still uses it`, code: "INVALID" }] : [];
  });
  if (refusals.length) throw new WriteError(409, refusals[0].message, refusals);
  await tx.delete(discountRedeemCodes).where(and(eq(discountRedeemCodes.orgId, orgId), inArray(discountRedeemCodes.id, unique)));
  return { discountId, deletedCount: rows.length };
}

export async function getBulkCreation(db: Db, orgId: string, id: string): Promise<BulkCreationRow | undefined> {
  return withOrg(orgId, async () => {
    const [row] = await db.select().from(discountRedeemCodeBulkCreations).where(and(eq(discountRedeemCodeBulkCreations.orgId, orgId), eq(discountRedeemCodeBulkCreations.id, id)));
    return row;
  });
}
