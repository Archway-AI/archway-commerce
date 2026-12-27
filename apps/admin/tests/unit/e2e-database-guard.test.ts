// The one rule for which database an admin e2e run may reset (scripts/e2e-database-guard.mjs): a loopback host and a commerce_t_<lane>_<purpose>
// name, or an older lane name. The engine scripts and the runners all use it, so a new lane or reviewer edits no guard.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertE2eDatabase, checkE2eDatabaseUrl, RULE } from "../../scripts/e2e-database-guard.mjs";

const at = (name: string, host = "127.0.0.1:54418") => `postgres://postgres:secret@${host}/${name}`;
const ok = (url: string) => checkE2eDatabaseUrl(url).ok;

describe("e2e database guard", () => {
  it("accepts a commerce_t_ database on this machine", () => {
    for (const name of ["commerce_t_setd3_e2e", "commerce_t_vsetd3_review_1", "commerce_t_x_y", "commerce_t_a1_b2_c3"]) expect(ok(at(name)), name).toBe(true);
    for (const host of ["127.0.0.1", "localhost", "127.0.0.1:54418", "localhost:5432", "[::1]:5432", "[::1]"]) expect(ok(at("commerce_t_setd3_e2e", host)), host).toBe(true);
    expect(checkE2eDatabaseUrl(at("commerce_t_setd3_e2e") + "?sslmode=disable")).toEqual({ ok: true, name: "commerce_t_setd3_e2e" });
    expect(ok("postgresql://postgres@localhost/commerce_t_setd3_e2e")).toBe(true);
  });

  it("keeps the older lane names that running lanes use", () => {
    for (const name of ["commerce_setx_e2e", "commerce_setx3_a", "commerce_set2_e2e", "commerce_snav_setx", "commerce_snav1_x", "commerce_snav2_ui", "commerce_snav2_ui_a",
      "commerce_snavm_a_b", "commerce_setd_e2e", "commerce_setd1_e2e", "commerce_setd2_setx", "commerce_setd2_set2", "commerce_vsetd_a"]) expect(ok(at(name)), name).toBe(true);
  });

  it("refuses the databases that hold real or shared data", () => {
    for (const name of ["commerce", "postgres", "template0", "template1", "commerce_prod", "commerce_t_", "commerce_t", "commerce_t_UPPER", "commerce_t_a-b", "commerce_t_a.b",
      "xcommerce_t_a", "commerce_t_a b", "commerce_tx_a", "commerce_snav2_ui_a_b", ""]) expect(ok(at(name)), JSON.stringify(name)).toBe(false);
    expect(ok("postgres://postgres:secret@127.0.0.1:54418")).toBe(false);
    expect(ok("postgres://postgres:secret@127.0.0.1:54418/commerce_t_a/extra")).toBe(false);
  });

  it("refuses a host that is not this machine", () => {
    for (const host of ["db.example.com", "10.0.0.5:5432", "192.168.1.2", "0.0.0.0", "127.0.0.2", "localhost.example.com", "[::2]", "ep-cool-123.us-east-2.aws.neon.tech"]) {
      const result = checkE2eDatabaseUrl(at("commerce_t_setd3_e2e", host));
      expect(result.ok, host).toBe(false);
    }
    expect(checkE2eDatabaseUrl("postgres:///commerce_t_setd3_e2e").ok).toBe(false);
  });

  it("refuses a URL whose query moves the host or the database", () => {
    for (const query of ["host=db.example.com", "hostaddr=10.0.0.5", "dbname=commerce", "service=prod"]) expect(ok(at("commerce_t_setd3_e2e") + `?${query}`), query).toBe(false);
  });

  it("refuses a URL that holds a slash or a hash after the database name, which a reader that splits on them would take for the name", () => {
    for (const tail of ["?application_name=/commerce", "#/commerce", "?sslrootcert=/x/commerce", "?options=/postgres", "#", "?sslmode=disable#x", "?a=b/", "?a=%2Fb#"]) {
      expect(ok(at("commerce_t_setd4_x") + tail), tail).toBe(false);
    }
    // A percent-encoded slash is not a slash for any reader, so it stays allowed. A percent-encoded name is not: what the guard would validate is not what a shell reads.
    expect(ok(at("commerce_t_setd4_x") + "?application_name=%2Fcommerce")).toBe(true);
    expect(ok(at("commerce_t_setd4_x").replace("commerce_t_setd4_x", "commerce%5Ft_setd4_x"))).toBe(false);
  });

  it("refuses a URL that libpq and a URL parser read differently: a list of hosts, more than one @, a percent-encoded query key", () => {
    const name = "commerce_t_setd5_x";
    for (const url of [
      `postgres://postgres:secret@db.example.com:5432,x@127.0.0.1:54418/${name}`, `postgres://postgres:secret@127.0.0.1:54418,db.example.com:5432/${name}`,
      `postgres://postgres:secret@db.example.com@127.0.0.1:54418/${name}`, `${at(name)}?h%6Fst=db.example.com`, `${at(name)}?sslmode=disable&db%6Eame=commerce`,
      `${at(name)}?%68ost=db.example.com`,
    ]) expect(ok(url), url.replace("secret", "***")).toBe(false);
    // A percent sign in a query value, and a plain query, stay allowed.
    expect(ok(`${at(name)}?application_name=%2Fcommerce&sslmode=disable`)).toBe(true);
  });

  it("refuses what is not a postgres URL", () => {
    for (const url of ["", "not a url", "http://127.0.0.1/commerce_t_a", "commerce_t_a"]) expect(ok(url), url).toBe(false);
    expect(checkE2eDatabaseUrl(undefined).ok).toBe(false);
  });

  it("states the rule in its error and never prints the URL", () => {
    expect(() => assertE2eDatabase(at("commerce"))).toThrow(/\^commerce_t_\[a-z0-9_\]\+\$/);
    expect(() => assertE2eDatabase(at("commerce", "db.example.com"))).toThrow(/127\.0\.0\.1, localhost or ::1/);
    try { assertE2eDatabase(at("commerce")); } catch (error) { expect(String(error)).not.toContain("secret"); expect(String(error)).toContain(RULE); }
    expect(assertE2eDatabase(at("commerce_t_setd3_e2e"))).toBe("commerce_t_setd3_e2e");
  });

  it("works as a command, which is how the runners use it: it reads DATABASE_URL and exits 1 with the rule", () => {
    const run = (url: string | undefined) => spawnSync("node", ["scripts/e2e-database-guard.mjs"], { encoding: "utf8", env: { ...process.env, ...(url === undefined ? {} : { DATABASE_URL: url }) } });
    const accepted = run(at("commerce_t_setd3_e2e"));
    expect(accepted.status).toBe(0);
    // It prints the name it validated (and only the name): the runners hand exactly that name to the reset.
    expect(accepted.stdout).toBe("commerce_t_setd3_e2e\n");
    const refused = run(at("commerce"));
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("^commerce_t_[a-z0-9_]+$");
    expect(refused.stderr).not.toContain("secret");
    expect(run(at("commerce_t_x", "db.example.com")).status).toBe(1);
  });

  it("is the only guard: the engine scripts and the runners call it and keep no list of their own", () => {
    for (const file of ["e2e-setx-engine.mjs", "e2e-set2-engine.mjs"]) {
      const text = readFileSync(new URL(`../../scripts/${file}`, import.meta.url), "utf8");
      expect(text, file).toContain("assertE2eDatabase(DATABASE_URL)");
      expect(text, file).not.toMatch(/commerce_(?:setx|set2|snav|setd|vsetd)/);
    }
    for (const file of ["run-e2e-setx.sh", "run-e2e-set2.sh"]) {
      const text = readFileSync(new URL(`../../scripts/${file}`, import.meta.url), "utf8");
      expect(text, file).toContain("e2e-database-guard.mjs");
      expect(text, file).not.toMatch(/commerce_(?:setx|snav|setd|vsetd)\w*\*|commerce_set2_e2e\*/);
    }
  });

  it("the runners hand the name the guard validated to the reset, and the reset gets it as an argument", () => {
    for (const file of ["run-e2e-setx.sh", "run-e2e-set2.sh"]) {
      const text = readFileSync(new URL(`../../scripts/${file}`, import.meta.url), "utf8");
      expect(text, file).toMatch(/E2E_DB_NAME="\$\(node "\$SCRIPT_DIR\/e2e-database-guard\.mjs"\)" \|\| exit 1/);
      expect(text, file).toMatch(/sh scripts\/db-reset\.sh "\$E2E_DB_NAME"/);
    }
  });
});

