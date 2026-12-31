// The settings split, checked against the real routes: every setting and every settings route is tagged parity or platform in
// src/shop/settings-registry.ts, a parity page's reads never show a platform setting, and no read ever shows a secret.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { adminRoutes } from "../admin/routes.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { shopSecrets } from "../db/schema.ts";
import { platformShopRoutes } from "./platform.ts";
import { sealSecret } from "./secrets.ts";
import { SECRET_FIELDS, SETTING_FIELDS } from "./settings.ts";
import { SETTING_PAGE, SETTINGS_PAGES, groupOf, pageOf, settingsOfPage, type SettingName, type SettingsPage } from "./settings-registry.ts";

const PAGES = SETTINGS_PAGES as readonly SettingsPage[];
const ALL = Object.keys(SETTING_PAGE) as SettingName[];

describe("every setting is tagged", () => {
  test("the registry names exactly the settings src/shop/settings.ts stores, each on a page that exists", () => {
    assert.deepEqual([...ALL].sort(), [...SETTING_FIELDS, ...SECRET_FIELDS].sort());
    for (const name of ALL) assert.ok(pageOf(SETTING_PAGE[name]), `${name} names page ${SETTING_PAGE[name]}`);
  });

  test("checkout owns tipping and the express settings describe the Adyen checkout surface", () => {
    for (const key of ["tippingEnabled", "tippingPresets", "tippingCustomEnabled", "tippingMaxBps", "tippingLabel"]) {
      assert.ok(settingsOfPage("checkout").some(name => name === "checkout." + key));
    }
    const section = PAGES.find(page => page.id === "payment-provider")?.sections?.find(s => s.fields.some(f => f.name === "checkout.expressWallets"));
    assert.match(section?.description ?? "", /storefront express APIs.*Adyen.*\/checkout/);
  });

  test("a platform page's cards hold exactly its settings, once each, and a secret is always a write-only field", () => {
    for (const page of PAGES) {
      const shown = (page.sections ?? []).flatMap((s) => s.fields);
      if (page.group === "parity") { assert.equal(page.sections, undefined, `${page.id}: a parity page has no generic cards`); continue; }
      assert.deepEqual(shown.map((f) => f.name).sort(), settingsOfPage(page.id).sort(), page.id);
      for (const f of shown) assert.equal(f.input === "secret", SECRET_FIELDS.has(f.name), f.name);
      for (const s of page.sections ?? []) for (const w of s.when ?? []) assert.equal(SETTING_PAGE[w.name], page.id, `${page.id}: ${s.title} depends on its own page's settings`);
    }
  });

  test("ids are unique, parity pages come first, and a derived platform value is named with its reason", () => {
    assert.equal(new Set(PAGES.map((p) => p.id)).size, PAGES.length);
    const firstPlatform = PAGES.findIndex((p) => p.group === "platform");
    assert.ok(PAGES.slice(firstPlatform).every((p) => p.group === "platform"), "the Archway Commerce group is one block after the store settings");
    for (const page of PAGES) for (const name of Object.keys(page.derives ?? {}) as SettingName[]) {
      assert.equal(page.group, "parity", page.id);
      assert.equal(groupOf(name), "platform", `${page.id} derives ${name}`);
    }
  });
});

test("the index starts with the store, its people and its money, and has no page named Organization", () => {
  assert.deepEqual(PAGES.slice(0, 8).map((p) => p.id), ["general", "users", "plan", "billing", "payments", "payouts", "partner-billing", "checkout"]);
  assert.ok(!PAGES.some((p) => /organization/i.test(p.title + p.hint)));
});

describe("every settings route is tagged", () => {
  const SETTINGS_DIR = join(import.meta.dirname, "../../apps/admin/src/app/(admin)/settings");
  const pagesUnder = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? pagesUnder(path) : name === "page.tsx" ? [path] : [];
  });
  const routeOf = (file: string) => "/settings" + ("/" + relative(SETTINGS_DIR, file)).replace(/\/page\.tsx$/, "");
  const owners = (route: string) => PAGES.filter((p) => [p.href, ...(p.routes ?? [])].some((r) => {
    const base = r?.split("#")[0];
    return base && base !== "/settings" && (route === base || route.startsWith(base + "/"));
  }));

  test("each admin page under /settings belongs to exactly one registry page; the platform pages share one route", () => {
    const routes = pagesUnder(SETTINGS_DIR).map(routeOf).filter((r) => r !== "/settings");
    assert.ok(routes.length > 10);
    for (const route of routes) {
      // The Archway Commerce group's own address: it redirects to that group on the index.
      if (route === "/settings/archway") continue;
      if (route === "/settings/archway/[page]") {
        const generic = PAGES.filter((p) => p.href?.startsWith("/settings/archway/"));
        assert.deepEqual(generic.map((p) => p.href), generic.map((p) => `/settings/archway/${p.id}`));
        assert.ok(generic.every((p) => p.group === "platform" && p.sections), "only platform pages with cards use the generic route");
        continue;
      }
      assert.equal(owners(route).length, 1, `${route} is tagged by exactly one page`);
    }
  });

  test("every engine read under /settings is a page's read, and every page's read is a real GET route", () => {
    const app = adminRoutes(fixture.db, {});
    const org = "/admin/v1/orgs/:orgId";
    const gets = new Set(app.routes.filter((r) => r.method === "GET" && r.path.startsWith(org)).map((r) => r.path.slice(org.length)));
    const reads = new Set(PAGES.flatMap((p) => p.reads));
    for (const read of reads) {
      const path = read.split("?")[0]!;
      assert.ok(gets.has(path) || (path.startsWith("/settings-pages/") && gets.has("/settings-pages/:page")), `${read} is a GET route`);
    }
    // The index itself and the raw settings API (Archway's own: every non-secret setting) are the two reads no page owns.
    const untagged = [...gets].filter((p) => /^\/settings(\/|-pages|$)/.test(p) && !reads.has(p) && !["/settings", "/settings-pages", "/settings-pages/:page"].includes(p));
    assert.deepEqual(untagged, []);
  });
});

