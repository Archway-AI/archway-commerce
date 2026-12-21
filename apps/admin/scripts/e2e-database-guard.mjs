// The one rule for which database an admin e2e run may drop, reset and fill. Every e2e engine script and runner uses it, so a new lane or a reviewer
// never edits a guard: name the database commerce_t_<lane-or-reviewer>_<purpose> (for example commerce_t_setd3_e2e) and run it on this machine.
//
//   host   loopback only: 127.0.0.1, localhost or ::1;
//   name   ^commerce_t_[a-z0-9_]+$, or one of the older lane names in LEGACY_NAMES, which stay so that runs that already started keep working.
//
// Never accepted: commerce, postgres, template0, template1, any other name, any other host, and a URL whose query moves the host or the database
// (libpq reads ?host= and ?dbname=, also when a key is percent-encoded), a URL whose authority libpq and a URL parser read differently (a list of hosts
// with a comma, more than one "@"), and a URL with a "/" or a "#" after the database name. The last one matters because scripts/db-reset.sh used to take
// the name to drop from the text after the last "/" of the whole URL: ?application_name=/commerce passed this guard as commerce_t_x and dropped "commerce".
// Run as a script it checks DATABASE_URL, exits 1 with the reason, and on success prints the validated name (and only the name) on one line:
// `E2E_DB_NAME="$(node scripts/e2e-database-guard.mjs)" || exit 1`. The runners hand that exact name to `sh scripts/db-reset.sh "$E2E_DB_NAME"`,
// which refuses when the name it would drop is another one. The URL is read from the environment and never printed, because it carries the password.
import { fileURLToPath } from "node:url";

export const RULE = "the host must be 127.0.0.1, localhost or ::1, and the database name must match ^commerce_t_[a-z0-9_]+$ (commerce_t_<lane-or-reviewer>_<purpose>, for example commerce_t_setd3_e2e)";

/** Older lane names, kept whole. A new lane uses commerce_t_ and adds nothing here. */
export const LEGACY_NAMES = [
  /^commerce_(?:setx|setx3|set2)(?:_[a-z0-9]+)*$/,
  /^commerce_snav_setx$/,
  /^commerce_snav1(?:_[a-z0-9]+)*$/,
  /^commerce_snav2_ui(?:_[a-z0-9]+)?$/,
  /^commerce_snavm(?:_[a-z0-9]+)*$/,
  /^commerce_setd(?:_[a-z0-9]+)*$/,
  /^commerce_setd1(?:_[a-z0-9]+)*$/,
  /^commerce_setd2(?:_[a-z0-9]+)*$/,
  /^commerce_vsetd(?:_[a-z0-9]+)*$/,
];

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const CURRENT_NAME = /^commerce_t_[a-z0-9_]+$/;

/** `{ ok: true, name }` when the URL names a database an e2e run may reset, else `{ ok: false, reason }`. The reason never holds the URL. */
export function checkE2eDatabaseUrl(url) {
  if (typeof url !== "string" || !url) return { ok: false, reason: "DATABASE_URL is not set" };
  let parsed;
  try { parsed = new URL(url); } catch { return { ok: false, reason: "DATABASE_URL is not a URL" }; }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return { ok: false, reason: "DATABASE_URL is not a postgres URL" };
  if (!LOOPBACK.has(parsed.hostname)) return { ok: false, reason: `the host is ${parsed.hostname || "not given"}` };
  for (const param of ["host", "hostaddr", "dbname", "service"]) {
    if (parsed.searchParams.has(param)) return { ok: false, reason: `the URL sets ${param} in its query` };
  }
  // libpq splits the authority itself, and not as a URL parser does: a comma makes a list of hosts, and it takes the first "@" for the end of the user. A
  // parser takes the last "@" and one host, so a URL with either can name a loopback host here and another one there. Neither belongs in a test URL.
  const authority = url.slice(url.indexOf("://") + 3).split(/[/?#]/, 1)[0];
  if (authority.includes(",")) return { ok: false, reason: "the URL lists more than one host" };
  if (authority.split("@").length > 2) return { ok: false, reason: "the URL holds more than one @ before the database name" };
  // libpq decodes a query key, so ?h%6Fst= moves the host and passes the check above. A percent sign in a key is refused (in a value it stays allowed).
  for (const pair of parsed.search.slice(1).split("&")) {
    if (pair.split("=", 1)[0].includes("%")) return { ok: false, reason: "a key of the URL's query is percent-encoded" };
  }
  // After the name only a query may follow, and nothing in it may hold a "/" or a "#": a reader that splits the URL as text would take that for the name.
  if (url.includes("#")) return { ok: false, reason: "the URL holds a # after the database name" };
  if (parsed.search.includes("/")) return { ok: false, reason: "the URL holds a / after the database name" };
  const raw = parsed.pathname.slice(1);
  let name;
  try { name = decodeURIComponent(raw); } catch { return { ok: false, reason: "the database name is not valid" }; }
  // A percent-encoded name is not the name a shell reads from the same URL.
  if (name !== raw) return { ok: false, reason: "the database name is percent-encoded" };
  if (CURRENT_NAME.test(name) || LEGACY_NAMES.some((re) => re.test(name))) return { ok: true, name };
  return { ok: false, reason: `the database name is ${name || "empty"}` };
}

/** Throws, with the rule in the message, unless the URL names a database an e2e run may reset. Returns the database name. */
export function assertE2eDatabase(url = process.env.DATABASE_URL) {
  const result = checkE2eDatabaseUrl(url);
  if (!result.ok) throw new Error(`Refusing to use this database: ${result.reason}. The rule: ${RULE}.`);
  return result.name;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { console.log(assertE2eDatabase()); } catch (error) { console.error(`[e2e] ${error.message}`); process.exit(1); }
}
