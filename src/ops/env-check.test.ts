// A live deployment refuses to start only without its two deployment-wide secrets, or with a value the operator set and got wrong; whatever a shop may
// store in its own settings is logged when absent, not refused. A preview starts and logs; a developer's machine is never touched. Messages carry
// names, never values.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { adminRoutes } from "../admin/routes.ts";
import { grantAppRole, restrictedConnection } from "../db/rls-test-support.ts";
import { createShopApp } from "../server.ts";
import { loadShopSettings } from "../shop/settings.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import { assertDeploymentEnv, requiresTenantRlsPosture } from "./env-check.ts";
import { setLogSink } from "./log.ts";

/** The only names a live deployment cannot start without: no shop can store them. */
const SECRETS: NodeJS.ProcessEnv = { ARCHWAY_SECRETS_KEY: randomBytes(32).toString("base64"), CRON_SECRET: "cron-secret-value" };
/** Names a shop may store in its own settings, and the two optional ones. Each value is distinctive, so a message that leaked one would be caught. */
const RECOMMENDED: NodeJS.ProcessEnv = {
  ARCHWAY_CUSTOMER_SECRET: "customer-secret-value-0123456789abcdef",
  ARCHWAY_PUBLIC_URL: "https://api.shop.example",
  ARCHWAY_STOREFRONT_URL: "https://www.shop.example",
  STOREFRONT_ORIGIN: "https://www.shop.example",
  EMAIL_PROVIDER: "resend",
  STRIPE_PUBLISHABLE_KEY: "pk_test_example",
  STRIPE_WEBHOOK_SECRET: "whsec_value",
  ARCHWAY_ADMIN_TOKEN: "admin-token-value",
};
const COMPLETE = { ...SECRETS, ...RECOMMENDED, EMAIL_FROM: "orders@shop.example", RESEND_API_KEY: "resend-test-value", SMTP_HOST: "smtp.shop.example" };
const URLS = ["ARCHWAY_PUBLIC_URL", "ARCHWAY_STOREFRONT_URL", "STOREFRONT_ORIGIN"];
const LIVE_STRIPE = { STRIPE_SECRET_KEY: "sk_live_not_a_real_key", ARCHWAY_ALLOW_LIVE_STRIPE: "1" };

const RECOMMENDED_MISSING = "config.env_recommended_missing";
const INCOMPLETE = "config.env_incomplete";

const without = (name: string): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(COMPLETE).filter(([key]) => key !== name));

/** What one start does: the error it throws, if any, and its error-level log lines. */
const start = (env: NodeJS.ProcessEnv): { error?: Error; lines: string[] } => {
  const lines: string[] = [];
  const restore = setLogSink((line, level) => { if (level === "error") lines.push(line); });
  try { assertDeploymentEnv(env); return { lines }; } catch (error) { return { error: error as Error, lines }; } finally { restore(); }
};

const assertNoValue = (text: string) => {
  for (const value of Object.values(COMPLETE)) if (value && !/^https:/.test(value) && value !== "resend") assert.ok(!text.includes(value), `leaked a value: ${text}`);
};

type Kind = "live" | "preview" | "local";
const DEPLOYMENTS: [string, NodeJS.ProcessEnv, Kind][] = [
  ["VERCEL_ENV=production", { VERCEL_ENV: "production" }, "live"],
  ["no VERCEL_ENV, NODE_ENV=production", { NODE_ENV: "production" }, "live"],
  ["VERCEL_ENV=preview, NODE_ENV=production", { VERCEL_ENV: "preview", NODE_ENV: "production" }, "preview"],
  ["VERCEL_ENV=development", { VERCEL_ENV: "development" }, "local"],
  ["a developer's machine", {}, "local"],
  // A live Stripe key moves real money, so it is live whatever VERCEL_ENV says.
  ["a live Stripe key on VERCEL_ENV=preview", { ...LIVE_STRIPE, VERCEL_ENV: "preview" }, "live"],
];

