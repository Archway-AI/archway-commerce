// Runs scripts/check-invariants.sql, the one list of rules the money and stock tables must always satisfy.
// Used by the pressure suite after every scenario and by scripts/check-invariants.ts on any database.
import { readFileSync } from "node:fs";

export type Violation = { invariant: string; ref: string; detail: string };

const SQL = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");

/** Anything with pg's `query`: a Pool, a Client or a PoolClient. */
export type Queryer = { query(text: string): Promise<{ rows: unknown[] }> };

/** Every violated invariant in the database. An empty list means healthy. */
export async function checkInvariants(db: Queryer): Promise<Violation[]> {
  return (await db.query(SQL)).rows as Violation[];
}

export const formatViolations = (violations: Violation[]) => violations.map((v) => `${v.invariant}  ${v.ref}  ${v.detail}`).join("\n");
