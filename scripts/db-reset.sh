#!/bin/sh
# LOCAL AND TESTS ONLY. Recreates the database named in DATABASE_URL (default: commerce), loads migrations, and activates tenant RLS.
# Where: the local Docker Postgres container named by PG_CONTAINER (default archway-commerce-pg) when docker is installed; otherwise the
# server in DATABASE_URL through psql (the workbench droplets run Postgres directly). Only loopback hosts are accepted on that path.
# It keeps no migration ledger: a database made here is rebuilt, never upgraded. A hosted database is changed only by
# scripts/db-migrate-remote.ts, which applies each file once and records it.
# Usage: sh scripts/db-reset.sh [EXPECTED_NAME]
# EXPECTED_NAME is the database name a guard validated (apps/admin/scripts/e2e-database-guard.mjs prints it). When it is given, the script drops that
# database or nothing: it refuses when the name it reads from the URL is another one, and so does an empty name.
set -eu
die() { echo "refusing to reset: $*" >&2; exit 1; }
URL="${DATABASE_URL:-postgres://x/commerce}"
# The URL is read as scheme://authority/name?query. The name is the text between the first "/" after the authority and the first "?"; it is never "the text
# after the last /" of the whole URL, which ?application_name=/commerce or #/commerce would move. Nothing after the name may hold a "/" or a "#".
case "$URL" in postgres://*|postgresql://*) ;; *) die "DATABASE_URL is not a postgres URL" ;; esac
REST="${URL#*://}"
case "$REST" in */*) ;; *) die "the URL names no database" ;; esac
AUTHORITY="${REST%%/*}"
PATHQ="${REST#*/}"
# libpq splits the authority itself: a comma makes a list of hosts, and the first "@" ends the user. Neither is in a URL this script is given, because a reader
# that takes the last "@" and one host (the guard's URL parser) would not agree with libpq on which server is dropped.
case "$AUTHORITY" in *,*) die "the URL lists more than one host" ;; *@*@*) die "the URL holds more than one @ before the database name" ;; esac
case "$PATHQ" in *"#"*) die "the URL holds a # after the database name" ;; esac
DB="${PATHQ%%\?*}"
AFTER="${PATHQ#"$DB"}"
case "$AFTER" in */*) die "the URL holds a / after the database name" ;; esac
[ -n "$DB" ] || die "the URL names no database"
# libpq decodes a query key (?h%6Fst= is ?host=), which the check for host= below does not see. A percent sign in a key is refused; in a value it is fine.
QUERY="${AFTER#\?}"
OLDIFS="$IFS"; IFS="&"; set -f
for PAIR in $QUERY; do case "${PAIR%%=*}" in *%*) die "a key of the URL's query is percent-encoded" ;; esac; done
IFS="$OLDIFS"; set +f
case "$DB" in *[!A-Za-z0-9_-]*) die "the database name has a character other than a letter, digit, _ or -" ;; esac
case "$DB" in postgres|template0|template1) die "the $DB database" ;; esac
if [ "$#" -ge 1 ] && [ "$1" != "$DB" ]; then die "the URL names the database $DB, not $1, which is the one that was validated"; fi
if command -v docker >/dev/null 2>&1 && [ -z "${PG_DIRECT:-}" ]; then
  PG="${PG_CONTAINER:-archway-commerce-pg}"
  run() { docker exec -i "$PG" psql -U postgres "$@"; }
  WHERE="$PG"
else
  # The host is the one in the authority (after any user:password@), not any text of the URL, and the query may not move the host or the database.
  case "${AUTHORITY##*@}" in 127.0.0.1|127.0.0.1:*|localhost|localhost:*|\[::1\]|\[::1\]:*) ;; *) die "a non-loopback database without docker" ;; esac
  case "$AFTER" in *[?\&]host=*|*[?\&]hostaddr=*|*[?\&]dbname=*|*[?\&]service=*) die "the URL sets host, hostaddr, dbname or service in its query" ;; esac
  ADMIN="${URL%"$PATHQ"}postgres$AFTER"
  run() { if [ "$1" = "-d" ] && [ "$2" = postgres ]; then shift 2; psql "$ADMIN" "$@"; else shift 2; psql "$URL" "$@"; fi; }
  WHERE="psql"
fi
migrations=$(node scripts/lib/commerce-migrations.ts)
run -d postgres -q -c "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" -c "CREATE DATABASE \"$DB\""
while IFS= read -r f; do run -d "$DB" -v ON_ERROR_STOP=1 -q < "$f"; done <<EOF
$migrations
EOF
run -d "$DB" -v ON_ERROR_STOP=1 -q < db/activation/tenant_rls.sql
echo "reset $DB in $WHERE"