/**
 * What a case is. "complete": nothing to say. "absent": something a shop may store is missing or selects nothing, so a deployment logs it.
 * "refused": a deployment-wide secret is missing or a set value is wrong, so a live deployment refuses and a preview logs.
 */
type Case = { label: string; env: NodeJS.ProcessEnv; kind: "complete" | "absent" | "refused"; names: string[]; problem?: RegExp };
const CASES: Case[] = [
  { label: "only the two secrets set", env: SECRETS, kind: "absent", names: Object.keys(RECOMMENDED) },
  { label: "everything set", env: COMPLETE, kind: "complete", names: [] },
  ...Object.keys(SECRETS).map((name): Case => ({ label: `${name} missing`, env: without(name), kind: "refused", names: [name], problem: new RegExp(`\\b${name} is not set`) })),
  ...URLS.flatMap((name): Case[] => [
    { label: `${name} a loopback address`, env: { ...COMPLETE, [name]: "http://localhost:4318" }, kind: "refused", names: [name], problem: new RegExp(`\\b${name} names this machine`) },
    { label: `${name} ftp://`, env: { ...COMPLETE, [name]: "ftp://www.shop.example" }, kind: "refused", names: [name], problem: new RegExp(`\\b${name} is not an http\\(s\\) URL`) },
  ]),
  { label: "ARCHWAY_CUSTOMER_SECRET 31 characters", env: { ...COMPLETE, ARCHWAY_CUSTOMER_SECRET: "x".repeat(31) }, kind: "absent", names: ["ARCHWAY_CUSTOMER_SECRET"] },
  { label: "ARCHWAY_CUSTOMER_SECRET 32 characters with spaces at the edges", env: { ...COMPLETE, ARCHWAY_CUSTOMER_SECRET: ` ${"z".repeat(30)} ` }, kind: "absent", names: ["ARCHWAY_CUSTOMER_SECRET"] },
  { label: "EMAIL_PROVIDER=log", env: { ...COMPLETE, EMAIL_PROVIDER: "log" }, kind: "absent", names: ["EMAIL_PROVIDER"] },
];

describe("start-up, by deployment and environment", () => {
  for (const [deployment, host, kind] of DEPLOYMENTS) {
    for (const { label, env, kind: what, names, problem } of CASES) {
      const expected = kind === "local" || what === "complete" ? "silent" : what === "absent" ? "logs what is absent" : kind === "live" ? "refuses" : "logs the problem";
      test(`${deployment}, ${label}: ${expected}`, () => {
        const { error, lines } = start({ ...env, ...host });
        const named = (text: string) => Object.keys(COMPLETE).filter((name) => new RegExp(`\\b${name}\\b`).test(text));
        if (expected === "refuses") {
          assert.ok(error, "it started");
          assert.match(error.message, problem!);
          assert.deepEqual(named(error.message), names, error.message);
          assertNoValue(error.message);
          return;
        }
        assert.equal(error, undefined, error?.message);
        if (expected === "silent") return assert.deepEqual(lines, []);
        assert.equal(lines.length, 1, lines.join("\n"));
        assert.match(lines[0], new RegExp(expected === "logs what is absent" ? RECOMMENDED_MISSING : INCOMPLETE));
        if (problem) assert.match(lines[0], problem);
        assert.deepEqual(named(lines[0]), names, lines[0]);
        assertNoValue(lines[0]);
      });
    }
  }
});

describe("what the RUNBOOK calls a preview", () => {
  for (const host of [{ VERCEL_ENV: "development", NODE_ENV: "production" }, { ARCHWAY_ENV: "staging" }, { VERCEL_ENV: "preview", ARCHWAY_ENV: "local" }]) {
    test(`${JSON.stringify(host)} with CRON_SECRET missing starts and logs it`, () => {
      const { error, lines } = start({ ...without("CRON_SECRET"), ...host });
      assert.equal(error, undefined, error?.message);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], /config\.env_incomplete.*CRON_SECRET is not set/);
    });
  }
});

