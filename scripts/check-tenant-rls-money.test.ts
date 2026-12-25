import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createShopApp } from "../src/server.ts";
import { runTenantRlsMoneyGate } from "./check-tenant-rls-money.ts";

test("tenant RLS money gate passes all 10 steps on production createShopApp", async () => {
  const result = await runTenantRlsMoneyGate({ tag: "rls_gate_pass" });
  assert.equal(result.ok, true, result.error ?? JSON.stringify(result.steps));
  assert.equal(result.steps.length, 10);
  assert.ok(result.steps.every((step) => step.ok));
});

test("tenant RLS money gate fails when createShopApp accepts a bypassing role", async () => {
  const broken: typeof createShopApp = async (db, options) => {
    const env = options?.env ? { ...options.env } : {};
    delete env.ARCHWAY_REQUIRE_TENANT_RLS;
    return createShopApp(db, { ...options, env });
  };
  const result = await runTenantRlsMoneyGate({ createApp: broken, tag: "rls_gate_bypass" });
  assert.equal(result.ok, false);
  const failed = result.steps.at(-1);
  assert.equal(failed?.name, "posture_rejects_bypassing_role");
  assert.equal(failed?.ok, false);
  assert.match(failed?.detail ?? "", /Missing expected rejection/);
});

test("tenant RLS money gate fails when Shop A checkout start returns 404 under restricted role", async () => {
  const broken: typeof createShopApp = async (db, options) => {
    const inner = await createShopApp(db, options);
    const wrapped = new Hono();
    wrapped.all("*", (c) => {
      const url = new URL(c.req.url);
      if (url.hostname === "a.shop.test" && /^\/checkouts?\//.test(url.pathname)) {
        return c.json({ error: "not found" }, 404);
      }
      return inner.fetch(c.req.raw, c.env);
    });
    return wrapped;
  };
  const result = await runTenantRlsMoneyGate({ createApp: broken, tag: "rls_gate_unbound" });
  assert.equal(result.ok, false);
  const failed = result.steps.at(-1);
  assert.equal(failed?.name, "unbound_checkout_start_under_nobypassrls");
  assert.equal(failed?.ok, false);
  assert.match(failed?.detail ?? "", /Shop A checkout start failed with HTTP 404/);
});

test("tenant RLS money gate fails when cross-host storefront token request is not refused", async () => {
  const broken: typeof createShopApp = async (db, options) => {
    const inner = await createShopApp(db, options);
    const wrapped = new Hono();
    wrapped.all("*", (c) => {
      const url = new URL(c.req.url);
      const token = c.req.header("x-shopify-storefront-access-token");
      if (url.hostname === "b.shop.test" && url.pathname.endsWith("/graphql.json") && token?.startsWith("tok-a-")) {
        return c.json({ data: { leaked: true } }, 200);
      }
      return inner.fetch(c.req.raw, c.env);
    });
    return wrapped;
  };
  const result = await runTenantRlsMoneyGate({ createApp: broken, tag: "rls_gate_crosshost" });
  assert.equal(result.ok, false);
  const failed = result.steps.at(-1);
  assert.equal(failed?.name, "storefront_cart_and_cross_host_refusal");
  assert.equal(failed?.ok, false);
  assert.match(failed?.detail ?? "", /expected 404 on cross-host storefront token, got 200/);
});

test("tenant RLS money gate fails when Shop B canary leaks into a Shop A response", async () => {
  const broken: typeof createShopApp = async (db, options) => {
    const inner = await createShopApp(db, options);
    const wrapped = new Hono();
    wrapped.all("*", async (c) => {
      const response = await inner.fetch(c.req.raw, c.env);
      const url = new URL(c.req.url);
      if (url.hostname === "a.shop.test" && url.pathname === "/orders/thanks" && response.status === 200) {
        const html = await response.text();
        return new Response(`${html}<!-- BRAVO-TENANT-CANARY -->`, { status: response.status, headers: response.headers });
      }
      return response;
    });
    return wrapped;
  };
  const result = await runTenantRlsMoneyGate({ createApp: broken, tag: "rls_gate_leak" });
  assert.equal(result.ok, false);
  const failed = result.steps.at(-1);
  assert.equal(failed?.name, "thanks_page_capability_and_cross_host_refusal");
  assert.equal(failed?.ok, false);
  assert.match(failed?.detail ?? "", /Shop A thanks page leaked cross-tenant token BRAVO-TENANT-CANARY/);
});
