// Codex TAXREV8 P1 (TAXREC10 round 1). (a) The preflight and the repair read DATABASE_URL while the migration runner preferred
// DATABASE_URL_UNPOOLED, so the preflight could pass for a role the runner does not use: all three resolve the URL one way
// (scripts/lib/database-url.ts), and the preflight names the role it connected as. (b) Where a role under row-level security already recorded
// db/0727 without recovering a line, the preflight lists the orders whose line tax 0727 should have recovered and is still NULL, and says to re-seed,
// only where the ledger records such an earlier text (TAXREC12 item 2).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { migrationDatabaseUrl, migrationTarget } from "./database-url.ts";
import { loadMigrations, migrate } from "./migrate.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_dev)");
const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
const name = `${new URL(base).pathname.slice(1)}_conn_${process.pid}`;
const good = at(name);
const nowhere = at(`${name}_missing`); // a database that does not exist: a CLI that connects to it fails
const all = loadMigrations(new URL("../../db/", import.meta.url));
const exec = promisify(execFile);
const cli = (args: string[], env: Record<string, string | undefined>) => {
  // The driver also reads libpq's own variables: CI sets PGPASSWORD for its job, which a test of a URL with no password
  // must not inherit. None of them reaches the CLI unless a test names it.
  const { DATABASE_URL: _u, DATABASE_URL_UNPOOLED: _p, PGPASSWORD: _w, PGPASSFILE: _f, PGSERVICE: _s, PGSERVICEFILE: _sf, ...rest } = process.env;
  const vars = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return exec(process.execPath, args, { env: { ...rest, ...vars } })
    .then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
};

let admin: pg.Client;
before(async () => {
  admin = new pg.Client({ connectionString: at("postgres") });
  await admin.connect();
  await admin.query(`create database "${name}"`);
  const c = new pg.Client({ connectionString: good });
  await c.connect();
  c.on("notice", () => {});
  try { await migrate(c, all); } finally { await c.end(); }
});
after(async () => {
  await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.end();
});