describe("a live deployment", () => {
  const LIVE = { VERCEL_ENV: "production" };

  test("every live startup requires persistent session signing material, even with a padded host setting", () => {
    const { error } = start({ VERCEL_ENV: " production ", CRON_SECRET: SECRETS.CRON_SECRET });
    assert.match(error?.message ?? "", /ARCHWAY_SECRETS_KEY is not set/);
  });

  for (const name of Object.keys(SECRETS)) {
    test(`a blank ${name} is not set`, () => {
      assert.match(start({ ...LIVE, ...COMPLETE, [name]: "   " }).error?.message ?? "(it started)", new RegExp(`\\b${name} is not set`));
    });
  }

  test("with everything missing it refuses naming only the two secrets, and logs every other name once", () => {
    const { error, lines } = start(LIVE);
    assert.equal(error?.message, "This live deployment will not start: ARCHWAY_SECRETS_KEY is not set; CRON_SECRET is not set. Set each one in the production environment (docs/RUNBOOK.md, start-up).");
    assert.equal(lines.length, 1, lines.join("\n"));
    for (const name of Object.keys(RECOMMENDED)) assert.match(lines[0], new RegExp(`\\b${name} is not set`));
  });

  test("the absent line says what stands in for each name", () => {
    const [line] = start({ ...LIVE, ...SECRETS }).lines;
    for (const setting of ["customer.secret", "urls.publicUrl", "urls.storefrontUrl", "urls.storefrontOrigin", "email.provider", "stripe.webhookSecret"]) assert.ok(line.includes(setting), `${setting} in ${line}`);
    assert.match(line, /unless every shop stores it in its own settings/);
    assert.match(line, /ARCHWAY_ADMIN_TOKEN is not set: needed unless scripts and CI use shop owner keys/);
  });

  for (const name of URLS) {
    for (const url of ["https://shop.localhost.", "http://127.0.0.1", "http://127.1.2.3:3000", "http://0.0.0.0:3000", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[::ffff:7f00:1]", "https://LOCALHOST."]) {
      test(`refuses ${name}=${url}`, () => {
        assert.match(start({ ...LIVE, ...COMPLETE, [name]: url }).error?.message ?? "(it started)", new RegExp(`${name} names this machine`));
      });
    }
  }

  test("refuses an address with no scheme", () => {
    assert.match(start({ ...LIVE, ...COMPLETE, ARCHWAY_PUBLIC_URL: "api.shop.example" }).error?.message ?? "(it started)", /ARCHWAY_PUBLIC_URL is not an http\(s\) URL/);
  });

  test("a customer secret of exactly 32 characters is enough", () => {
    assert.deepEqual(start({ ...LIVE, ...COMPLETE, ARCHWAY_CUSTOMER_SECRET: "y".repeat(32) }), { lines: [] });
  });

  for (const provider of ["log", "LOG", " Log ", "sendgrid", "resend-test"]) {
    test(`EMAIL_PROVIDER=${JSON.stringify(provider)} starts and is logged as selecting no sending transport`, () => {
      const { error, lines } = start({ ...LIVE, ...COMPLETE, EMAIL_PROVIDER: provider });
      assert.equal(error, undefined, error?.message);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], /config\.env_recommended_missing.*EMAIL_PROVIDER selects no sending transport/);
    });
  }

  test("a headless deployment needs no development shop or storefront hook and only a partial hook warns", () => {
    const env = { ...LIVE, ...COMPLETE };
    const url = "https://shop.example/hooks";
    const secret = "webhook-test-value";
    assert.deepEqual(start(env), { lines: [] });
    assert.deepEqual(start({ ...env, ARCHWAY_STOREFRONT_WEBHOOK_URL: url, SHOPIFY_WEBHOOK_SECRET: secret }), { lines: [] });
    const missingKey = start({ ...env, ARCHWAY_STOREFRONT_WEBHOOK_URL: url });
    assert.equal(missingKey.error, undefined);
    assert.match(missingKey.lines[0], /SHOPIFY_WEBHOOK_SECRET is not set/);
    const missingUrl = start({ ...env, SHOPIFY_WEBHOOK_SECRET: secret, ARCHWAY_STOREFRONT_WEBHOOK_URL: " " });
    assert.equal(missingUrl.error, undefined);
    assert.match(missingUrl.lines[0], /ARCHWAY_STOREFRONT_WEBHOOK_URL is not set/);
    assert.doesNotMatch(missingUrl.lines[0], /webhook-test-value|ARCHWAY_SHOP_ORG_ID/);
  });

  test("only the active transport needs credentials, and preview still starts", () => {
    const resend = start({ ...LIVE, ...without("RESEND_API_KEY") });
    assert.equal(resend.error, undefined);
    assert.match(resend.lines[0], /RESEND_API_KEY is not set/);
    const smtp = start({ VERCEL_ENV: "preview", ...without("SMTP_HOST"), EMAIL_PROVIDER: " SMTP ", SMTP_USER: "sender", RESEND_API_KEY: "", EMAIL_FROM: "" });
    assert.equal(smtp.error, undefined);
    assert.match(smtp.lines[0], /EMAIL_FROM.*SMTP_HOST.*SMTP_PASSWORD/);
    assert.doesNotMatch(smtp.lines[0], /RESEND_API_KEY|sender/);
  });

  for (const provider of ["resend", "smtp", "RESEND", " Smtp "]) {
    test(`EMAIL_PROVIDER=${JSON.stringify(provider)} selects a sending transport, so nothing is said`, () => {
      assert.deepEqual(start({ ...LIVE, ...COMPLETE, EMAIL_PROVIDER: provider }), { lines: [] });
    });
  }

  test("a dev-only switch starts but is reported at error level, by name only", () => {
    for (const name of ["ARCHWAY_WEBHOOKS_ALLOW_HTTP", "ARCHWAY_DEV_ASSUME_CONSENT"]) {
      const { error, lines } = start({ ...LIVE, ...COMPLETE, [name]: "1" });
      assert.equal(error, undefined);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], new RegExp(name));
    }
  });
});

