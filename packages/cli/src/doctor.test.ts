import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { API_VERSION } from "./constants.ts";
import { compareVersions, doctor, parseHstsMaxAge, PREBUILT_REMEDIATION, REMOTE_CRON_PROBE_PATH } from "./doctor.ts";
import type { DoctorOptions } from "./doctor.ts";

const ENGINE = "http://127.0.0.1:4318";
const REMOTE_ENGINE = "https://commerce.example.com";
const html = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
const missing = () => new Response("", { status: 404 });
const current = (version = "0.1.0-beta.8", origin = ENGINE, healthHeaders: Record<string, string> = {}): Record<string, () => Response> => ({
  [`${origin}/health`]: () => Response.json({ ok: true }, { headers: healthHeaders }),
  [`${origin}/ready`]: () => Response.json({ ok: true }, { headers: { "x-archway-version": version } }),
  [`${origin}/playground`]: html,
  [`${origin}/.well-known/ucp`]: missing,
  [`${origin}/`]: () => Response.json({ service: "archway-commerce", version, apiVersion: API_VERSION }, { headers: { "x-archway-version": version } }),
  "http://admin.test/api/health": () => Response.json({ ok: true }),
});

function options(t: TestContext, routes: Record<string, () => Response>, over: Partial<DoctorOptions> = {}): DoctorOptions {
  const cwd = mkdtempSync(join(tmpdir(), "archway-doctor-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    apiUrl: ENGINE, adminUrl: "http://admin.test", cwd, env: {}, nodeVersion: "v26.1.0", localVersion: "0.1.0-beta.8",
    fetch: async (url) => {
      const route = routes[String(url)];
      if (!route) throw new Error("connect ECONNREFUSED");
      return route();
    },
    ...over,
  };
}

const versionCheck = async (o: DoctorOptions) => (await doctor(o)).find((c) => c.name === "engine / image version")!;

describe("engine / image version", () => {
  test("a fresh quickstart engine on 127.0.0.1:4318 with 404 /.well-known/ucp passes with zero warnings", async (t) => {
    const seen: string[] = [];
    const base = current();
    const check = await versionCheck(options(t, base, {
      fetch: async (url) => {
        seen.push(String(url));
        const route = base[String(url)];
        if (!route) throw new Error("connect ECONNREFUSED");
        return route();
      },
    }));
    assert.equal(check.status, "ok");
    assert.equal(check.detail, `serves /ready, /playground at API ${API_VERSION}; engine 0.1.0-beta.8; checkout 0.1.0-beta.8`);
    assert.ok(!seen.some((u) => u.includes("/.well-known/ucp")), "must not depend on shop-scoped /.well-known/ucp");
    assert.ok(!seen.some((u) => u.includes(REMOTE_CRON_PROBE_PATH)), "local loopback skips remote security probe");
  });

  test("version can be read from X-Archway-Version header on GET /, /ready, or /health independently of JSON body", async (t) => {
    const fromRootHeader = await versionCheck(options(t, {
      ...current(),
      [`${ENGINE}/ready`]: () => Response.json({ ok: true }),
      [`${ENGINE}/`]: () => Response.json({ service: "archway-commerce", apiVersion: API_VERSION }, { headers: { "x-archway-version": "0.1.0-beta.8" } }),
    }));
    assert.equal(fromRootHeader.status, "ok");
    assert.match(fromRootHeader.detail, /engine 0\.1\.0-beta\.8; checkout 0\.1\.0-beta\.8$/);

    const fromHealthHeader = await versionCheck(options(t, {
      ...current(),
      [`${ENGINE}/ready`]: () => Response.json({ ok: true }),
      [`${ENGINE}/`]: () => Response.json({ service: "archway-commerce", apiVersion: API_VERSION }),
      [`${ENGINE}/health`]: () => Response.json({ ok: true }, { headers: { "x-archway-version": "0.1.0-beta.8" } }),
    }));
    assert.equal(fromHealthHeader.status, "ok");
    assert.match(fromHealthHeader.detail, /engine 0\.1\.0-beta\.8; checkout 0\.1\.0-beta\.8$/);
  });

  test("a stale engine that answers /health but not /ready or /playground fails with the prebuilt pull command", async (t) => {
    for (const gone of ["/ready", "/playground"]) {
      const check = await versionCheck(options(t, { ...current(), [`${ENGINE}${gone}`]: missing }));
      assert.equal(check.status, "fail", gone);
      assert.match(check.detail, new RegExp(`it answers /health but not ${gone}`));
      assert.match(check.detail, /stale prebuilt Docker image/);
      assert.ok(check.detail.includes(PREBUILT_REMEDIATION), check.detail);
    }
    const old = await versionCheck(options(t, { ...current(), [`${ENGINE}/ready`]: missing, [`${ENGINE}/playground`]: missing, [`${ENGINE}/`]: missing }));
    assert.equal(old.status, "fail");
    assert.match(old.detail, /not \/ready or \/playground/);
    assert.equal(PREBUILT_REMEDIATION, "docker compose -f docker-compose.prebuilt.yml pull && docker compose -f docker-compose.prebuilt.yml up -d");
  });

  test("an engine that reports an older release or another API version fails; a newer release or missing version warns", async (t) => {
    const older = await versionCheck(options(t, { ...current("0.1.0-beta.4") }));
    assert.equal(older.status, "fail");
    assert.match(older.detail, /reports version 0\.1\.0-beta\.4, older than this checkout's 0\.1\.0-beta\.8/);
    assert.ok(older.detail.includes(PREBUILT_REMEDIATION));

    const headerOlder = await versionCheck(options(t, {
      ...current(),
      [`${ENGINE}/ready`]: () => Response.json({ ok: true }),
      [`${ENGINE}/`]: () => Response.json({ apiVersion: API_VERSION }),
      [`${ENGINE}/health`]: () => Response.json({ ok: true }, { headers: { "x-archway-version": "0.0.9" } }),
    }));
    assert.equal(headerOlder.status, "fail");

    const api = await versionCheck(options(t, {
      ...current(),
      [`${ENGINE}/`]: () => Response.json({ version: "0.1.0-beta.8", apiVersion: "2026-07" }),
    }));
    assert.equal(api.status, "fail");
    assert.match(api.detail, new RegExp(`it serves API 2026-07, this checkout ${API_VERSION}`));

    const newer = await versionCheck(options(t, { ...current("0.1.0") }));
    assert.equal(newer.status, "warn");
    assert.match(newer.detail, /newer than this checkout's 0\.1\.0-beta\.8; update the checkout/);

    const unreported = await versionCheck(options(t, {
      ...current(),
      [`${ENGINE}/ready`]: () => Response.json({ ok: true }),
      [`${ENGINE}/`]: () => Response.json({ service: "archway-commerce", apiVersion: API_VERSION }),
    }));
    assert.equal(unreported.status, "warn");
    assert.match(unreported.detail, /did not report an engine version/);
  });

  test("an engine that is down skips; production skips /playground without failing", async (t) => {
    const down = await versionCheck(options(t, { "http://admin.test/api/health": () => Response.json({ ok: true }) }));
    assert.equal(down.status, "skip");
    const prod = await versionCheck(options(t, { ...current(), [`${ENGINE}/playground`]: missing }, { env: { NODE_ENV: "production" } }));
    assert.equal(prod.status, "ok");
    assert.match(prod.detail, /^serves \/ready at API /);
  });

  test("the repository version is the default and release versions order prereleases below releases", async (t) => {
    const repoVersion = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
    const check = await versionCheck(options(t, current(repoVersion), { localVersion: undefined }));
    assert.equal(check.status, "ok");
    assert.match(check.detail, new RegExp(`checkout ${repoVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.ok(compareVersions("0.1.0-beta.4", "0.1.0-beta.8") < 0);
    assert.ok(compareVersions("0.1.0-beta.10", "0.1.0-beta.8") > 0);
    assert.ok(compareVersions("0.1.0", "0.1.0-beta.8") > 0);
    assert.ok(compareVersions("v1.2.3", "1.2.3") === 0);
    assert.ok(compareVersions("0.2.0", "0.10.0") < 0);
  });
});

describe("node runtime check under --demo Docker stack vs local source dev", () => {
  const nodeCheckOf = async (o: DoctorOptions) => (await doctor(o)).find((c) => c.name === "node")!;

  test("host Node 22/24 LTS passes with informational ok when --demo probes a running Docker stack", async (t) => {
    for (const nodeVersion of ["v22.18.0", "v24.11.0"]) {
      const o = options(t, {
        ...current(),
        [`${ENGINE}/api/${API_VERSION}/graphql.json`]: () => Response.json({ data: { shop: { name: "Archway Demo" } } }),
      }, { demo: true, nodeVersion });
      writeFileSync(join(o.cwd, ".env"), "POSTGRES_PASSWORD=a\nPOSTGRES_APP_PASSWORD=b\n");
      const check = await nodeCheckOf(o);
      assert.equal(check.status, "ok", nodeVersion);
      assert.match(check.detail, /Node 22\/24 LTS works for the CLI and Docker demo tour; local source development uses Node 26\+/);
    }
  });

  test("Node 22/24 LTS still fails without --demo, in host-Node-only DATABASE_URL mode, or on Node 20", async (t) => {
    const noDemo = await nodeCheckOf(options(t, current(), { demo: false, nodeVersion: "v24.11.0" }));
    assert.equal(noDemo.status, "fail");

    const hostNode = options(t, current(), { demo: true, nodeVersion: "v24.11.0" });
    writeFileSync(join(hostNode.cwd, ".env"), "DATABASE_URL=postgres://u:p@db/x\n");
    assert.equal((await nodeCheckOf(hostNode)).status, "fail");

    const engineDown = await nodeCheckOf(options(t, {}, { demo: true, nodeVersion: "v24.11.0" }));
    assert.equal(engineDown.status, "fail");

    const node20 = await nodeCheckOf(options(t, current(), { demo: true, nodeVersion: "v20.19.0" }));
    assert.equal(node20.status, "fail");
  });
});

describe("remote security checks", () => {
  test("non-loopback https apiUrl probes /internal/cron/reconcile-stripe for 404 and validates HSTS max-age", async (t) => {
    const checks = await doctor(options(t, {
      ...current("0.1.0-beta.8", REMOTE_ENGINE, { "strict-transport-security": "max-age=31536000; includeSubDomains" }),
      [`${REMOTE_ENGINE}${REMOTE_CRON_PROBE_PATH}`]: missing,
    }, { apiUrl: REMOTE_ENGINE }));
    const cron = checks.find((c) => c.name === "remote /internal/cron")!;
    const hsts = checks.find((c) => c.name === "remote hsts")!;
    assert.equal(cron.status, "ok");
    assert.match(cron.detail, /\/internal\/cron\/reconcile-stripe returned 404/);
    assert.equal(hsts.status, "ok");
    assert.match(hsts.detail, /max-age=31536000/);
  });

  test("exposed /internal/cron/reconcile-stripe returning 200, 401, or 403 fails; missing, disabled, or malformed HSTS warns", async (t) => {
    for (const status of [200, 401, 403] as const) {
      const checks = await doctor(options(t, {
        ...current("0.1.0-beta.8", REMOTE_ENGINE),
        [`${REMOTE_ENGINE}${REMOTE_CRON_PROBE_PATH}`]: () => new Response("exposed", { status }),
      }, { apiUrl: REMOTE_ENGINE }));
      const cron = checks.find((c) => c.name === "remote /internal/cron")!;
      const hsts = checks.find((c) => c.name === "remote hsts")!;
      assert.equal(cron.status, "fail", `status ${status}`);
      assert.match(cron.detail, new RegExp(`answered ${status}`));
      assert.equal(hsts.status, "warn");
      assert.match(hsts.detail, /Strict-Transport-Security/);
    }

    for (const badHeader of [
      "max-age=0",
      "max-age=0; includeSubDomains",
      "includeSubDomains",
      "max-age=abc",
      "max-age=31536000; max-age=60",
    ]) {
      const checks = await doctor(options(t, {
        ...current("0.1.0-beta.8", REMOTE_ENGINE, { "strict-transport-security": badHeader }),
        [`${REMOTE_ENGINE}${REMOTE_CRON_PROBE_PATH}`]: missing,
      }, { apiUrl: REMOTE_ENGINE }));
      const hsts = checks.find((c) => c.name === "remote hsts")!;
      assert.equal(hsts.status, "warn", badHeader);
      assert.match(hsts.detail, /invalid or disabled Strict-Transport-Security/);
    }

    assert.deepEqual(parseHstsMaxAge('max-age="31536000"; includeSubDomains'), { ok: true, maxAge: 31536000 });
  });

  test("--remote-security enables the checks on loopback, while default loopback skips them cleanly", async (t) => {
    const localChecks = await doctor(options(t, current()));
    assert.equal(localChecks.find((c) => c.name === "remote /internal/cron"), undefined);
    assert.equal(localChecks.find((c) => c.name === "remote hsts"), undefined);

    const explicitChecks = await doctor(options(t, {
      ...current(),
      [`${ENGINE}${REMOTE_CRON_PROBE_PATH}`]: missing,
    }, { remoteSecurity: true }));
    assert.equal(explicitChecks.find((c) => c.name === "remote /internal/cron")?.status, "ok");
    assert.equal(explicitChecks.find((c) => c.name === "remote hsts")?.status, "warn");
  });
});