describe("the migration runner, the preflight and the repair connect the same way", () => {
  test("DATABASE_URL_UNPOOLED when it is set, else DATABASE_URL, for every combination", () => {
    assert.equal(migrationDatabaseUrl({ DATABASE_URL_UNPOOLED: "postgres://direct/db", DATABASE_URL: "postgres://pooled/db" }), "postgres://direct/db");
    assert.equal(migrationDatabaseUrl({ DATABASE_URL_UNPOOLED: "postgres://direct/db" }), "postgres://direct/db");
    assert.equal(migrationDatabaseUrl({ DATABASE_URL: "postgres://pooled/db" }), "postgres://pooled/db");
    assert.equal(migrationDatabaseUrl({ DATABASE_URL_UNPOOLED: "", DATABASE_URL: "postgres://pooled/db" }), "postgres://pooled/db");
    assert.equal(migrationDatabaseUrl({}), undefined);
  });

  for (const [label, env] of [
    ["both set (the direct one wins)", { DATABASE_URL_UNPOOLED: good, DATABASE_URL: nowhere }],
    ["only DATABASE_URL_UNPOOLED", { DATABASE_URL_UNPOOLED: good }],
    ["only DATABASE_URL", { DATABASE_URL: good }],
  ] as const) {
    test(`${label}: the runner, the preflight and the repair all reach the same database, and the preflight names its role`, async () => {
      const runner = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", name, "--expect-host", new URL(good).hostname], env);
      assert.equal(runner.code, 0, runner.stderr);
      assert.match(runner.stdout, new RegExp(`target ok: database "${name}"`));
      const list = await cli(["scripts/number-money-timeline.ts", "--list"], env);
      assert.equal(list.code, 0, list.stderr);
      assert.match(list.stdout, new RegExp(`^connected to database ${name} as role postgres: it sees every row`, "m"));
      const repair = await cli(["scripts/number-money-timeline.ts"], env);
      assert.equal(repair.code, 0, repair.stderr);
      assert.equal(repair.stdout, "Numbered.\n");
    });
  }

  const three = (host: string, db: string) => [
    ["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", db, "--expect-host", host],
    ["scripts/number-money-timeline.ts", "--list"],
    ["scripts/number-money-timeline.ts"],
  ];

  // An unencoded reserved character in the password makes the URL invalid, and Node's error printed the whole URL.
  test("an invalid URL: each refuses, names the variable, and prints no part of the password", async () => {
    const secret = "se/cr3tpw";
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL_UNPOOLED: `postgres://u:${secret}@127.0.0.1:5432/db` });
      assert.notEqual(out.code, 0, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /cr3tpw/, args.join(" "));
      assert.match(out.stderr, /DATABASE_URL_UNPOOLED is not a valid URL/, args.join(" "));
    }
  });

  // Node accepts a numeric password prefix before an unescaped / as a port and puts the rest of the
  // password in the path, and an unescaped @ in the password as part of the user information. No part of such a password is printed by any of
  // the three, before or after a connection attempt. The three do not refuse what the driver parses; they print no value
  // read from the URL instead, so each fails (a wrong target, a failed connection) without the marker.
  test("a password a URL parser splits (a numeric prefix before /, a second @): each fails and prints no part of it", async () => {
    for (const url of ["postgres://u:12/m4rkerq@127.0.0.1:5432/db", "postgres://u:12/m4rkerq@127.0.0.1:5432/m4rkerq", "postgres://u:pw@m4rkerq@127.0.0.1:5432/db", "postgres://u:12#m4rkerq@127.0.0.1:5432/db", "postgres://u:12?m4rkerq@127.0.0.1:5432/db"]) {
      for (const args of three("127.0.0.1", "db")) {
        const out = await cli(args, { DATABASE_URL_UNPOOLED: url });
        assert.notEqual(out.code, 0, `${args.join(" ")} ${url}`);
        assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq/, `${args.join(" ")} ${url}`);
        assert.match(out.stderr, /DATABASE_URL_UNPOOLED/, `${args.join(" ")} ${url}`);
      }
    }
  });

  test("a connection that fails: none of the three prints the password", async () => {
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL: "postgres://u:m4rkerq@127.0.0.1:1/db" });
      assert.notEqual(out.code, 0, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq/, args.join(" "));
    }
  });

  // TAXREC14 item 4 (Codex TAXREV12 P2): the driver checks some settings when the client is constructed, before the protected connection, and
  // its error carries the value. Each command prints a fixed sentence naming the variable and the check instead.
  test("an invalid connection setting: none of the three prints its value; each names the variable and the check", async () => {
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL: "postgres://u:pw@127.0.0.1:5432/db?sslnegotiation=m4rkerq" });
      assert.equal(out.code, 1, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq/, args.join(" "));
      assert.match(out.stderr, /^Could not connect to the database DATABASE_URL names: a connection setting it gives is not valid; the error is not printed, as it can carry parts of the URL\.$/m, args.join(" "));
    }
  });

  // The server asks for a password (SCRAM) and the URL gives none: the driver's error has no code.
  // An sslmode the driver does not accept is not "the server does not support TLS": its own fixed words, no value.
  test("an sslmode the driver does not accept: each says so in fixed words, with no value", async () => {
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL: "postgres://u:pw@127.0.0.1:5432/db?sslmode=m4rkers" });
      assert.equal(out.code, 1, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /m4rkers/, args.join(" "));
      assert.match(out.stderr, /^DATABASE_URL names an sslmode the driver does not accept \(its value is not printed\): use disable, prefer, require, verify-ca, verify-full or no-verify\.$/m, args.join(" "));
    }
  });

  // --list reads db/0732's base.cm__money_timeline_rows; where it is missing the list says so in fixed words, exit 1.
  test("--list with db/0732's row function missing: a fixed sentence, not the database's error", async () => {
    const c = new pg.Client({ connectionString: good });
    await c.connect();
    try {
      await c.query("alter function base.cm__money_timeline_rows(uuid, uuid) rename to cm__money_timeline_rows_away");
      const out = await cli(["scripts/number-money-timeline.ts", "--list"], { DATABASE_URL: good });
      assert.equal(out.code, 1);
      assert.match(out.stderr, /^the 0732 numbering helpers are not installed: run the migration runner's dry run\.$/m);
      assert.doesNotMatch(out.stderr, /does not exist|function/);
    } finally {
      await c.query("alter function base.cm__money_timeline_rows_away(uuid, uuid) rename to cm__money_timeline_rows");
      await c.end();
    }
  });

  // A server that always asks for SCRAM (AuthenticationSASL), so the test does not depend on the test server's authentication mode (trust would
  // let the CLI in), and PGPASSWORD in the caller's environment does not reach the CLI (CI sets it).
  test("no password where the server asks for one: each says so in fixed words", async () => {
    const { createServer } = await import("node:net");
    // AuthenticationSASL (10), then AuthenticationSASLContinue (11) with a server-first message: the driver asks for the password there.
    const auth = (code: number, body: string) => {
      const head = Buffer.alloc(9);
      head.write("R", 0);
      head.writeInt32BE(8 + Buffer.byteLength(body), 1);
      head.writeInt32BE(code, 5);
      return Buffer.concat([head, Buffer.from(body)]);
    };
    const server = createServer((socket) => socket.once("data", () => {
      socket.write(auth(10, "SCRAM-SHA-256\0\0"));
      socket.once("data", () => {
        socket.write(auth(11, "r=nonce,s=c2FsdA==,i=4096"));
        socket.on("data", () => socket.end());
      });
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const prior = process.env.PGPASSWORD;
      process.env.PGPASSWORD = "leaked";
      try {
        for (const args of three("127.0.0.1", "db")) {
          const out = await cli(args, { DATABASE_URL: `postgres://u@127.0.0.1:${port}/db` });
          assert.equal(out.code, 1, args.join(" "));
          assert.match(out.stderr, /DATABASE_URL.*the server asked for a password and the URL gives none/, args.join(" "));
        }
      } finally {
        if (prior === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = prior;
      }
    } finally {
      server.close();
    }
  });

  // TAXREC14 item 4 (Codex TAXREV12 P3): two TLS failures keep a diagnosis, as a fixed sentence with no path or connection value.
  test("a TLS root certificate file that cannot be read: each says so, with no path", async () => {
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL: "postgres://u:pw@127.0.0.1:5432/db?sslmode=verify-full&sslrootcert=/nonexistent/m4rkerq-ca.pem" });
      assert.equal(out.code, 1, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq|URL encod|percent-encode/, args.join(" "));
      assert.match(out.stderr, /DATABASE_URL.*the TLS root certificate file could not be read/, args.join(" "));
    }
  });

  test("a server that declines PostgreSQL's TLS request: each says the server does not support TLS", async () => {
    const { createServer } = await import("node:net");
    const server = createServer((socket) => socket.once("data", () => socket.end("N")));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      for (const mode of ["require", "verify-full"]) {
        for (const args of three("127.0.0.1", "db")) {
          const out = await cli(args, { DATABASE_URL: `postgres://u:m4rkerq@127.0.0.1:${port}/db?sslmode=${mode}` });
          assert.equal(out.code, 1, `${mode} ${args.join(" ")}`);
          assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq/, `${mode} ${args.join(" ")}`);
          assert.match(out.stderr, /DATABASE_URL.*the server does not support TLS/, `${mode} ${args.join(" ")}`);
        }
      }
    } finally {
      server.close();
    }
  });

  // The preflight and the repair refuse a pooled host as the runner does, with its message, before they connect.
  test("a -pooler host: each refuses it with the runner's message", async () => {
    const host = "ep-cool-name-123456-pooler.example.invalid";
    for (const args of three("ep-cool-name-123456", "db")) {
      const out = await cli(args, { DATABASE_URL: `postgres://u:pw@${host}/db` });
      assert.notEqual(out.code, 0, args.join(" "));
      assert.match(out.stderr, /Refusing to run: the host DATABASE_URL connects to is a pooled connection \(-pooler\), and the migration lock is held per session/, args.join(" "));
      assert.doesNotMatch(out.stdout + out.stderr, /ep-cool-name-123456-pooler/, args.join(" "));
    }
  });

  // The host compared is the one the driver connects to, case-normalised: the URL's host, the
  // driver's `host` (or `hostaddr`) query option, or PGHOST when the URL names no host. Port 6543 alone proves nothing.
  const pooled = "ep-cool-name-123456-pooler.example.invalid";
  for (const [label, url, extra] of [
    ["an upper-case -POOLER host", `postgres://u:pw@${pooled.toUpperCase()}/db`, {}],
    ["a mixed-case -Pooler host", "postgres://u:pw@ep-cool-name-123456-Pooler.example.invalid/db", {}],
    ["a direct authority with the driver's host option naming a pooled host", `postgres://u:pw@ep-cool-name-123456.example.invalid/db?host=${pooled}`, {}],
    ["a direct authority with hostaddr naming a pooled host", `postgres://u:pw@ep-cool-name-123456.example.invalid/db?hostaddr=${pooled}`, {}],
    ["no host in the URL and PGHOST naming a pooled host", "postgres:///db", { PGHOST: pooled }],
  ] as const) {
    test(`${label}: each refuses it as pooled before it connects`, async () => {
      for (const args of three("ep-cool-name-123456", "db")) {
        const out = await cli(args, { DATABASE_URL: url, ...extra });
        assert.notEqual(out.code, 0, args.join(" "));
        assert.match(out.stderr, /is a pooled connection \(-pooler\), and the migration lock is held per session/, args.join(" "));
      }
    });
  }

  test("the host checked is the one the driver connects to, lower-cased", () => {
    const saved = process.env.PGHOST;
    try {
      for (const [url, pghost] of [["postgres://u:pw@Direct.Example.invalid:5432/db", undefined], ["postgres://u:pw@direct.example.invalid/db?host=Other.Example.invalid", undefined],
        ["postgres:///db", "PgHost.example.invalid"], ["postgres:///db", undefined], ["postgres://u:pw@direct.example.invalid/db", "ignored.example.invalid"]] as const) {
        if (pghost === undefined) delete process.env.PGHOST; else process.env.PGHOST = pghost;
        assert.equal(migrationTarget({ DATABASE_URL: url, PGHOST: pghost }).host, String(new pg.Client({ connectionString: url }).host).toLowerCase(), url);
      }
    } finally {
      if (saved === undefined) delete process.env.PGHOST; else process.env.PGHOST = saved;
    }
  });

  test("port 6543 on a direct host is not refused as pooled", async () => {
    for (const args of three("127.0.0.1", "db")) {
      const out = await cli(args, { DATABASE_URL: "postgres://u:pw@127.0.0.1:6543/db" });
      assert.doesNotMatch(out.stderr, /pooled/, args.join(" "));
    }
  });

  test("the runner compares the host the driver uses with --expect-host: a host option elsewhere is refused", async () => {
    const out = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", name, "--expect-host", "127.0.0.1"], { DATABASE_URL: `${good}?host=elsewhere.example.invalid` });
    assert.notEqual(out.code, 0);
    assert.match(out.stderr, /Refusing to run: the host the driver connects to is not --expect-host "127\.0\.0\.1" \(the URL's own values are not printed\)/);
    assert.doesNotMatch(out.stdout + out.stderr, /elsewhere/);
  });

  // The target is read by the driver's own parser, so the check and the driver
  // agree on every spelling, and every form the driver accepts is accepted.
  const driver = (url: string) => { const c = new pg.Client({ connectionString: url }); return { host: String(c.host).toLowerCase(), database: c.database }; };
  test("a repeated host option: the last one wins, as in the driver, for the target and the pooled refusal", () => {
    for (const url of ["postgres://u:pw@127.0.0.1/db?host=nowhere.invalid&host=127.0.0.1", "postgres://u:pw@127.0.0.1/db?host=127.0.0.1&host=nowhere.invalid"]) {
      assert.equal(migrationTarget({ DATABASE_URL: url }).host, driver(url).host, url);
    }
    assert.throws(() => migrationTarget({ DATABASE_URL: "postgres://u:pw@127.0.0.1/db?host=127.0.0.1&host=ep-x-pooler.invalid" }), /pooled connection/);
    assert.equal(migrationTarget({ DATABASE_URL: "postgres://u:pw@127.0.0.1/db?host=ep-x-pooler.invalid&host=127.0.0.1" }).host, "127.0.0.1");
  });

  test("a repeated host option: the runner compares the driver's host with --expect-host", async () => {
    const out = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", name, "--expect-host", "127.0.0.1"], { DATABASE_URL: `${good}?host=nowhere.invalid&host=127.0.0.1` });
    assert.equal(out.code, 0, out.stderr);
    const wrong = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", name, "--expect-host", "nowhere.invalid"], { DATABASE_URL: `${good}?host=nowhere.invalid&host=127.0.0.1` });
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /the host the driver connects to is not --expect-host "nowhere\.invalid"/);
  });

  test("an @ in a query value (application_name=migration@ci): all three accept it and reach the database", async () => {
    const env = { DATABASE_URL: `${good}?application_name=migration@ci&sslmode=disable` };
    const [runner, list, repair] = await Promise.all(three("127.0.0.1", name).map((args) => cli(args, env)));
    assert.equal(runner.code, 0, runner.stderr);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(repair.code, 0, repair.stderr);
    assert.equal(repair.stdout, "Numbered.\n");
  });

  test("--expect-host '[::1]' and '::1' both match an IPv6 literal host", async () => {
    for (const expect of ["[::1]", "::1", "[::1]".toUpperCase()]) {
      const out = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", "db", "--expect-host", expect], { DATABASE_URL: "postgres://u:m4rkerq@[::1]:1/db" });
      assert.match(out.stdout, /target ok/, `${expect}: ${out.stderr}`);
      assert.match(out.stderr, /Could not connect to the database DATABASE_URL names/, expect);
      assert.doesNotMatch(out.stdout + out.stderr, /m4rkerq/, expect);
    }
  });

  test("the unix-socket forms: the driver's socket directory is the host, and the preflight and the repair go on to connect", async () => {
    for (const url of ["socket:/nonexistent/socket-dir?db=db", "postgres:///db?host=/nonexistent/socket-dir"]) {
      assert.deepEqual({ ...migrationTarget({ DATABASE_URL: url }), url: undefined, variable: undefined }, { url: undefined, variable: undefined, host: driver(url).host, database: driver(url).database }, url);
      for (const args of three("/nonexistent/socket-dir", "db")) {
        const out = await cli(args, { DATABASE_URL: url });
        assert.notEqual(out.code, 0, args.join(" "));
        assert.doesNotMatch(out.stderr, /not a valid URL|Refusing to run/, `${args.join(" ")} ${url}`);
        assert.match(out.stderr, /Could not connect to the database DATABASE_URL names/, `${args.join(" ")} ${url}`);
      }
    }
  });

  // TAXREC14 item 3 (Codex TAXREV12 P2): a socket directory is a path. Case and the part after its first dot are part of it, so the runner
  // compares it in full, as written; case-insensitive comparison and the first-label match are for DNS names.
  test("--expect-host for a socket directory must be the whole directory, in its own case", async () => {
    for (const url of ["socket:/nonexistent/Socket.dir?db=db", "postgres:///db?host=/nonexistent/Socket.dir"]) {
      for (const expect of ["/nonexistent/socket.dir", "/nonexistent/SOCKET.DIR", "/nonexistent/Socket"]) {
        const out = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", "db", "--expect-host", expect], { DATABASE_URL: url });
        assert.equal(out.code, 1, `${url} ${expect}`);
        assert.match(out.stderr, /Refusing to run: the host the driver connects to is not --expect-host/, `${url} ${expect}`);
        assert.doesNotMatch(out.stdout, /target ok/, `${url} ${expect}`);
      }
      const exact = await cli(["scripts/db-migrate-remote.ts", "--dry-run", "--expect-db", "db", "--expect-host", "/nonexistent/Socket.dir"], { DATABASE_URL: url });
      assert.match(exact.stdout, /target ok/, url);
    }
  });

  test("every legitimate spelling is accepted, with the driver's host and database", () => {
    for (const url of [
      "postgres://u:p%2Fw%40%23%3F%25@h.example.invalid/db", // encoded reserved characters
      "postgres://u:p!$&'()*+,;=w@h.example.invalid/db", // unencoded sub-delimiters
      "postgres://u:pw@[::1]:5432/db", "postgres://u:pw@[2001:db8::1]/db", // IPv6
      "socket:/var/run/postgresql?db=db", "postgres:///db?host=/var/run/postgresql", // both unix-socket forms
      "postgres://u:@h.example.invalid/db", "postgres://u@h.example.invalid/db", // an empty password, no password
      "postgres://u:pw@h.example.invalid/db?sslmode=require&options=-c%20statement_timeout%3D5s", // sslmode and options
      "postgres://u:pw@H.Example.INVALID/db", "postgresql://u:pw@h.example.invalid/db", // an upper-case host, postgresql://
      "postgres://u:pw@h.example.invalid/db?application_name=me@box", // an @ in a query value
    ]) {
      const target = migrationTarget({ DATABASE_URL: url });
      assert.equal(target.host, driver(url).host.replace(/^\[(.+)\]$/, "$1"), url);
      assert.equal(target.database, driver(url).database, url);
    }
  });

  test("neither set: each says which variables to set", async () => {
    for (const args of [["scripts/number-money-timeline.ts", "--list"], ["scripts/number-money-timeline.ts"]]) {
      const out = await cli(args, {});
      assert.notEqual(out.code, 0);
      assert.match(out.stderr, /Set DATABASE_URL_UNPOOLED or DATABASE_URL/);
    }
  });
});