describe("fraud provider environments (P7 Gate P2-2, the single-host Signifyd live gate)", () => {
  const LIVE = { VERCEL_ENV: "production" };
  const PREVIEW = { VERCEL_ENV: "preview", NODE_ENV: "production" };
  const SIGNIFYD_KEY = "signifyd-key-value-do-not-log";
  const NOFRAUD_KEY = "nofraud-key-value-do-not-log";
  const OPT_IN = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
  const noKey = (text: string) => { for (const key of [SIGNIFYD_KEY, NOFRAUD_KEY]) assert.ok(!text.includes(key), `leaked a key: ${text}`); };

  for (const name of ["SIGNIFYD_ENVIRONMENT", "NOFRAUD_ENVIRONMENT"]) {
    for (const value of ["staging", "live", "Production", " production "]) {
      test(`${name}=${JSON.stringify(value)} is refused live and logged on a preview`, () => {
        const problem = new RegExp(`\\b${name} is not sandbox or production`);
        const live = start({ ...LIVE, ...COMPLETE, ...OPT_IN, [name]: value });
        assert.match(live.error?.message ?? "(it started)", problem);
        assertNoValue(live.error!.message);
        const preview = start({ ...PREVIEW, ...COMPLETE, ...OPT_IN, [name]: value });
        assert.equal(preview.error, undefined, preview.error?.message);
        assert.equal(preview.lines.length, 1, preview.lines.join("\n"));
        assert.match(preview.lines[0], new RegExp(`${INCOMPLETE}.*${problem.source}`));
      });
    }

    test(`${name}=production without ARCHWAY_ALLOW_LIVE_PAYMENTS=1 is refused live and logged on a preview`, () => {
      const problem = new RegExp(`\\b${name} is production without ARCHWAY_ALLOW_LIVE_PAYMENTS=1`);
      for (const optIn of [{}, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "true" }]) {
        assert.match(start({ ...LIVE, ...COMPLETE, ...optIn, [name]: "production" }).error?.message ?? "(it started)", problem);
        const preview = start({ ...PREVIEW, ...COMPLETE, ...optIn, [name]: "production" });
        assert.equal(preview.error, undefined, preview.error?.message);
        assert.match(preview.lines.join("\n"), new RegExp(`${INCOMPLETE}.*${problem.source}`));
      }
    });

    test(`${name}=production with ARCHWAY_ALLOW_LIVE_PAYMENTS=1, and ${name}=sandbox, are fine`, () => {
      assert.deepEqual(start({ ...LIVE, ...COMPLETE, ...OPT_IN, [name]: "production" }), { lines: [] });
      assert.deepEqual(start({ ...LIVE, ...COMPLETE, [name]: "sandbox" }), { lines: [] });
    });

    test(`${name} is never checked on a developer's machine`, () => {
      assert.deepEqual(start({ ...COMPLETE, [name]: "staging" }), { lines: [] });
      assert.deepEqual(start({ ...COMPLETE, [name]: "production" }), { lines: [] });
    });
  }

  for (const [label, environment] of [["unset", undefined], ["sandbox", "sandbox"], ["blank", "  "]] as const) {
    test(`a live deployment refuses SIGNIFYD_API_KEY with SIGNIFYD_ENVIRONMENT ${label}, naming the variables, never the key`, () => {
      const env: NodeJS.ProcessEnv = { ...LIVE, ...COMPLETE, ...OPT_IN, SIGNIFYD_API_KEY: SIGNIFYD_KEY };
      if (environment !== undefined) env.SIGNIFYD_ENVIRONMENT = environment;
      const { error } = start(env);
      assert.match(error?.message ?? "(it started)", /SIGNIFYD_API_KEY is set on a live deployment without SIGNIFYD_ENVIRONMENT=production/);
      noKey(error!.message);
      assertNoValue(error!.message);
    });
  }

  test("a live Stripe key makes a preview live, so the Signifyd gate applies there too", () => {
    const { error } = start({ ...LIVE_STRIPE, VERCEL_ENV: "preview", ...COMPLETE, SIGNIFYD_API_KEY: SIGNIFYD_KEY, SIGNIFYD_ENVIRONMENT: "sandbox" });
    assert.match(error?.message ?? "(it started)", /SIGNIFYD_API_KEY is set on a live deployment/);
    noKey(error!.message);
  });

  test("a preview may hold a sandbox Signifyd key, and a live deployment a production one with the opt-in", () => {
    assert.deepEqual(start({ ...PREVIEW, ...COMPLETE, SIGNIFYD_API_KEY: SIGNIFYD_KEY, SIGNIFYD_ENVIRONMENT: "sandbox" }), { lines: [] });
    assert.deepEqual(start({ ...PREVIEW, ...COMPLETE, SIGNIFYD_API_KEY: SIGNIFYD_KEY }), { lines: [] });
    assert.deepEqual(start({ ...LIVE, ...COMPLETE, ...OPT_IN, SIGNIFYD_API_KEY: SIGNIFYD_KEY, SIGNIFYD_ENVIRONMENT: "production" }), { lines: [] });
  });

  test("a live production Signifyd key without the opt-in is refused by the opt-in rule, not the label rule", () => {
    const { error } = start({ ...LIVE, ...COMPLETE, SIGNIFYD_API_KEY: SIGNIFYD_KEY, SIGNIFYD_ENVIRONMENT: "production" });
    assert.match(error?.message ?? "(it started)", /SIGNIFYD_ENVIRONMENT is production without ARCHWAY_ALLOW_LIVE_PAYMENTS=1/);
    assert.doesNotMatch(error!.message, /SIGNIFYD_API_KEY is set/);
    noKey(error!.message);
  });

  test("NoFraud's sandbox and production hosts are distinct, so a live deployment may hold a sandbox NoFraud key", () => {
    assert.deepEqual(start({ ...LIVE, ...COMPLETE, NOFRAUD_API_KEY: NOFRAUD_KEY, NOFRAUD_ENVIRONMENT: "sandbox" }), { lines: [] });
    assert.deepEqual(start({ ...LIVE, ...COMPLETE, NOFRAUD_API_KEY: NOFRAUD_KEY }), { lines: [] });
  });

  test("every fraud problem is named at once", () => {
    const { error } = start({ ...LIVE, ...COMPLETE, SIGNIFYD_API_KEY: SIGNIFYD_KEY, SIGNIFYD_ENVIRONMENT: "sandbox", NOFRAUD_ENVIRONMENT: "production" });
    assert.match(error?.message ?? "(it started)", /NOFRAUD_ENVIRONMENT is production without ARCHWAY_ALLOW_LIVE_PAYMENTS=1; SIGNIFYD_API_KEY is set on a live deployment/);
  });
});

