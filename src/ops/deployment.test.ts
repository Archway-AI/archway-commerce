// ARCHWAY_DEV_ASSUME_CONSENT (Mike, 6 Dec 2026): test without a consent banner until consent itself is under test. On a dev or preview deployment the
// tracker, the pixel and the collector treat consent as granted when no consent signal exists; a live deployment ignores the flag; a real denial wins.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createConsent, createPixel } from "../../packages/pixel/src/index.ts";
import type { PixelContext, WireBatch } from "../../packages/pixel/src/index.ts";
import { consentFrom, createTracker } from "../checkout/assets/analytics.js";
import { checkoutDepsFromEnv } from "../checkout/config.ts";
import { BatchError, parseBatch } from "../collect/validate.ts";
import { storefrontOrigin } from "../content/common.ts";
import { settingsFromEnv, shopSettings, useSettingsSource } from "../shop/settings.ts";
import { assertStorefrontConfigured, assumeConsentFromEnv, checkoutOriginOrThrow, DEV_STOREFRONT_ORIGIN, isLiveDeployment, isLocalDeployment } from "./deployment.ts";
import { setLogSink } from "./log.ts";

const ON = { ARCHWAY_DEV_ASSUME_CONSENT: "1" };
const ctx: PixelContext = { document: { location: { href: "https://s.test/p?gclid=abc&utm_source=x", pathname: "/p", search: "?gclid=abc&utm_source=x" }, referrer: "", title: "S" }, navigator: { language: "en", userAgent: "t" } };
const event = (n: number) => ({ event_id: `evt-assume-${n}`, name: "page_viewed", timestamp: new Date().toISOString(), clientId: "c1", sessionId: "s1", context: ctx, data: {} });