// TAXREC12 item 2 (Codex TAXREV10 P1): a line in 0727's shape with no state is evidence of a missed run only where the ledger records an earlier
// lane text of db/0727 or db/0728 (scripts/lib/obsolete-lane-revisions.ts). On a current ledger the chain ran with its visibility check, and such a
// line is a legitimate row (an exempt line of an imported order): the preflight says nothing about it. An unknown checksum asks to verify.
describe("the preflight's skipped-line listing follows the recorded text of db/0727 and db/0728", () => {
  const org = randomUUID();
  const current = new Map(all.map((m) => [m.name, m.checksum]));
  const AA6F58EC = { // the texts of commit aa6f58ec, an earlier #39 head
    "0724_tax_recalculation.sql": "70c003185218b7ba4d088d09baed8ac28b0b3d0aa06efcca57d8a682191c371d",
    "0727_tax_snapshot_recovery.sql": "a946c349f213e8aff974e4379834b949adceaf098b4d229f8dc3d9c54f179184",
    "0728_renewal_tax_recovery.sql": "a601ed5bb78a4b60526e01ac04f5a4f714ea5bfa26aa3c2e1fb42407f2184bc6",
    "0732_money_timeline_seq.sql": "0c2191fc5d93cf704537c69ad0505d12d406ffe93d95103f2f19178d416b147e",
  };
  const withLedger = async (checksums: Record<string, string>, body: () => Promise<void>, appliedAt?: string) => {
    const c = new pg.Client({ connectionString: good });
    await c.connect();
    const set = async (rows: Record<string, string>, when?: string) => {
      for (const [file, checksum] of Object.entries(rows)) {
        await c.query("update base.cm__schema_migrations set checksum = $2, applied_at = coalesce($3::timestamptz, now()) where name = $1", [file, checksum, when ?? null]);
      }
    };
    try {
      await set(checksums, appliedAt);
      await body();
    } finally {
      await set(Object.fromEntries(Object.keys(checksums).map((file) => [file, current.get(file)!])));
      await c.end();
    }
  };
  const list = () => cli(["scripts/number-money-timeline.ts", "--list"], { DATABASE_URL: good });

  before(async () => {
    const c = new pg.Client({ connectionString: good });
    await c.connect();
    try {
      await c.query("insert into base.orgs (id, name) values ($1, 'imported')", [org]);
      await c.query("insert into base.cm__shops (org_id, name, currency, storefront_token_sha256) values ($1, 'imported', 'CAD', md5($2::text))", [org, org]);
      // Codex's import (Admin POST /orders/import, src/importer/writes.ts:258): #1042 sold 5 Jan 2020, a checkout with no tax calculation, a CAD
      // 10.00 line with CAD 1.30 tax and an exempt CAD 10.00 line with tax 0 and no recovery state, CAD 21.30 captured.
      const cart = randomUUID();
      const checkout = randomUUID();
      const order = randomUUID();
      await c.query(`insert into base.cm__carts (org_id, id, token, key_sha256, currency, status, created_at, updated_at)
        values ($1, $2, $3, 'imported', 'CAD', 'completed', '2020-01-05', '2020-01-05')`, [org, cart, `shopify-import-${cart}`]);
      await c.query(`insert into base.cm__checkouts (org_id, id, cart_id, cart_version, status, currency, subtotal_minor, discount_minor, shipping_minor,
          tax_minor, total_minor, lines, expires_at, created_at, mode)
        values ($1, $2, $3, 1, 'completed', 'CAD', 2000, 0, 0, 130, 2130, '[]', '2020-01-05', '2020-01-05', 'payment')`, [org, checkout, cart]);
      await c.query(`insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, shipping_minor, tax_minor, total_minor,
          stripe_amount_total_minor, financial_status, stripe_checkout_session_id, checkout_id, placed_at)
        values ($1, $2, 1042, 1042, 'CAD', 2000, 0, 130, 2130, 2130, 'paid', $3, $4, '2020-01-05')`, [org, order, `shopify:${order}`, checkout]);
      await c.query(`insert into base.cm__order_lines (org_id, id, order_id, product_title, variant_title, quantity, unit_price_minor, tax_minor)
        values ($1, $2, $4, 'Mug', 'Blue', 1, 1000, 130), ($1, $3, $4, 'Book', 'Exempt', 1, 1000, 0)`, [org, randomUUID(), randomUUID(), order]);
    } finally {
      await c.end();
    }
  });

  test("a current ledger and the imported order with an exempt line: it exits 0 and says nothing about re-seeding", async () => {
    const out = await list();
    assert.equal(out.code, 0, out.stderr);
    assert.doesNotMatch(out.stdout + out.stderr, /re-seed|SKIPPED|did not recover|verify the checkout/);
  });

  for (const [label, checksums, appliedAt] of [
    ["X1: an earlier db/0727 (aa6f58ec) recorded, as a forced owner left it", { "0727_tax_snapshot_recovery.sql": AA6F58EC["0727_tax_snapshot_recovery.sql"] }, undefined],
    ["X2: an earlier db/0728 (aa6f58ec) recorded", { "0728_renewal_tax_recovery.sql": AA6F58EC["0728_renewal_tax_recovery.sql"] }, undefined],
    ["X3: the whole earlier chain (aa6f58ec) recorded long ago by a superuser, no line left behind", AA6F58EC, "2000-01-01"],
  ] as const) {
    test(`${label}: it says to re-seed this lane database and exits 1`, async () => {
      await withLedger(checksums, async () => {
        const out = await list();
        assert.equal(out.code, 1);
        assert.match(out.stderr, /is recorded with an earlier lane text .* re-seed this lane database/);
        assert.doesNotMatch(out.stderr, /verify the checkout/);
        if (appliedAt) assert.doesNotMatch(out.stderr, /SKIPPED/);
        else assert.match(out.stderr, new RegExp(`SKIPPED  org ${org} order #1042: 1 line`));
      }, appliedAt);
    });
  }

  test("an unknown checksum recorded for db/0727: it asks to verify the checkout and the ledger, lists nothing, never says re-seed, and exits 1", async () => {
    await withLedger({ "0727_tax_snapshot_recovery.sql": "f".repeat(64) }, async () => {
      const out = await list();
      assert.equal(out.code, 1);
      assert.match(out.stderr, /db\/0727_tax_snapshot_recovery\.sql: the recorded checksum does not match this file; verify the checkout and the migration ledger; do not delete data on this evidence/);
      assert.doesNotMatch(out.stdout + out.stderr, /re-seed|SKIPPED|rebuild/);
    });
  });
});
