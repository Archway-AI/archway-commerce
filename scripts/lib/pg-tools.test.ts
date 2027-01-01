// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatPgToolError,
  parsePgMajorVersion,
  requirePgTool,
  resolvePgTool,
  STANDARD_PG18_BIN_DIRS,
  type PgToolProbe,
} from "./pg-tools.ts";

function fakeProbe(entries: Record<string, string>): PgToolProbe {
  return (cmd, args) => {
    assert.deepEqual(args, ["--version"]);
    const stdout = entries[cmd];
    return stdout === undefined ? { ok: false } : { ok: true, stdout };
  };
}

describe("parsePgMajorVersion", () => {
  test("parses standard client, prerelease, and server version outputs", () => {
    assert.equal(parsePgMajorVersion("pg_dump (PostgreSQL) 18.4 (Homebrew)\n"), 18);
    assert.equal(parsePgMajorVersion("pg_restore (PostgreSQL) 18.7 (Debian 18.7-1.pgdg120+1)\n"), 18);
    assert.equal(parsePgMajorVersion("pg_dump (PostgreSQL) 17.5\n"), 17);
    assert.equal(parsePgMajorVersion("pg_dump (PostgreSQL) 18beta1\n"), 18);
    assert.equal(parsePgMajorVersion("pg_dump (PostgreSQL) 19devel\n"), 19);
    assert.equal(parsePgMajorVersion("18.4 (Debian 18.4-1.pgdg12+1)"), 18);
    assert.equal(parsePgMajorVersion("18rc1"), 18);
    assert.equal(parsePgMajorVersion("pg_dump (PostgreSQL) 9.6.24"), 9);
  });

  test("returns 0 when output is empty or unparseable", () => {
    assert.equal(parsePgMajorVersion(undefined), 0);
    assert.equal(parsePgMajorVersion(""), 0);
    assert.equal(parsePgMajorVersion("error code 42"), 0);
  });
});

describe("resolvePgTool", () => {
  test("prefers standard PG18 directory binaries over an older PG17 binary on PATH", () => {
    const probe = fakeProbe({
      "pg_dump": "pg_dump (PostgreSQL) 17.5\n",
      "/opt/homebrew/opt/postgresql@18/bin/pg_dump": "pg_dump (PostgreSQL) 18.4 (Homebrew)\n",
    });
    assert.deepEqual(resolvePgTool("pg_dump", { probe }), {
      bin: "/opt/homebrew/opt/postgresql@18/bin/pg_dump",
      versionMajor: 18,
      supportsRestrictKey: true,
    });
  });

  test("discovers PG18 across all standard Linux, macOS, and RHEL install paths", () => {
    for (const dir of STANDARD_PG18_BIN_DIRS) {
      const expectedBin = `${dir}/pg_restore`;
      const probe = fakeProbe({
        "pg_restore": "pg_restore (PostgreSQL) 17.5\n",
        [expectedBin]: "pg_restore (PostgreSQL) 18.7\n",
      });
      assert.deepEqual(resolvePgTool("pg_restore", { probe }), {
        bin: expectedBin,
        versionMajor: 18,
        supportsRestrictKey: true,
      });
    }
  });

  test("uses PATH binary when standard PG18 directories are absent and PATH meets minMajor", () => {
    const probe = fakeProbe({
      "pg_dump": "pg_dump (PostgreSQL) 18.7 (Debian 18.7-1.pgdg120+1)\n",
    });
    assert.deepEqual(resolvePgTool("pg_dump", { probe }), {
      bin: "pg_dump",
      versionMajor: 18,
      supportsRestrictKey: true,
    });
  });

  test("falls back to PATH with supportsRestrictKey=false when no PG18 binary exists", () => {
    const probe = fakeProbe({
      "pg_dump": "pg_dump (PostgreSQL) 17.5\n",
    });
    assert.deepEqual(resolvePgTool("pg_dump", { probe }), {
      bin: "pg_dump",
      versionMajor: 17,
      supportsRestrictKey: false,
    });
  });

  test("returns null when no binary is installed anywhere", () => {
    assert.equal(resolvePgTool("pg_dump", { probe: fakeProbe({}) }), null);
    assert.equal(resolvePgTool("pg_restore", { probe: fakeProbe({}) }), null);
  });
});

describe("requirePgTool and formatPgToolError", () => {
  test("returns the resolved tool when major version meets minMajor", () => {
    const probe = fakeProbe({
      "/usr/lib/postgresql/18/bin/pg_dump": "pg_dump (PostgreSQL) 18.7\n",
    });
    assert.deepEqual(requirePgTool("pg_dump", { minMajor: 18, probe }), {
      bin: "/usr/lib/postgresql/18/bin/pg_dump",
      versionMajor: 18,
      supportsRestrictKey: true,
    });
  });

  test("throws an actionable error when only PG17 is available", () => {
    const probe = fakeProbe({
      "pg_dump": "pg_dump (PostgreSQL) 17.5\n",
    });
    assert.throws(
      () => requirePgTool("pg_dump", { minMajor: 18, probe }),
      (error: Error) => {
        assert.match(error.message, /PostgreSQL 18\+ pg_dump is required/);
        assert.match(error.message, /pg_dump reported major version 17/);
        assert.match(error.message, /--restrict-key/);
        assert.match(error.message, /postgresql@18/);
        assert.match(error.message, /PG_CONTAINER/);
        return true;
      },
    );
  });

  test("throws an actionable error when no binary exists", () => {
    const message = formatPgToolError("pg_restore", null, 18);
    assert.match(message, /PostgreSQL 18\+ pg_restore is required/);
    assert.match(message, /not found in standard PG18 directories/);
    assert.match(message, /postgresql@18/);
    assert.match(message, /PG_CONTAINER/);
    assert.throws(
      () => requirePgTool("pg_restore", { minMajor: 18, probe: fakeProbe({}) }),
      /PostgreSQL 18\+ pg_restore is required/,
    );
  });
});