describe("the rule", () => {
  test("on in dev and preview; ignored when the deployment is live (production, or a live Stripe key), as ARCHWAY_WEBHOOKS_ALLOW_HTTP is", () => {
    assert.equal(assumeConsentFromEnv(ON), true);
    assert.equal(assumeConsentFromEnv({ ...ON, VERCEL_ENV: "preview" }), true);
    assert.equal(assumeConsentFromEnv({}), false);
    assert.equal(assumeConsentFromEnv({ ARCHWAY_DEV_ASSUME_CONSENT: "true" }), false, "only 1 turns it on");
    for (const live of [{ VERCEL_ENV: "production" }, { NODE_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_not_a_real_key" }]) {
      assert.equal(isLiveDeployment(live), true, JSON.stringify(live));
      assert.equal(assumeConsentFromEnv({ ...ON, ...live }), false, JSON.stringify(live));
    }
    assert.equal(checkoutDepsFromEnv({ ...ON }).assumeConsent, true);
    assert.equal(checkoutDepsFromEnv({ ...ON, VERCEL_ENV: "production", STOREFRONT_ORIGIN: "https://www.shop.example", ARCHWAY_STOREFRONT_URL: "https://www.shop.example", ARCHWAY_PUBLIC_URL: "https://api.shop.example" }).assumeConsent, false);
  });
});

describe("the storefront origin has no fallback outside a developer's machine", () => {
  const SET = { STOREFRONT_ORIGIN: "https://www.shop.example", ARCHWAY_STOREFRONT_URL: "https://www.shop.example", ARCHWAY_PUBLIC_URL: "https://api.shop.example" };
  const org = "00000000-0000-4000-8000-000000000001";
  /** `storefrontOrigin` for an environment: the settings come from it, and so does the question of which kind of deployment this is. */
  const originIn = (env: NodeJS.ProcessEnv) => {
    const kinds = ["VERCEL_ENV", "ARCHWAY_ENV", "NODE_ENV", "STRIPE_SECRET_KEY"];
    const saved = kinds.map((name) => [name, process.env[name]] as const);
    const restoreSource = useSettingsSource(() => settingsFromEnv(env));
    for (const name of kinds) { if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; }
    try { return storefrontOrigin(org); } finally {
      restoreSource();
      for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  };

  test("only a developer's machine is local: a named environment, production or a live key is not", () => {
    assert.equal(isLocalDeployment({}), true);
    assert.equal(isLocalDeployment({ NODE_ENV: "test" }), true);
    for (const other of [{ VERCEL_ENV: "preview" }, { ARCHWAY_ENV: "staging" }, { VERCEL_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_not_a_real_key" }]) assert.equal(isLocalDeployment(other), false, JSON.stringify(other));
  });

  test("the configured origin is used everywhere; localhost only on a developer's machine; elsewhere a missing or blank one is an error", () => {
    assert.equal(originIn({ STOREFRONT_ORIGIN: "https://www.shop.example", VERCEL_ENV: "preview" }), "https://www.shop.example");
    assert.equal(originIn({}), DEV_STOREFRONT_ORIGIN);
    assert.equal(originIn({ STOREFRONT_ORIGIN: "   " }), DEV_STOREFRONT_ORIGIN, "a blank value is not a value");
    for (const env of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "production" }, { ARCHWAY_ENV: "staging", STOREFRONT_ORIGIN: "" }]) {
      assert.throws(() => originIn(env), /STOREFRONT_ORIGIN is not set/, JSON.stringify(env));
    }
  });

  test("a live deployment will not start without the storefront's addresses, and the message names them and never a value", () => {
    for (const live of [{ VERCEL_ENV: "production" }, { NODE_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_not_a_real_key", ARCHWAY_ALLOW_LIVE_STRIPE: "1" }]) {
      assert.throws(() => assertStorefrontConfigured(live), (e: Error) => /STOREFRONT_ORIGIN, ARCHWAY_STOREFRONT_URL and ARCHWAY_PUBLIC_URL must be set/.test(e.message) && !e.message.includes("sk_live"), JSON.stringify(live));
      assert.throws(() => assertStorefrontConfigured({ ...live, STOREFRONT_ORIGIN: SET.STOREFRONT_ORIGIN, ARCHWAY_PUBLIC_URL: SET.ARCHWAY_PUBLIC_URL }), /^Error: ARCHWAY_STOREFRONT_URL must be set/);
      assert.throws(() => assertStorefrontConfigured({ ...live, STOREFRONT_ORIGIN: SET.STOREFRONT_ORIGIN, ARCHWAY_STOREFRONT_URL: SET.ARCHWAY_STOREFRONT_URL }), /^Error: ARCHWAY_PUBLIC_URL must be set/, "checkout links name the public URL");
      assert.doesNotThrow(() => assertStorefrontConfigured({ ...live, ...SET }));
      assert.throws(() => checkoutDepsFromEnv(live), /must be set on a live deployment/);
    }
  });

  test("checkout links never fall back to localhost off a developer's machine", () => {
    const originFor = (env: NodeJS.ProcessEnv) => {
      const kinds = ["VERCEL_ENV", "ARCHWAY_ENV", "NODE_ENV", "STRIPE_SECRET_KEY"];
      const saved = kinds.map((name) => [name, process.env[name]] as const);
      const restoreSource = useSettingsSource(() => settingsFromEnv(env));
      for (const name of kinds) { if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; }
      try { return checkoutOriginOrThrow(shopSettings(org).urls); } finally {
        restoreSource();
        for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      }
    };
    assert.equal(originFor({ ARCHWAY_PUBLIC_URL: "https://api.shop.example/", VERCEL_ENV: "preview" }), "https://api.shop.example");
    assert.equal(originFor({}), "http://127.0.0.1:4318");
    for (const env of [{ VERCEL_ENV: "preview" }, { ARCHWAY_ENV: "staging" }, { VERCEL_ENV: "production", ARCHWAY_PUBLIC_URL: "  " }]) {
      assert.throws(() => originFor(env), /ARCHWAY_PUBLIC_URL is not set/, JSON.stringify(env));
    }
  });

  test("a preview starts and says so loudly; a developer's machine says nothing", () => {
    const lines: string[] = [];
    const restore = setLogSink((line, level) => { if (level === "error") lines.push(line); });
    try {
      assert.doesNotThrow(() => assertStorefrontConfigured({ VERCEL_ENV: "preview" }));
      assert.equal(lines.length, 1);
      assert.match(lines[0], /config\.storefront_missing/);
      assert.match(lines[0], /ARCHWAY_PUBLIC_URL/);
      assertStorefrontConfigured({});
      assertStorefrontConfigured({ VERCEL_ENV: "preview", ...SET });
      assert.equal(lines.length, 1);
    } finally { restore(); }
  });
});

describe("collector", () => {
  test("with the flag a batch without consent is accepted and keeps click ids; without it the batch is refused", () => {
    const raw = { sentAt: new Date().toISOString(), events: [event(1)] };
    const kept = parseBatch(raw, new Date(), { assumeConsent: true });
    assert.equal(kept.events[0].event?.name, "page_viewed");
    assert.match(JSON.stringify(kept.events[0].event), /gclid=abc/, "marketing is assumed too, so the click id stays");
    assert.throws(() => parseBatch(raw, new Date()), (e) => e instanceof BatchError && e.status === 403);
  });

  test("an explicit denial in the batch still wins with the flag on", () => {
    const deny = { sentAt: new Date().toISOString(), consent: { analytics: false }, events: [event(2)] };
    assert.throws(() => parseBatch(deny, new Date(), { assumeConsent: true }), (e) => e instanceof BatchError && e.status === 403);
    const noMarketing = parseBatch({ sentAt: new Date().toISOString(), consent: { analytics: true, marketing: false }, events: [event(3)] }, new Date(), { assumeConsent: true });
    assert.doesNotMatch(JSON.stringify(noMarketing.events[0].event), /gclid/, "marketing said no: the click id goes");
  });
});

describe("checkout tracker", () => {
  const fakeWindow = (archwayConsent?: unknown, privacy?: unknown) => {
    const heard: { detail: { data: { checkout: { email?: string } } } }[] = [];
    const listeners: ((e: unknown) => void)[] = [];
    return {
      heard, archwayConsent, ...(privacy ? { Shopify: { customerPrivacy: privacy } } : {}),
      addEventListener(_type: string, fn: (e: unknown) => void) { listeners.push(fn); },
      answer(detail: unknown) { listeners.forEach((fn) => fn({ detail })); },
      CustomEvent: class { detail: unknown; constructor(_t: string, init: { detail: unknown }) { this.detail = init.detail; } },
      dispatchEvent(e: never) { heard.push(e); return true; },
      crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
      location: { origin: "http://127.0.0.1:4609", pathname: "/checkout/tok", protocol: "http:" },
    };
  };
  const checkout = { token: "tok", currencyCode: "USD", totalPrice: { amount: "10.00", currencyCode: "USD" }, lineItems: [] };

  test("with the page's flag and no consent signal it tracks, with the email; without the flag it does not", () => {
    const on = fakeWindow();
    const tracker = createTracker(checkout, on, { cookie: "" }, { assumeConsent: true });
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_started");
    assert.equal(on.heard.length, 1);
    assert.equal(on.heard[0].detail.data.checkout.email, "buyer@example.com");
    const off = fakeWindow();
    createTracker(checkout, off, { cookie: "" }).track("checkout_started");
    assert.equal(off.heard.length, 0);
  });

  test("a real signal decides even with the flag: a banner's denial, Shopify's privacy API, and a later withdrawal", () => {
    const denied = fakeWindow({ analytics: false });
    createTracker(checkout, denied, { cookie: "" }, { assumeConsent: true }).track("checkout_started");
    assert.equal(denied.heard.length, 0);
    assert.deepEqual(consentFrom({ Shopify: { customerPrivacy: { analyticsProcessingAllowed: () => false, marketingAllowed: () => false } } }, true), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom({ archwayConsent: { analytics: true, marketing: false } }, true), { analytics: true, marketing: false });
    const later = fakeWindow();
    const tracker = createTracker(checkout, later, { cookie: "" }, { assumeConsent: true });
    later.answer({ analytics: false, marketing: false });
    tracker.track("checkout_started");
    assert.equal(later.heard.length, 0);
  });
});

describe("pixel", () => {
  const rig = (opts: { assumeConsent?: boolean; consent?: ReturnType<typeof createConsent> }) => {
    const sent: WireBatch[] = [];
    const pixel = createPixel({ endpoint: "https://s.test/api/collect", token: "tok", context: () => ctx, flushMs: 0, transport: async (_u, body) => { sent.push(JSON.parse(body)); return true; }, ...opts });
    return { pixel, sent };
  };

  test("with assumeConsent and no gate of its own it sends, with marketing, and the collector takes the batch", async () => {
    const { pixel, sent } = rig({ assumeConsent: true });
    pixel.analytics.publish("page_viewed", {});
    await pixel.flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].consent, { analytics: true, marketing: true });
    assert.equal(parseBatch(sent[0], new Date()).events.length, 1);
  });

  test("a real gate wins over assumeConsent, and a denial still stops it", async () => {
    const gated = rig({ assumeConsent: true, consent: createConsent() });
    gated.pixel.analytics.publish("page_viewed", {});
    await gated.pixel.flush();
    assert.equal(gated.sent.length, 0);
    const { pixel, sent } = rig({ assumeConsent: true });
    pixel.consent.set(false);
    pixel.analytics.publish("page_viewed", {});
    await pixel.flush();
    assert.equal(sent.length, 0);
  });
});