describe("the server itself", () => {
  // The shop keeps its addresses, email provider and customer signing secret in its own settings (docs/multi-shop.md); the environment holds only
  // the two deployment-wide secrets. The keyring is read from process.env (src/shop/secrets.ts), so the test sets it there too.
  const SHOP_SETTINGS = {
    urls: { publicUrl: "https://api.stored.example", storefrontUrl: "https://www.stored.example", storefrontOrigin: "https://www.stored.example" },
    email: { provider: "resend" },
  };
  const STORED_CUSTOMER_SECRET = randomBytes(32).toString("hex");
  const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
  const oldKey = process.env.ARCHWAY_SECRETS_KEY;
  let fixture: Awaited<ReturnType<typeof testDatabase>>;
  let appRole: ReturnType<typeof restrictedConnection>;
  let roleName: string;
  let orgId: string;

  const send = (app: { request: (path: string, init: RequestInit) => Response | Promise<Response> }, path: string, method: string, token: string, body: unknown) =>
    app.request(path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(body) });

  before(async () => {
    process.env.ARCHWAY_SECRETS_KEY = SECRETS.ARCHWAY_SECRETS_KEY;
    fixture = await testDatabase("envcheck");
    roleName = `commerce_envcheck_${randomBytes(6).toString("hex")}`;
    const rolePassword = randomBytes(24).toString("hex");
    await fixture.pool.query(`create role ${roleName} login nosuperuser nobypassrls password '${rolePassword}'`);
    await grantAppRole(fixture.pool, roleName);
    appRole = restrictedConnection(fixture.url, roleName, rolePassword, 2);
    const created = await send(platformShopRoutes(fixture.db, platformKey), "/admin/v1/platform/shops", "POST", platformKey, { name: "Stored settings", handle: "stored-" + randomUUID() });
    assert.equal(created.status, 201);
    const shop = await created.json() as { orgId: string; staffKey: string };
    orgId = shop.orgId;
    const admin = adminRoutes(fixture.db, {});
    const path = `/admin/v1/orgs/${orgId}/settings`;
    assert.equal((await send(admin, path, "PATCH", shop.staffKey, SHOP_SETTINGS)).status, 200);
    assert.equal((await send(admin, path + "/secrets", "POST", shop.staffKey, { name: "customer.secret", value: STORED_CUSTOMER_SECRET })).status, 200);
  });
  after(async () => {
    if (oldKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = oldKey;
    try {
      await appRole?.pool.end();
      if (roleName) await fixture?.pool.query(`reassign owned by ${roleName} to current_user; drop owned by ${roleName}; drop role ${roleName}`);
    } finally {
      await fixture?.drop();
    }
  });

  test("VERCEL_ENV=production enforces tenant RLS posture by default and starts cleanly with a restricted login", async () => {
    const stored = await loadShopSettings(fixture.db, orgId);
    assert.deepEqual(stored.urls, { ...stored.urls, ...SHOP_SETTINGS.urls });
    assert.equal(stored.email.provider, "resend");
    assert.equal(stored.customer.secret, STORED_CUSTOMER_SECRET);

    await assert.rejects(createShopApp(fixture.db, { env: { VERCEL_ENV: "production", ...SECRETS } }), /NOSUPERUSER NOBYPASSRLS/);

    const lines: string[] = [];
    const restore = setLogSink((line, level) => { if (level === "error") lines.push(line); });
    try {
      const app = await createShopApp(appRole.db, { env: { VERCEL_ENV: "production", ...SECRETS } });
      assert.equal((await app.request("/health")).status, 200);
    } finally { restore(); }
    const absent = lines.filter((line) => line.includes(RECOMMENDED_MISSING));
    assert.equal(absent.length, 1, lines.join("\n"));
    for (const name of Object.keys(RECOMMENDED)) assert.match(absent[0], new RegExp(`\\b${name}\\b`));
    assertNoValue(lines.join("\n"));
  });

  test("ARCHWAY_REQUIRE_TENANT_RLS=false explicitly opts out of live startup posture verification", async () => {
    const restore = setLogSink(() => {});
    try {
      const app = await createShopApp(fixture.db, { env: { VERCEL_ENV: "production", ARCHWAY_REQUIRE_TENANT_RLS: "false", ...SECRETS } });
      assert.equal((await app.request("/health")).status, 200);
    } finally { restore(); }
  });

  test("requiresTenantRlsPosture defaults on for live deployments unless explicitly disabled", () => {
    assert.equal(requiresTenantRlsPosture({}), false);
    assert.equal(requiresTenantRlsPosture({ VERCEL_ENV: "preview", NODE_ENV: "production" }), false);
    assert.equal(requiresTenantRlsPosture({ VERCEL_ENV: "production" }), true);
    assert.equal(requiresTenantRlsPosture({ NODE_ENV: "production" }), true);
    assert.equal(requiresTenantRlsPosture({ ...LIVE_STRIPE, VERCEL_ENV: "preview" }), true);
    assert.equal(requiresTenantRlsPosture({ VERCEL_ENV: "production", ARCHWAY_REQUIRE_TENANT_RLS: "0" }), false);
    assert.equal(requiresTenantRlsPosture({ VERCEL_ENV: "production", ARCHWAY_REQUIRE_TENANT_RLS: "false" }), false);
    assert.equal(requiresTenantRlsPosture({ ARCHWAY_REQUIRE_TENANT_RLS: "1" }), true);
    assert.equal(requiresTenantRlsPosture({ ARCHWAY_REQUIRE_TENANT_RLS: "true" }), true);
  });

  test("the same without CRON_SECRET refuses, naming it", async () => {
    await assert.rejects(createShopApp(fixture.db, { env: { VERCEL_ENV: "production", ARCHWAY_SECRETS_KEY: SECRETS.ARCHWAY_SECRETS_KEY } }), (error: Error) => {
      assert.equal(error.message, "This live deployment will not start: CRON_SECRET is not set. Set each one in the production environment (docs/RUNBOOK.md, start-up).");
      return true;
    });
  });
});

test("Zonos configuration must be complete and explicit, and startup errors only name the settings", () => {
  const env = { ...COMPLETE, VERCEL_ENV: "production", ZONOS_API_TOKEN: randomUUID(), ZONOS_ACCOUNT_NUMBER: randomUUID() };
  for (const environment of [undefined, "wrong-environment"]) {
    const { error } = start({ ...env, ZONOS_ENVIRONMENT: environment });
    assert.ok(error);
    assert.match(error.message, /ZONOS_ENVIRONMENT/);
    for (const value of [env.ZONOS_API_TOKEN, env.ZONOS_ACCOUNT_NUMBER, "wrong-environment"]) assert.ok(!error.message.includes(value));
  }
  assert.deepEqual(start({ ...env, ZONOS_ENVIRONMENT: "sandbox" }), { lines: [] });
});