// scripts/db-reset.sh drops the database its URL names. These tests run it with a stand-in `psql` and `docker` that only write down how they were called,
// so no database is touched: a refusal must write nothing down, and an accepted run must name exactly the one database the guard accepted.
describe("scripts/db-reset.sh agrees with the guard on the database it drops", () => {
  const REPO = new URL("../../../../", import.meta.url).pathname;
  const run = (url: string, args: string[] = [], env: Record<string, string> = { PG_DIRECT: "1" }, shell = "sh") => {
    const dir = mkdtempSync(join(tmpdir(), "db-reset-"));
    try {
      const log = join(dir, "calls.log");
      for (const tool of ["psql", "docker"]) {
        writeFileSync(join(dir, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> "${log}"\n`);
        chmodSync(join(dir, tool), 0o755);
      }
      // Exercise both database connections with one migration instead of launching a mock psql for every file.
      writeFileSync(join(dir, "node"), '#!/bin/sh\n[ "$1" = scripts/lib/commerce-migrations.ts ] || exit 1\necho db/0001_core.sql\n', { mode: 0o755 });
      const result = spawnSync(shell, ["scripts/db-reset.sh", ...args], { cwd: REPO, encoding: "utf8", env: { NODE_ENV: "test", PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, DATABASE_URL: url, ...env } });
      let calls = "";
      try { calls = readFileSync(log, "utf8"); } catch { /* nothing was called */ }
      return { status: result.status, stderr: result.stderr, calls };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const base = "postgres://postgres:secret@127.0.0.1:54418/commerce_t_setd4_x";
  const dropped = (calls: string) => [...calls.matchAll(/DROP DATABASE IF EXISTS "([^"]*)"/g)].map((m) => m[1]);

  it("drops the database the guard accepted, and connects to the postgres database of the same server to do it", () => {
    const result = run(base, ["commerce_t_setd4_x"]);
    expect(result.status, result.stderr).toBe(0);
    expect(dropped(result.calls)).toEqual(["commerce_t_setd4_x"]);
    expect(result.calls).toContain("psql postgres://postgres:secret@127.0.0.1:54418/postgres -q");
    expect(result.calls).toContain("psql postgres://postgres:secret@127.0.0.1:54418/commerce_t_setd4_x -v ON_ERROR_STOP=1 -q");
  });

  it("keeps the query of the URL for the admin connection and drops only the name", () => {
    const result = run(`${base}?sslmode=disable`, ["commerce_t_setd4_x"]);
    expect(result.status, result.stderr).toBe(0);
    expect(dropped(result.calls)).toEqual(["commerce_t_setd4_x"]);
    expect(result.calls).toContain("psql postgres://postgres:secret@127.0.0.1:54418/postgres?sslmode=disable -q");
  });

  it("refuses a URL that a last-slash reader and a URL parser read differently, before it calls anything", () => {
    for (const tail of ["?application_name=/commerce", "#/commerce", "?sslrootcert=/x/commerce", "?options=/postgres"]) {
      // With the name the guard would have returned for the path, and with none (a caller that does not pass one): both refuse.
      for (const args of [["commerce_t_setd4_x"], []]) {
        const result = run(base + tail, args);
        expect(result.status, `${tail} ${args}`).not.toBe(0);
        expect(result.calls, `${tail} ${args}`).toBe("");
        expect(result.stderr).not.toContain("secret");
      }
    }
  });

  it("refuses when the name it would drop is not the one it was given", () => {
    const result = run(base, ["commerce_t_setd4_y"]);
    expect(result.status).not.toBe(0);
    expect(result.calls).toBe("");
    expect(result.stderr).toContain("commerce_t_setd4_x");
    expect(result.stderr).toContain("commerce_t_setd4_y");
    expect(run(base, [""]).status, "an empty name is not a name").not.toBe(0);
  });

  it("refuses the databases that hold the server's own data, a name that is not plain, and a URL with no name", () => {
    for (const name of ["postgres", "template0", "template1"]) expect(run(`postgres://postgres:secret@127.0.0.1:54418/${name}`, [name]).status, name).not.toBe(0);
    for (const url of ["postgres://postgres:secret@127.0.0.1:54418/", "postgres://postgres:secret@127.0.0.1:54418", "postgres://postgres:secret@127.0.0.1:54418/commerce%5Ft", "postgres://postgres:secret@127.0.0.1:54418/a%22b", "mysql://127.0.0.1/commerce_t_x", "commerce_t_x"]) {
      const result = run(url);
      expect(result.status, url).not.toBe(0);
      expect(result.calls, url).toBe("");
    }
  });

  it("without docker it reads the host from the URL, not from any text in it, and refuses a query that moves the host or the database", () => {
    for (const url of ["postgres://postgres:secret@db.example.com/commerce_t_x?application_name=@127.0.0.1:", "postgres://postgres:secret@db.example.com:5432/commerce_t_x", "postgres://postgres:secret@127.0.0.1.example.com/commerce_t_x",
      `${base}?host=db.example.com`, `${base}?sslmode=disable&hostaddr=10.0.0.5`, `${base}?dbname=commerce`, `${base}?service=prod`]) {
      const result = run(url);
      expect(result.status, url).not.toBe(0);
      expect(result.calls, url).toBe("");
    }
    for (const host of ["127.0.0.1", "localhost:5432", "[::1]:5432"]) expect(run(`postgres://postgres@${host}/commerce_t_setd4_x`, ["commerce_t_setd4_x"]).status, host).toBe(0);
  });

  it("refuses a URL that libpq and a URL parser read differently, before it calls anything", () => {
    const name = "commerce_t_setd5_x";
    const urls = [
      `postgres://postgres:secret@db.example.com:5432,x@127.0.0.1:54418/${name}`, `postgres://postgres:secret@127.0.0.1:54418,db.example.com:5432/${name}`,
      `postgres://postgres:secret@db.example.com@127.0.0.1:54418/${name}`, `postgres://postgres:secret@127.0.0.1:54418/${name}?h%6Fst=db.example.com`,
      `postgres://postgres:secret@127.0.0.1:54418/${name}?sslmode=disable&db%6Eame=commerce`, `postgres://postgres:secret@127.0.0.1:54418/${name}?%68ost=db.example.com`,
    ];
    for (const shell of ["sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])]) {
      for (const url of urls) for (const args of [[name], []]) {
        const result = run(url, args, { PG_DIRECT: "1" }, shell);
        expect(result.status, `${shell} ${url.replace("secret", "***")} ${args}`).not.toBe(0);
        expect(result.calls, url.replace("secret", "***")).toBe("");
        expect(result.stderr).not.toContain("secret");
      }
    }
    // The same reset still runs for a plain URL, and for a query value that holds a percent sign.
    const fine = run(`postgres://postgres:secret@127.0.0.1:54418/${name}?application_name=%2Fcommerce&sslmode=disable`, [name]);
    expect(fine.status, fine.stderr).toBe(0);
    expect(dropped(fine.calls)).toEqual([name]);
  });

  it("through docker it still takes the name from the parsed URL", () => {
    const ok = run(base, ["commerce_t_setd4_x"], {});
    expect(ok.status, ok.stderr).toBe(0);
    expect(dropped(ok.calls)).toEqual(["commerce_t_setd4_x"]);
    const refused = run(base + "?application_name=/commerce", ["commerce_t_setd4_x"], {});
    expect(refused.status).not.toBe(0);
    expect(refused.calls).toBe("");
  });

  // The CI runners and the Linux workbenches run it with dash; macOS sh is bash.
  it.skipIf(!existsSync("/bin/dash"))("reads the URL the same way under dash", () => {
    const ok = run(base, ["commerce_t_setd4_x"], { PG_DIRECT: "1" }, "/bin/dash");
    expect(ok.status, ok.stderr).toBe(0);
    expect(dropped(ok.calls)).toEqual(["commerce_t_setd4_x"]);
    for (const tail of ["?application_name=/commerce", "#/commerce", "?sslrootcert=/x/commerce", "?options=/postgres"]) {
      const refused = run(base + tail, ["commerce_t_setd4_x"], { PG_DIRECT: "1" }, "/bin/dash");
      expect(refused.status, tail).not.toBe(0);
      expect(refused.calls, tail).toBe("");
    }
    expect(run(base, ["commerce_t_setd4_y"], { PG_DIRECT: "1" }, "/bin/dash").status).not.toBe(0);
  });
});
