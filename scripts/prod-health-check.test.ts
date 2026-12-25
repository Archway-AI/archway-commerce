import assert from "node:assert/strict";
import { test } from "node:test";
import { checkProductionHealth } from "./prod-health-check.ts";

const env = {
  PROD_API_URL: "https://api.shop.example/",
  PROD_ADMIN_URL: "https://admin.shop.example/",
  PROD_EXTRA_HEALTH_URLS: "https://subs.shop.example/readyz, https://edge.shop.example/healthz",
};

test("returns 0 when API, admin, extra health endpoints are 200 ok and /internal/ops/health is sealed with 404", async () => {
  const seen: { url: string; redirect: RequestRedirect | undefined; hasSignal: boolean }[] = [];
  const result = await checkProductionHealth(env, async (input, init) => {
    const url = String(input);
    seen.push({ url, redirect: init?.redirect, hasSignal: init?.signal instanceof AbortSignal });
    if (url === "https://api.shop.example/health") return Response.json({ ok: true });
    if (url === "https://api.shop.example/internal/ops/health") return new Response("not found", { status: 404 });
    if (url === "https://admin.shop.example/api/health") return Response.json({ ok: true });
    if (url === "https://subs.shop.example/readyz") return Response.json({ ok: true });
    if (url === "https://edge.shop.example/healthz") return new Response("ok", { status: 200 });
    return new Response("unexpected", { status: 500 });
  });
  assert.deepEqual(result, { exitCode: 0, lines: [] });
  assert.deepEqual(seen.map((s) => s.url), [
    "https://api.shop.example/health",
    "https://api.shop.example/internal/ops/health",
    "https://admin.shop.example/api/health",
    "https://subs.shop.example/readyz",
    "https://edge.shop.example/healthz",
  ]);
  assert.ok(seen.every((s) => s.redirect === "manual" && s.hasSignal));
});

test("fails with exit 1 when /internal/ops/health is exposed (not 404) or any health endpoint fails without leaking response bodies or extra hostnames", async () => {
  const secretBody = "TOP_SECRET_STACK_TRACE_12345";
  const result = await checkProductionHealth(
    {
      PROD_API_URL: "https://api.shop.example",
      PROD_ADMIN_URL: "https://admin.shop.example",
      PROD_EXTRA_HEALTH_URLS: "https://private-extra.shop.example/readyz",
    },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/internal/ops/health")) return new Response(secretBody, { status: 401 });
      if (url.endsWith("/api/health")) return new Response(secretBody, { status: 503 });
      if (url.endsWith("/readyz")) return new Response(secretBody, { status: 502 });
      return Response.json({ ok: false, secret: secretBody }, { status: 200 });
    },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.lines.length, 4);
  assert.match(result.lines[0]!, /api \/health/i);
  assert.match(result.lines[1]!, /internal\/ops\/health.*expected 404.*got 401/i);
  assert.match(result.lines[2]!, /admin \/api\/health.*503/i);
  assert.match(result.lines[3]!, /extra health #1.*502/i);
  assert.ok(!result.lines.join("\n").includes(secretBody));
  assert.ok(!result.lines.join("\n").includes("private-extra.shop.example"));
});

test("fails with exit 1 on redirects and transport errors", async () => {
  const result = await checkProductionHealth({ PROD_API_URL: "https://api.shop.example" }, async (input) => {
    if (String(input).endsWith("/internal/ops/health")) throw new Error("sensitive-host-error");
    return new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } });
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.lines.length, 2);
  assert.ok(!result.lines.join("\n").includes("sensitive-host-error"));
});

test("returns exit 2 for missing or invalid URLs before sending any request", async () => {
  const noFetch: typeof fetch = async () => assert.fail("must validate config before fetching");
  for (const badEnv of [
    {},
    { PROD_API_URL: "ftp://api.shop.example" },
    { PROD_API_URL: "https://user:pass@api.shop.example" },
    { PROD_API_URL: "https://api.shop.example", PROD_ADMIN_URL: "not-a-url" },
    { PROD_API_URL: "https://api.shop.example", PROD_EXTRA_HEALTH_URLS: "https://user:pw@subs.shop.example/readyz" },
  ]) {
    const result = await checkProductionHealth(badEnv, noFetch);
    assert.equal(result.exitCode, 2, JSON.stringify(badEnv));
    assert.equal(result.lines.length, 1);
  }
});

test("sends ops alert on failure without leaking extra hostnames, skips alert on healthy, and preserves exit code on alert error", async () => {
  const alerts: string[] = [];
  const alertFetch: typeof fetch = async (_input, init) => {
    alerts.push(String(init?.body ?? ""));
    return new Response("ok", { status: 200 });
  };
  const alertEnv = {
    PROD_API_URL: "https://api.shop.example",
    PROD_EXTRA_HEALTH_URLS: "https://secret-extra.shop.example/readyz",
    ARCHWAY_OPS_ALERT_WEBHOOK_URL: "https://hooks.example.com/ops",
  };

  const okRes = await checkProductionHealth(
    alertEnv,
    async (input) => String(input).endsWith("/internal/ops/health") ? new Response("no", { status: 404 }) : Response.json({ ok: true }),
    alertFetch,
  );
  assert.equal(okRes.exitCode, 0);
  assert.equal(alerts.length, 0);

  const failRes = await checkProductionHealth(
    alertEnv,
    async (input) => {
      if (String(input).endsWith("/internal/ops/health")) return new Response("no", { status: 404 });
      if (String(input).endsWith("/readyz")) return new Response("bad", { status: 503 });
      return Response.json({ ok: true });
    },
    alertFetch,
  );
  assert.equal(failRes.exitCode, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /Extra health #1/);
  assert.ok(!alerts[0]!.includes("secret-extra.shop.example"));

  const failWhenAlertDown = await checkProductionHealth(
    alertEnv,
    async () => new Response("down", { status: 500 }),
    async () => { throw new Error("alert sink down"); },
  );
  assert.equal(failWhenAlertDown.exitCode, 1);
});
