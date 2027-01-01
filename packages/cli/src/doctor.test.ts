import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { API_VERSION } from "../../../src/http/api-version.ts";
import { compareVersions, doctor, PREBUILT_REMEDIATION } from "./doctor.ts";
import type { DoctorOptions } from "./doctor.ts";

const ENGINE = "http://engine.test";
const html = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
const missing = () => new Response("", { status: 404 });
const current = (): Record<string, () => Response> => ({
  [`${ENGINE}/health`]: () => Response.json({ ok: true }),
  [`${ENGINE}/ready`]: () => Response.json({ ok: true }),
  [`${ENGINE}/playground`]: html,
  [`${ENGINE}/.well-known/ucp`]: () => Response.json({ ucp: { version: "2026-01-11" } }),
  [`${ENGINE}/`]: () => Response.json({ service: "archway-commerce", apiVersion: API_VERSION }),
  "http://admin.test/api/health": () => Response.json({ ok: true }),
});

function options(t: TestContext, routes: Record<string, () => Response>, over: Partial<DoctorOptions> = {}): DoctorOptions {
  const cwd = mkdtempSync(join(tmpdir(), "archway-doctor-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    apiUrl: ENGINE, adminUrl: "http://admin.test", cwd, env: {}, nodeVersion: "v26.1.0", localVersion: "0.1.0-beta.6",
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
  test("a current engine that serves /ready, /playground and /.well-known/ucp at this API version passes", async (t) => {
    const check = await versionCheck(options(t, current()));
    assert.equal(check.status, "ok");
    assert.equal(check.detail, `serves /ready, /playground, /.well-known/ucp at API ${API_VERSION}; checkout 0.1.0-beta.6`);
    const reported = await versionCheck(options(t, { ...current(), [`${ENGINE}/health`]: () => Response.json({ ok: true }, { headers: { "x-archway-version": "0.1.0-beta.6" } }) }));
    assert.equal(reported.status, "ok");
    assert.match(reported.detail, /engine 0\.1\.0-beta\.6; checkout 0\.1\.0-beta\.6$/);
  });

  test("a stale engine that answers /health but not /ready or /playground fails with the prebuilt pull command", async (t) => {
    for (const gone of ["/ready", "/playground"]) {
      const check = await versionCheck(options(t, { ...current(), [`${ENGINE}${gone}`]: missing }));
      assert.equal(check.status, "fail", gone);
      assert.match(check.detail, new RegExp(`it answers /health but not ${gone}`));
      assert.match(check.detail, /stale prebuilt Docker image/);
      assert.ok(check.detail.includes(PREBUILT_REMEDIATION), check.detail);
    }
    const old = await versionCheck(options(t, { ...current(), [`${ENGINE}/ready`]: missing, [`${ENGINE}/playground`]: missing, [`${ENGINE}/.well-known/ucp`]: missing, [`${ENGINE}/`]: missing }));
    assert.equal(old.status, "fail");
    assert.match(old.detail, /not \/ready or \/playground or \/\.well-known\/ucp/);
    assert.equal(PREBUILT_REMEDIATION, "docker compose -f docker-compose.prebuilt.yml pull && docker compose -f docker-compose.prebuilt.yml up -d");
  });

  test("an engine that reports an older release or another API version fails; a newer release warns", async (t) => {
    const older = await versionCheck(options(t, { ...current(), [`${ENGINE}/`]: () => Response.json({ apiVersion: API_VERSION, version: "0.1.0-beta.4" }) }));
    assert.equal(older.status, "fail");
    assert.match(older.detail, /reports version 0\.1\.0-beta\.4, older than this checkout's 0\.1\.0-beta\.6/);
    assert.ok(older.detail.includes(PREBUILT_REMEDIATION));
    const header = await versionCheck(options(t, { ...current(), [`${ENGINE}/health`]: () => Response.json({ ok: true }, { headers: { "x-archway-version": "0.0.9" } }) }));
    assert.equal(header.status, "fail");
    const api = await versionCheck(options(t, { ...current(), [`${ENGINE}/`]: () => Response.json({ apiVersion: "2026-07" }) }));
    assert.equal(api.status, "fail");
    assert.match(api.detail, new RegExp(`it serves API 2026-07, this checkout ${API_VERSION}`));
    const newer = await versionCheck(options(t, { ...current(), [`${ENGINE}/`]: () => Response.json({ apiVersion: API_VERSION, version: "0.1.0" }) }));
    assert.equal(newer.status, "warn");
    assert.match(newer.detail, /newer than this checkout's 0\.1\.0-beta\.6; update the checkout/);
  });

  test("only /.well-known/ucp missing warns; an engine that is down skips; production skips /playground without failing", async (t) => {
    const ucp = await versionCheck(options(t, { ...current(), [`${ENGINE}/.well-known/ucp`]: missing }));
    assert.equal(ucp.status, "warn");
    assert.match(ucp.detail, /no shop is mapped to this host, or the engine predates it/);
    const down = await versionCheck(options(t, { "http://admin.test/api/health": () => Response.json({ ok: true }) }));
    assert.equal(down.status, "skip");
    const prod = await versionCheck(options(t, { ...current(), [`${ENGINE}/playground`]: missing }, { env: { NODE_ENV: "production" } }));
    assert.equal(prod.status, "ok");
    assert.match(prod.detail, /^serves \/ready, \/\.well-known\/ucp/);
  });

  test("the repository version is the default and release versions order prereleases below releases", async (t) => {
    const check = await versionCheck(options(t, current(), { localVersion: undefined }));
    assert.match(check.detail, /checkout \d+\.\d+\.\d+/);
    assert.ok(compareVersions("0.1.0-beta.4", "0.1.0-beta.6") < 0);
    assert.ok(compareVersions("0.1.0-beta.10", "0.1.0-beta.6") > 0);
    assert.ok(compareVersions("0.1.0", "0.1.0-beta.6") > 0);
    assert.ok(compareVersions("v1.2.3", "1.2.3") === 0);
    assert.ok(compareVersions("0.2.0", "0.10.0") < 0);
  });
});
