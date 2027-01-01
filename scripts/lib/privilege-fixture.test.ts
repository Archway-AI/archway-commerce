import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { withFixture } from "./privilege-fixture.ts";

const longUrl = `postgres://owner@localhost/${"x".repeat(63)}`;

function recordFixture(t: TestContext, fail: RegExp, wrongMajorOn?: "postgres" | "target") {
  const events: string[] = [];
  t.mock.method(pg.Client.prototype, "connect", async function (this: pg.Client) {
    events.push(`connect ${this.database}`);
  });
  t.mock.method(pg.Client.prototype, "end", async function (this: pg.Client) {
    events.push(`end ${this.database}`);
  });
  t.mock.method(pg.Client.prototype, "query", async function (this: pg.Client, sql: string) {
    events.push(sql);
    if (fail.test(sql)) throw new Error(sql.split(" ", 2).join(" "));
    assert.match(sql, /server_version_num|^(CREATE|DROP) (DATABASE|ROLE)/);
    const connection = this.database === "postgres" ? "postgres" : "target";
    return { rows: [{ n: connection === wrongMajorOn ? 170000 : 180000 }] };
  });
  return events;
}

test("database collision never drops the existing database or reconciles a role", async (t) => {
  const events = recordFixture(t, /^CREATE DATABASE/);
  await assert.rejects(withFixture(longUrl, () => assert.fail()), /CREATE DATABASE/);
  assert.equal(events.length, 4);
  assert.match(events[2], /^CREATE DATABASE "priv_[a-f0-9]{24}"$/);
  assert.equal(events.at(-1), "end postgres");
});

test("role collision drops only the created database even with a 63-byte input name", async (t) => {
  const events = recordFixture(t, /^CREATE ROLE/);
  await assert.rejects(withFixture(longUrl, () => assert.fail()), /CREATE ROLE/);
  assert.match(events[3], /^CREATE ROLE "priv_app_[a-f0-9]{24}" NOLOGIN$/);
  assert.deepEqual(events.slice(4), [events[2].replace("CREATE", "DROP"), "end postgres"]);
});

test("maintenance version rejection sends no DDL", async (t) => {
  const events = recordFixture(t, /^CREATE/, "postgres");
  await assert.rejects(withFixture(longUrl, () => assert.fail()), /PostgreSQL 18/);
  assert.deepEqual(events, ["connect postgres", "SELECT current_setting('server_version_num')::int AS n", "end postgres"]);
});

test("target major failure closes the client first and reports both drop failures", async (t) => {
  const events = recordFixture(t, /^DROP/, "target");
  await assert.rejects(withFixture(longUrl, () => assert.fail()), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(e => e.message), ["PostgreSQL 18 is required", "DROP DATABASE", "DROP ROLE"]);
    return true;
  });
  assert.deepEqual(events.slice(-4), [
    events[4].replace("connect", "end"), events[2].replace("CREATE", "DROP"),
    events[3].replace("CREATE", "DROP").replace(" NOLOGIN", ""), "end postgres",
  ]);
});

test("--check connects to the requested database and sends no DDL to a PostgreSQL 17 endpoint", async (t) => {
  // Only implement startup, transaction control and the major-version query.
  // Record every frontend message before responding, including unexpected SQL.
  const queries: string[] = [];
  const startups: string[] = [];
  const server = createServer(socket => {
    let startup = true;
    let pending = Buffer.alloc(0);
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      while (pending.length >= 5) {
        const length = startup ? pending.readUInt32BE() : 1 + pending.readUInt32BE(1);
        if (pending.length < length) return;
        const request = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (startup) {
          startups.push(request.toString("utf8", 8));
          startup = false;
          socket.write("5200000008000000005a0000000549", "hex"); // AuthenticationOk, ReadyForQuery
          continue;
        }
        if (request[0] === 88) return socket.end(); // Terminate
        const sql = request.toString("utf8", 5, request.length - 1);
        queries.push(sql);
        if (/^BEGIN/i.test(sql)) socket.write("430000000a424547494e005a0000000554", "hex");
        else if (/^ROLLBACK/i.test(sql)) socket.write("430000000d524f4c4c4241434b005a0000000549", "hex");
        else if (/^SELECT .*server_version_num/i.test(sql)) {
          // One int4 field named n, with the text value 170000.
          socket.write("540000001a00016e00000000000000000000170004ffffffff0000" +
            "4400000010000100000006313730303030430000000d53454c4543542031005a0000000554", "hex");
        } else socket.end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `postgres://owner@127.0.0.1:${address.port}/audit_target?sslmode=disable`;
  await assert.rejects(promisify(execFile)(process.execPath, ["scripts/db-privileges-snapshot.ts", "--check"], {
    env: { DATABASE_URL: url }, timeout: 10000,
  }), /PostgreSQL 18 is required/);
  assert.equal(startups.length, 1);
  assert.ok(startups[0].includes("database\0audit_target\0"));
  assert.ok(queries.some(sql => sql.includes("server_version_num")));
  assert.deepEqual(queries, [
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SELECT current_setting('server_version_num')::int AS n",
    "ROLLBACK",
  ]);
});
