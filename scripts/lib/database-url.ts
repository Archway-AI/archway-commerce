import { createRequire } from "node:module";

// The one connection the migration chain's commands use: the runner (scripts/db-migrate-remote.ts), the preflight and the repair
// (scripts/number-money-timeline.ts). The direct connection when it is set, else DATABASE_URL, so the preflight checks the role the runner
// connects as (Codex TAXREV8 P1: they read different variables and could connect as different roles).
export function migrationDatabaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.DATABASE_URL_UNPOOLED || env.DATABASE_URL || undefined;
}

// The parser the driver itself runs on a connection string (pg/lib/connection-parameters.js requires it), loaded through pg so it is the version
// pg resolves: the target checked here is the target the driver connects to, for every spelling (a repeated
// `host` option, where the last one wins).
const parse = createRequire(createRequire(import.meta.url).resolve("pg"))("pg-connection-string").parse as
  (url: string) => { host?: string | null; hostaddr?: string; database?: string | null };

/** A host as DNS and --expect-host read it: no IPv6 brackets, lower case. A socket directory (a host that starts with /) is a path: kept as written. */
export const normalHost = (host: string) => host.startsWith("/") ? host : host.replace(/^\[(.+)\]$/, "$1").toLowerCase();

/** --expect-host names the target host: a socket directory in full and in its own case; a DNS name or IP literal (normalised) in full, or an endpoint name as its first label. */
export const hostMatches = (host: string, expectHost: string) => {
  if (host.startsWith("/") || expectHost.startsWith("/")) return host === expectHost;
  const expected = normalHost(expectHost);
  return host === expected || host.split(".")[0] === expected;
};

/**
 * The URL all three commands connect to, checked the same way before any of them connects, with the host and the
 * database the driver will use. No message here or in the three commands prints a value read from the URL: a URL with a malformed password
 * parses into pieces that can hold part of it (Codex TAXREV10 P2), so they name the variable and say which check failed. A pooled host (-pooler)
 * is refused: the runner holds a session-level advisory lock, and a pooler can hand the lock and the statements to different server sessions. The
 * host checked is the driver's (its `host` option, else the URL's host, else PGHOST, else localhost: pg's own order), and `hostaddr` too.
 */
export function migrationTarget(env: Record<string, string | undefined> = process.env): { url: string; variable: string; host: string; database: string } {
  const url = migrationDatabaseUrl(env);
  if (!url) throw new Error("Set DATABASE_URL_UNPOOLED or DATABASE_URL (the direct connection the migration runner uses)");
  const variable = env.DATABASE_URL_UNPOOLED ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(url);
  } catch (error) {
    // The driver's parser reads the TLS files the URL names (sslrootcert, sslcert, sslkey): a file it cannot read is not a URL problem.
    if (fileError(error)) throw new Error(unreachable(variable, error));
    throw new Error(`${variable} is not a valid URL (its value is not printed): percent-encode reserved characters such as / # ? @ in its user name and password.`);
  }
  // The driver takes an sslmode it does not know as TLS on (pg-connection-string), so a typo reads as a TLS failure: name it (TAXREC15 item 7).
  const sslmode = (parsed as { sslmode?: string }).sslmode;
  if (sslmode !== undefined && !SSLMODES.includes(sslmode)) {
    throw new Error(`${variable} names an sslmode the driver does not accept (its value is not printed): use ${SSLMODES.slice(0, -1).join(", ")} or ${SSLMODES.at(-1)}.`);
  }
  const host = normalHost(parsed.host || env.PGHOST || "localhost");
  for (const named of [host, parsed.hostaddr?.toLowerCase()]) {
    if (named && /-pooler(\.|$)/.test(named)) {
      throw new Error(`Refusing to run: the host ${variable} connects to is a pooled connection (-pooler), and the migration lock is held per session. Use the direct connection string (Neon: DATABASE_URL_UNPOOLED).`);
    }
  }
  return { url, variable, host, database: parsed.database ?? "" };
}

/** The sslmode values pg-connection-string acts on. */
const SSLMODES = ["disable", "prefer", "require", "verify-ca", "verify-full", "no-verify"];

type DriverError = { code?: unknown; syscall?: unknown; message?: unknown };
const fileError = (error: unknown) => (error as DriverError)?.syscall === "open";
const messageOf = (error: unknown) => String((error as DriverError)?.message ?? "");

/**
 * The checks a connection can fail that the code alone does not name, each with fixed words: the driver's message for them carries a path or a
 * value from the URL, so it is matched here and never printed.
 */
const CHECKS: [(error: unknown) => boolean, string][] = [
  [fileError, "the TLS root certificate file could not be read (or the sslcert or sslkey file it names)"],
  [(error) => /does not support SSL/i.test(messageOf(error)), "the server does not support TLS"],
  [(error) => /^Invalid \w+ value/.test(messageOf(error)), "a connection setting it gives is not valid"],
  [(error) => /^SASL: .*password must be a string/.test(messageOf(error)), "the server asked for a password and the URL gives none"],
];

/** One sentence: the variable, the failed check when it is known, and the error's code when it is a code (never a value read from the URL). */
function unreachable(variable: string, error: unknown): string {
  const check = CHECKS.find(([matches]) => matches(error))?.[1];
  const code = (error as DriverError)?.code;
  const coded = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
  return `Could not connect to the database ${variable} names${check ? `: ${check}` : ""}${coded}; the error is not printed, as it can carry parts of the URL.`;
}

/**
 * Makes the client and connects it, or fails with unreachable's sentence: the driver checks some settings when the client is constructed (an
 * invalid sslnegotiation, a TLS file it reads), before any connection, and its error carries the value (Codex TAXREV12 P2).
 */
export async function openTarget<C extends { connect(): Promise<unknown> }>(make: () => C, variable: string): Promise<C> {
  try {
    const client = make();
    await client.connect();
    return client;
  } catch (error) {
    throw new Error(unreachable(variable, error));
  }
}
