import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { UserError } from "../admin/input.ts";
import { adminRoutes } from "../admin/routes.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import {
  areExperimentalAdaptersEnabled,
  assertExperimentalSettingsAllowed,
  EXPERIMENTAL_FRAUD_PROVIDERS,
  EXPERIMENTAL_LANDED_COST_PROVIDERS,
  EXPERIMENTAL_PAYMENT_PROVIDERS,
  EXPERIMENTAL_TAX_PROVIDERS,
  experimentalAdapterMessage,
  isExperimentalProvider,
} from "./experimental.ts";

describe("experimental BYOK adapter gating", () => {
  test("provider sets match Phase 1 unverified preview adapters and exclude Phase 1 defaults", () => {
    assert.deepEqual([...EXPERIMENTAL_PAYMENT_PROVIDERS].sort(), ["adyen", "authorizenet", "nmi"]);
    assert.deepEqual([...EXPERIMENTAL_TAX_PROVIDERS].sort(), ["anrok", "avalara"]);
    assert.deepEqual([...EXPERIMENTAL_LANDED_COST_PROVIDERS].sort(), ["zonos"]);
    assert.deepEqual([...EXPERIMENTAL_FRAUD_PROVIDERS].sort(), ["nofraud", "signifyd"]);
    for (const core of ["stripe", "paypal", "braintree", "stripe_tax", "none"]) {
      assert.equal(isExperimentalProvider(core), false, core);
    }
    for (const preview of ["adyen", "nmi", "authorizenet", "avalara", "anrok", "zonos", "signifyd", "nofraud"]) {
      assert.equal(isExperimentalProvider(preview), true, preview);
    }
  });

  test("areExperimentalAdaptersEnabled defaults false and accepts only 1 or true", () => {
    for (const env of [{}, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "0" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "false" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "yes" }]) {
      assert.equal(areExperimentalAdaptersEnabled(env), false, JSON.stringify(env));
    }
    for (const env of [{ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "true" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "TRUE" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: " 1 " }]) {
      assert.equal(areExperimentalAdaptersEnabled(env), true, JSON.stringify(env));
    }
  });

  test("assertExperimentalSettingsAllowed rejects selecting preview adapters with 422 when disabled, and permits Phase 1 defaults and clearing", () => {
    const blocked: [string, string][] = [
      ["payments.primary", "adyen"],
      ["payments.primary", "nmi"],
      ["payments.primary", "authorizenet"],
      ["tax.provider", "avalara"],
      ["tax.provider", "anrok"],
      ["landedCost.provider", "zonos"],
      ["fraud.provider", "signifyd"],
      ["fraud.provider", "nofraud"],
    ];
    for (const [field, provider] of blocked) {
      assert.throws(
        () => assertExperimentalSettingsAllowed({ [field]: provider }, {}),
        (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED" && err.message === experimentalAdapterMessage(provider),
        `${field}=${provider}`,
      );
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed({ [field]: provider }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }));
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed({ [field]: provider }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "true" }));
    }
    // Phase 1 defaults and clears are always allowed even when flag is off.
    for (const patch of [
      { "payments.primary": "stripe" },
      { "payments.primary": "paypal" },
      { "payments.primary": "braintree" },
      { "payments.primary": null },
      { "tax.provider": "stripe_tax" },
      { "tax.provider": "none" },
      { "landedCost.provider": "none" },
      { "fraud.provider": "none" },
    ]) {
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed(patch, {}));
    }
  });

  test("PATCH /settings refuses preview adapters with HTTP 422 by default and GET /payments exposes experimentalAdaptersEnabled", async (t) => {
    const { db, drop } = await testDatabase("exp_gate");
    t.after(drop);
    const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
    const platform = platformShopRoutes(db, platformKey);
    const made = await platform.request("/admin/v1/platform/shops", {
      method: "POST",
      headers: { authorization: "Bearer " + platformKey, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ name: "Phase1", handle: "phase1-" + randomUUID() }),
    });
    assert.equal(made.status, 201);
    const { orgId, staffKey } = await made.json() as { orgId: string; staffKey: string };

    const lockedAdmin = adminRoutes(db, { connect: { env: {} } });
    const unlockedAdmin = adminRoutes(db, { connect: { env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" } } });
    const req = (app: ReturnType<typeof adminRoutes>, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method,
        headers: { authorization: "Bearer " + staffKey, "content-type": "application/json", "idempotency-key": randomUUID() },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // GET /payments exposes experimentalAdaptersEnabled cleanly.
    const lockedPayments = await (await req(lockedAdmin, "GET", "/payments")).json() as { experimentalAdaptersEnabled: boolean };
    assert.equal(lockedPayments.experimentalAdaptersEnabled, false);
    const unlockedPayments = await (await req(unlockedAdmin, "GET", "/payments")).json() as { experimentalAdaptersEnabled: boolean };
    assert.equal(unlockedPayments.experimentalAdaptersEnabled, true);

    // Phase 1 defaults succeed when flag is off.
    for (const body of [
      { payments: { primary: "stripe" } },
      { payments: { primary: "braintree" } },
      { payments: { primary: "paypal" } },
      { tax: { provider: "stripe_tax" } },
      { tax: { provider: "none" } },
      { landedCost: { provider: "none" } },
      { fraud: { provider: "none" } },
    ]) {
      const res = await req(lockedAdmin, "PATCH", "/settings", body);
      assert.equal(res.status, 200, JSON.stringify(body) + " -> " + await res.text());
    }

    // All unverified preview adapters fail with HTTP 422 and actionable message when flag is off.
    for (const [provider, body] of [
      ["adyen", { payments: { primary: "adyen" } }],
      ["nmi", { payments: { primary: "nmi" } }],
      ["authorizenet", { payments: { primary: "authorizenet" } }],
      ["avalara", { tax: { provider: "avalara" } }],
      ["anrok", { tax: { provider: "anrok" } }],
      ["zonos", { landedCost: { provider: "zonos" } }],
      ["signifyd", { fraud: { provider: "signifyd" } }],
      ["nofraud", { fraud: { provider: "nofraud" } }],
    ] as const) {
      const denied = await req(lockedAdmin, "PATCH", "/settings", body);
      assert.equal(denied.status, 422, provider);
      const payload = await denied.json() as { error: string; userErrors: { code: string; message: string }[] };
      assert.equal(payload.error, experimentalAdapterMessage(provider));
      assert.equal(payload.userErrors[0]?.code, "EXPERIMENTAL_ADAPTER_DISABLED");

      // Opt-in flag unlocks sandbox configuration.
      const allowed = await req(unlockedAdmin, "PATCH", "/settings", body);
      assert.equal(allowed.status, 200, `${provider} should succeed with ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1: ${await allowed.text()}`);
    }
  });
});
