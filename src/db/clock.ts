// Single source of truth for comparing rows stamped by Postgres now() against the current time.
// The process clock can skew from the database clock, so production queries use clock_timestamp() and only tests pin a Date.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

export const dbNow = (pinned?: Date): SQL => (pinned ? sql`${pinned}::timestamptz` : sql`clock_timestamp()`);
