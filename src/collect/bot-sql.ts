// The SQL side of collect/bots.ts, and the one rule for which cm__events rows make a session: reports/reports.ts sessionsOverTime and
// collect/metrics.ts site_traffic/sessions both read it, so the Analytics overview, the sessions report and the briefing agree.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { BOT_LOOKALIKES, BOT_USER_AGENT_PATTERN } from "./bots.ts";

// Every character String.prototype.trim strips (ECMAScript WhiteSpace and LineTerminator); PostgreSQL's one-argument btrim strips only spaces.
const WS = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const trimmed = (v: SQL): SQL => sql`nullif(btrim(${v}, ${WS}), '')`;

/**
 * The agent an event row names for itself, trimmed and cut to 512 characters as isBotUserAgent(eventUserAgent(context)) reads it: the pixel's
 * `context.navigator.userAgent`, else (when that is absent, empty or blank) a flat `context.userAgent`, or null.
 */
export const eventUserAgentSql = (alias: string): SQL =>
  sql`left(coalesce(${trimmed(sql`${sql.raw(alias)}.context -> 'navigator' ->> 'userAgent'`)}, ${trimmed(sql`${sql.raw(alias)}.context ->> 'userAgent'`)}), 512)`;

/** True when the row's agent is a bot by collect/bots.ts isBotUserAgent. A row with no agent is not. */
export const isBotEventSql = (alias: string): SQL =>
  sql`coalesce(regexp_replace(${eventUserAgentSql(alias)}, ${BOT_LOOKALIKES}, '', 'gi') ~* ${BOT_USER_AGENT_PATTERN}, false)`;

/**
 * The rows of `alias` (a cm__events row) that make a session: a session id, no bot agent, and either the shopper's browser (the pixel) or the
 * server's own record of a purchase the browser did not report (the pixel was blocked or never loaded; serverevents/dispatch.ts gives that row the
 * browser's session id when it has one, else a `srv:` id). A browser and a server row of one session share its id, so a distinct count holds it once.
 */
export const sessionEventSql = (alias: string): SQL => {
  const a = sql.raw(alias);
  return sql`${a}.session_id is not null and ${a}.session_id <> '' and not ${isBotEventSql(alias)}
    and (${a}.source = 'browser' or (${a}.source = 'server' and not exists (
      select 1 from base.cm__events twin where twin.org_id = ${a}.org_id and twin.source = 'browser' and twin.event_id = ${a}.event_id)))`;
};