let fixture: Awaited<ReturnType<typeof testDatabase>>;
const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  fixture = await testDatabase("setxreg");
});
after(async () => {
  if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
  await fixture?.drop();
});

describe("what the reads show", () => {
  const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
  // A value no read could show by chance. URLs and hostnames keep their shape so the settings route accepts them.
  const mark = (name: string) => name === "stripe.settlementCurrency" ? "XTS" : `zzq${name.replace(/\W/g, "").toLowerCase()}`;
  const fieldOf = (name: SettingName) => PAGES.flatMap((p) => p.sections ?? []).flatMap((s) => s.fields).find((f) => f.name === name);
  const FREE_TEXT = (name: SettingName) => { const input = fieldOf(name)?.input; return input === "text" || input === "url"; };
  /** A setting chosen from a list gets its last option: a value a parity read would show as `"<field>":"<value>"`. */
  const CHOICE = (name: SettingName) => { const input = fieldOf(name)?.input; return Array.isArray(input) ? (input.at(-1) as { value: string }).value : null; };
  const pairOf = (name: SettingName) => `"${name.split(".")[1]}":"${CHOICE(name)}"`;
  // Each secret ends in its own random tail, so a hint of the last characters is caught as well as the whole value.
  const tails = new Map<string, string>();
  const valueFor = (name: SettingName) => {
    if (["urls.publicUrl", "urls.storefrontUrl", "urls.storefrontOrigin", "urls.checkoutUrl", "urls.cartUrl", "subscriptions.portalUrl", "media.s3Endpoint", "media.s3PublicUrl", "media.cloudflareZoneUrl", "media.imgproxyUrl"].includes(name)) return `https://${mark(name)}.example`;
    if (name === "webhooks.storefrontUrl") return `https://${mark(name)}.example/revalidate`;
    if (name === "checkout.expressWallets") return "google_pay,venmo,fastlane";
    if (name === "braintree.fastlaneDomains") return `${mark(name)}.com`;
    if (name === "email.smtpHost") return `${mark(name)}.example`;
    if (name === "email.smtpPort") return "2525";
    if (name === "landedCost.commitDeadlineHours") return "26";
    if (name === "landedCost.ddpCountries") return "GB, CA";
    if (name === "shipping.liveRateTimeoutMs") return "2468";
    if (name === "agentic.maxOrderMinor") return "9876543";
    if (name === "stripe.publishableKey") return "pk_" + mark(name);
    if (name === "adyen.clientKey") return "live_" + mark(name);
    if (name === "stripe.paymentMethodConfiguration") return "pmc_" + mark(name);
    return mark(name);
  };
  let shop: { orgId: string; key: string; get: (path: string) => Promise<string> };

  before(async () => {
    const platform = platformShopRoutes(fixture.db, platformKey);
    const admin = adminRoutes(fixture.db, { connect: { env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" } } });
    const made = await platform.request("/admin/v1/platform/shops", { method: "POST", headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" }, body: JSON.stringify({ name: "Split test", handle: "split-" + randomUUID() }) });
    assert.equal(made.status, 201);
    const { orgId, staffKey } = (await made.json()) as { orgId: string; staffKey: string };
    const call = (path: string, method = "GET", body?: unknown) => admin.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: "Bearer " + staffKey, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    // Every platform setting a person types freely gets a marked value through the real settings route.
    const settings: Record<string, Record<string, string>> = {};
    for (const name of ALL.filter((n) => groupOf(n) === "platform" && !SECRET_FIELDS.has(n) && (FREE_TEXT(n) || CHOICE(n)))) {
      const [group, field] = name.split(".") as [string, string];
      (settings[group] ??= {})[field] = CHOICE(name) ?? valueFor(name);
    }
    const patched = await call("/settings", "PATCH", settings);
    assert.equal(patched.status, 200, await patched.text());
    // Every secret is stored sealed, as cm.shop.secret_set leaves it.
    for (const name of SECRET_FIELDS) {
      const tail = randomBytes(5).toString("hex");
      tails.set(name, tail);
      const { ref: _ref, ...sealed } = sealSecret(orgId, name, mark(name) + tail, randomUUID());
      await fixture.db.insert(shopSecrets).values({ orgId, ...sealed });
    }
    shop = { orgId, key: staffKey, get: async (path) => { const r = await call(path); assert.equal(r.status, 200, `${path}: ${r.status} ${await r.clone().text()}`); return r.text(); } };
  });

  test("a parity page's reads show no platform setting, except a value it derives and names", async () => {
    const platformMarks = ALL.filter((n) => groupOf(n) === "platform" && FREE_TEXT(n) && !SECRET_FIELDS.has(n));
    const platformChoices = ALL.filter((n) => groupOf(n) === "platform" && CHOICE(n) !== null);
    assert.ok(platformChoices.includes("checkout.ui") && platformChoices.includes("media.storage"), "the choices are seeded too");
    for (const page of PAGES.filter((p) => p.group === "parity")) {
      for (const read of page.reads) {
        const body = await shop.get(read);
        const leaked = platformMarks.filter((n) => !(n in (page.derives ?? {})) && body.includes(n === "checkout.expressWallets" ? valueFor(n) : mark(n)));
        assert.deepEqual(leaked, [], `${page.id} reads ${read}`);
        const chosen = platformChoices.filter((n) => body.replace(/\s/g, "").includes(pairOf(n)));
        assert.deepEqual(chosen, [], `${page.id} reads ${read}`);
      }
    }
  });

  test("payment routing and every gateway field are platform settings, and Settings > Payments shows none of their values", async () => {
    assert.equal(SETTING_PAGE["payments.captureMethod"], "payments");
    const provider = ALL.filter((n) => n !== "payments.captureMethod" && /^(payments|tax|braintree|adyen|nmi|authorizenet|paypal)\./.test(n));
    assert.equal(provider.length, 32);
    assert.ok(provider.includes("braintree.threeDSecure"));
    for (const name of provider) assert.deepEqual([SETTING_PAGE[name], groupOf(name)], ["payment-provider", "platform"], name);
    const payments = await shop.get("/payments");
    assert.match(payments, /"name":"Direct PayPal"/);
    for (const name of ["paypal.clientId", "paypal.merchantId", "paypal.webhookId", "braintree.merchantId", "braintree.merchantAccountId", "braintree.publicKey", "braintree.fastlaneDomains", "braintree.venmoProfileId", "adyen.merchantAccount", "adyen.clientKey", "adyen.livePrefix"] as const) {
      assert.ok(!payments.includes(mark(name)), `${name} leaks into /payments`);
    }
    for (const name of ["paypal.clientSecret", "braintree.privateKey", "adyen.apiKey", "adyen.hmacKey", "nmi.securityKey", "nmi.webhookSigningKey", "authorizenet.transactionKey", "authorizenet.signatureKey"]) assert.ok(!payments.includes(tails.get(name)!), name);
  });

  test("no read shows a secret: every page's reads, the index and the raw settings API", async () => {
    const reads = new Set([...PAGES.flatMap((p) => p.reads), "/settings", "/settings-pages"]);
    for (const read of reads) {
      const body = await shop.get(read);
      assert.deepEqual([...SECRET_FIELDS].filter((n) => body.includes(mark(n)) || body.includes(tails.get(n)!)), [], read);
    }
  });

  test("a platform page shows its own settings and whether each secret is set; an unknown page is a 404", async () => {
    const media = JSON.parse(await shop.get("/settings-pages/media")) as { group: string; settings: Record<string, string | null>; secrets: Record<string, boolean>; sections: { fields: { name: string }[] }[] };
    assert.equal(media.group, "platform");
    assert.equal(media.settings["media.s3Bucket"], mark("media.s3Bucket"));
    assert.equal(media.secrets["media.s3SecretAccessKey"], true);
    assert.ok(!("media.s3SecretAccessKey" in media.settings));
    assert.deepEqual(Object.keys(media.settings).concat(Object.keys(media.secrets)).sort(), settingsOfPage("media").sort());
    assert.equal(media.settings["media.storage"], "cloudinary", "a choice shows what was chosen");
    const general = JSON.parse(await shop.get("/settings-pages/general")) as { group: string; settings: Record<string, unknown>; secrets: object };
    assert.equal(general.group, "parity");
    assert.deepEqual(Object.keys(general.settings).sort(), settingsOfPage("general").sort(), "only the general page's own settings");
    assert.deepEqual(general.secrets, {});
    assert.equal((general.settings as Record<string, unknown>)["email.senderAddress"], null, "an unset setting is null");
    const index = JSON.parse(await shop.get("/settings-pages")) as { groups: { group: string; title: string; pages: { id: string }[] }[] };
    assert.deepEqual(index.groups.map((g) => [g.group, g.title]), [["parity", "Store settings"], ["platform", "Archway Commerce"]]);
    assert.deepEqual(index.groups.flatMap((g) => g.pages.map((p) => p.id)), PAGES.map((p) => p.id));
    const missing = await (await adminRoutes(fixture.db, {}).request(`/admin/v1/orgs/${shop.orgId}/settings-pages/nope`, { headers: { authorization: "Bearer " + shop.key } })).status;
    assert.equal(missing, 404);
  });
});
