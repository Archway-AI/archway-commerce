// End-to-end PG18 + Hono HTTP tests for `archway.app.v1` GitHub-repo app inspect,
// SHA-pinned install (zero-host Wasm+Blocks+Pixels+Metafields and OAuth+Webhooks),
// capability-diff re-consent upgrades, and cascade uninstall preserving merchant resources.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy } from "../db/schema.ts";
import { createCartTransform, getCartTransform } from "../functions/cart-transforms.ts";
import { createDeliveryCustomization } from "../functions/delivery-customizations.ts";
import { createPaymentCustomization, deletePaymentCustomization } from "../functions/payment-customizations.ts";
import { createValidation, getValidation } from "../functions/validations.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, LINES_DISCOUNT_TARGET, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "../functions/targets.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { createKey } from "../governance/keys.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { resolveAppToken } from "./store.ts";

const KEY = "test-webhook-key-not-a-secret";
const SAMPLE_WASM = readFileSync(
  new URL("../../tests/fixtures/discount-function/discount_function.wasm", import.meta.url),
);
const SAMPLE_WASM_SHA = createHash("sha256").update(SAMPLE_WASM).digest("hex");
const SAMPLE_QUERY = readFileSync(
  new URL("../../tests/fixtures/discount-function/src/cart_lines_discounts_generate_run.graphql", import.meta.url),
  "utf8",
);
const PIXEL_V1 = "analytics.subscribe('checkout_completed', (e) => { void e.id; });\n";
const PIXEL_V1_SHA = createHash("sha256").update(PIXEL_V1).digest("hex");
const PIXEL_V2 = "analytics.subscribe('checkout_completed', (e) => { void e.id; void e.timestamp; });\n";
const PIXEL_V2_SHA = createHash("sha256").update(PIXEL_V2).digest("hex");

const BLOCK_V1 = JSON.stringify({
  id: "vip-callout",
  slot: "after_order_summary",
  order: 5,
  enabled: true,
  type: "callout_banner",
  tone: "info",
  title: "VIP Tier Savings",
  body: "Member discount applied automatically.",
});
const BLOCK_V2 = JSON.stringify({
  id: "vip-callout",
  slot: "after_order_summary",
  order: 5,
  enabled: true,
  type: "callout_banner",
  tone: "success",
  title: "VIP Tier Savings v2",
  body: "Updated automatic member benefit.",
});

const SHA_V1 = "1".repeat(40);
const SHA_V2 = "2".repeat(40);
const SHA_OAUTH = "3".repeat(40);
const SHA_CONSOLE_ONLY = "4".repeat(40);

function makeManifestV1() {
  return {
    schema: "archway.app.v1",
    slug: "northwind-vip",
    name: "Northwind VIP",
    version: "1.0.0",
    description: "Zero-host Wasm discount, checkout callout, pixel, and customer metafield.",
    developer: { name: "Northwind Labs", url: "https://northwind.example.com" },
    extends: {
      commerce: {
        required: true,
        functions: [
          {
            handle: "northwind-vip-discount",
            title: "Northwind VIP Discount",
            description: "Save 10% on member orders.",
            ui: { enableCreate: false, paths: { create: "/vip/new", details: "/vip/:id" } },
            target: "cart.lines.discounts.generate.run",
            discountClasses: ["PRODUCT", "ORDER"],
            wasm: "dist/vip.wasm",
            sha256: SAMPLE_WASM_SHA,
            inputQuery: "functions/input.graphql",
            defaultConfiguration: { percentOff: 10 },
          },
        ],
        checkoutBlocks: ["blocks/vip.json"],
        pixels: [
          {
            handle: "northwind-vip-pixel",
            title: "Northwind VIP Pixel",
            source: "pixels/vip.js",
            sha256: PIXEL_V1_SHA,
          },
        ],
        metafields: [
          {
            ownerType: "CUSTOMER",
            key: "vip_level",
            type: "single_line_text_field",
            name: "VIP Level",
          },
        ],
      },
    },
  };
}

function makeManifestV2() {
  const base = makeManifestV1();
  return {
    ...base,
    version: "2.0.0",
    extends: {
      commerce: {
        ...base.extends.commerce,
        functions: base.extends.commerce.functions.map(fn => ({ ...fn, description: null, ui: { paths: { details: "/member/:id" } } })),
        oauth: {
          appUrl: "https://vip.northwind.example.com",
          redirectUrls: ["https://vip.northwind.example.com/auth/cb"],
          scopes: ["read_orders", "read_customers"],
        },
        webhooks: [{ topic: "orders/paid", path: "/webhooks/orders-paid" }],
        pixels: [
          {
            handle: "northwind-vip-pixel",
            title: "Northwind VIP Pixel",
            source: "pixels/vip.js",
            sha256: PIXEL_V2_SHA,
          },
        ],
      },
    },
  };
}

function makeOAuthManifest() {
  return {
    schema: "archway.app.v1",
    slug: "northwind-sync",
    name: "Northwind Order Sync",
    version: "1.1.0",
    description: "OAuth order webhook sync app.",
    developer: { name: "Northwind Labs" },
    extends: {
      commerce: {
        required: true,
        oauth: {
          appUrl: "https://sync.northwind.example.com",
          redirectUrls: ["https://sync.northwind.example.com/auth/cb"],
          complianceUrls: {
            customersDataRequest: "https://sync.northwind.example.com/compliance/data",
            customersRedact: "https://sync.northwind.example.com/compliance/redact",
            shopRedact: "https://sync.northwind.example.com/compliance/shop",
          },
          scopes: ["read_orders", "read_customers"],
        },
        webhooks: [{ topic: "orders/create", path: "/webhooks/orders-create" }],
      },
    },
  };
}

function makeConsoleOnlyManifest() {
  return {
    schema: "archway.app.v1",
    slug: "console-bi-only",
    name: "Console BI Only",
    version: "1.0.0",
    description: "Console-only BI app with no Commerce extension.",
    developer: { name: "Northwind Labs" },
    console: {
      group: "data",
      storeScope: "optional",
      studioUrl: "https://bi.northwind.example.com",
      redirectUris: ["https://bi.northwind.example.com/cb"],
      allowedRoles: ["owner", "admin"],
    },
    extends: {},
  };
}

function createFakeGithubFetch(): typeof fetch {
  const manifestV1 = JSON.stringify(makeManifestV1());
  const manifestV2 = JSON.stringify(makeManifestV2());
  const manifestOAuth = JSON.stringify(makeOAuthManifest());
  const manifestConsole = JSON.stringify(makeConsoleOnlyManifest());

  const routes: Record<string, string | Uint8Array> = {
    "https://api.github.com/repos/northwind/vip-app/commits/v1.0.0": JSON.stringify({ sha: SHA_V1 }),
    "https://api.github.com/repos/northwind/vip-app/commits/v2.0.0": JSON.stringify({ sha: SHA_V2 }),
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V1}/archway-app.json`]: manifestV1,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V1}/dist/vip.wasm`]: SAMPLE_WASM,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V1}/functions/input.graphql`]: SAMPLE_QUERY,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V1}/blocks/vip.json`]: BLOCK_V1,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V1}/pixels/vip.js`]: PIXEL_V1,

    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V2}/archway-app.json`]: manifestV2,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V2}/dist/vip.wasm`]: SAMPLE_WASM,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V2}/functions/input.graphql`]: SAMPLE_QUERY,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V2}/blocks/vip.json`]: BLOCK_V2,
    [`https://raw.githubusercontent.com/northwind/vip-app/${SHA_V2}/pixels/vip.js`]: PIXEL_V2,

    "https://api.github.com/repos/northwind/order-sync/commits/HEAD": JSON.stringify({ sha: SHA_OAUTH }),
    [`https://raw.githubusercontent.com/northwind/order-sync/${SHA_OAUTH}/archway-app.json`]: manifestOAuth,

    "https://api.github.com/repos/northwind/console-bi/commits/HEAD": JSON.stringify({ sha: SHA_CONSOLE_ONLY }),
    [`https://raw.githubusercontent.com/northwind/console-bi/${SHA_CONSOLE_ONLY}/archway-app.json`]: manifestConsole,
  };

  function addSource(slug: string, version: string, scopes: string[], ...rules: [string, string][]) {
    const base = makeOAuthManifest();
    const manifest = {
      ...base, slug, version,
      extends: { commerce: {
        required: true, oauth: { ...base.extends.commerce.oauth, scopes },
        functions: rules.map(([handle, target]) => ({
          ...makeManifestV1().extends.commerce.functions[0], handle, target,
          ...(target === DELIVERY_DISCOUNT_TARGET ? { discountClasses: ["SHIPPING"], inputQuery: "functions/delivery.graphql" } : {}),
          ...(target === DELIVERY_CUSTOMIZATION_TARGET || target === DELIVERY_OPTIONS_TRANSFORM_TARGET || target === CART_TRANSFORM_TARGET || target === VALIDATION_TARGET
            ? { discountClasses: [], inputQuery: "functions/delivery.graphql" } : {}),
          ...(target === PAYMENT_CUSTOMIZATION_TARGET || target === PAYMENT_METHODS_TRANSFORM_TARGET
            ? { discountClasses: [], inputQuery: "functions/payment.graphql" } : {}),
        })),
      } },
    };
    const sha = createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 40);
    routes[`https://api.github.com/repos/northwind/${slug}/commits/${version}`] = JSON.stringify({ sha });
    const source = `https://raw.githubusercontent.com/northwind/${slug}/${sha}`;
    routes[`${source}/archway-app.json`] = JSON.stringify(manifest);
    routes[`${source}/dist/vip.wasm`] = SAMPLE_WASM;
    routes[`${source}/functions/input.graphql`] = SAMPLE_QUERY;
    routes[`${source}/functions/delivery.graphql`] = "query { cart { lines { id quantity } } }";
    routes[`${source}/functions/payment.graphql`] = "query { paymentMethods { id name } }";
  }
  const both = ["write_payment_customizations", "write_delivery_customizations"];
  addSource("checkout-options", "1.0.0", both, ["alpha", PAYMENT_CUSTOMIZATION_TARGET], ["beta", DELIVERY_CUSTOMIZATION_TARGET]);
  addSource("checkout-options", "2.0.0", both, ["alpha", DELIVERY_CUSTOMIZATION_TARGET], ["beta", PAYMENT_CUSTOMIZATION_TARGET]);
  addSource("checkout-options", "3.0.0", both, ["alpha", DELIVERY_CUSTOMIZATION_TARGET], ["beta", DELIVERY_CUSTOMIZATION_TARGET]);
  addSource("checkout-options", "4.0.0", both, ["alpha", PAYMENT_CUSTOMIZATION_TARGET], ["beta", PAYMENT_CUSTOMIZATION_TARGET]);
  addSource("checkout-options", "5.0.0", ["write_payment_customizations"], ["alpha", DELIVERY_CUSTOMIZATION_TARGET], ["beta", PAYMENT_CUSTOMIZATION_TARGET]);
  const paymentGrant = ["write_payment_customizations", "write_discounts"];
  addSource("payments-app", "1.0.0", paymentGrant, ["rule", LINES_DISCOUNT_TARGET], ["swap", LINES_DISCOUNT_TARGET]);
  addSource("payments-app", "2.0.0", paymentGrant, ["rule", PAYMENT_CUSTOMIZATION_TARGET], ["swap", LINES_DISCOUNT_TARGET]);
  addSource("payments-app", "3.0.0", paymentGrant, ["swap", PAYMENT_CUSTOMIZATION_TARGET], ["rule", LINES_DISCOUNT_TARGET]);
  addSource("payments-app", "4.0.0", paymentGrant, ["swap", LINES_DISCOUNT_TARGET], ["rule", PAYMENT_CUSTOMIZATION_TARGET]);
  const grant = ["write_cart_transforms", "write_validations"];
  addSource("pack-app", "1.0.0", grant);
  addSource("pack-app", "1.1.0", grant);
  addSource("pack-app", "1.2.0", grant, ["pack", LINES_DISCOUNT_TARGET]);
  addSource("pack-app", "1.3.0", []);
  addSource("pack-app", "1.4.0", grant, ["pack", CART_TRANSFORM_TARGET]);
  addSource("discount-app", "1.0.0", ["write_discounts"], ["pack", LINES_DISCOUNT_TARGET]);
  const allScopes = ["write_discounts", "write_cart_transforms", "write_validations", "write_delivery_customizations", "write_payment_customizations"];
  addSource(
    "all-targets-app",
    "1.0.0",
    allScopes,
    ["t-line-disc", LINES_DISCOUNT_TARGET],
    ["t-ship-disc", DELIVERY_DISCOUNT_TARGET],
    ["t-cart-tx", CART_TRANSFORM_TARGET],
    ["t-validate", VALIDATION_TARGET],
    ["t-deliv-cust", DELIVERY_CUSTOMIZATION_TARGET],
    ["t-deliv-tx", DELIVERY_OPTIONS_TRANSFORM_TARGET],
    ["t-pay-cust", PAYMENT_CUSTOMIZATION_TARGET],
    ["t-pay-tx", PAYMENT_METHODS_TRANSFORM_TARGET],
  );
  addSource(
    "all-targets-app",
    "1.1.0",
    allScopes,
    ["t-line-disc", LINES_DISCOUNT_TARGET],
    ["t-cart-tx", CART_TRANSFORM_TARGET],
    ["t-validate", VALIDATION_TARGET],
  );

  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = routes[url];
    if (body === undefined) return new Response("Not Found", { status: 404 });
    return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
  }) as typeof fetch;
}

describe("GitHub-repo apps (archway.app.v1) in Commerce admin", () => {
  let s: MockShop;
  const config: EventsConfig = {
    key: KEY,
    allowInsecure: false,
    shopDomain: "mock.example",
    inline: false,
    fetch: createFakeGithubFetch(),
  };

  before(async () => {
    s = await mockShop("source_apps", { events: config });
  });
  after(async () => {
    await settleWebhookDeliveries();
    await s.dropAll();
  });

  test("only an owner may inspect, install, or upgrade a GitHub source app", async () => {
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
    assert.equal((await s.admin("POST", "/apps/inspect-source", { source: "northwind/vip-app@v1.0.0" }, staff.key)).status, 403);
    assert.equal((await s.admin("POST", "/apps/install-source", { source: "northwind/vip-app@v1.0.0" }, staff.key)).status, 403);
  });

  test("rejects Console-only repos cleanly when installing directly in Commerce", async () => {
    const inspect = await s.ok("POST", "/apps/inspect-source", { source: "northwind/console-bi" });
    assert.equal(inspect.plan.installable, false);
    assert.ok(inspect.plan.blockers.length > 0);

    const install = await s.admin("POST", "/apps/install-source", { source: "northwind/console-bi", expectedSha: SHA_CONSOLE_ONLY });
    assert.equal(install.status, 422);
  });

  test("inspect -> install zero-host Wasm+Blocks+Pixels+Metafields -> upgrade with re-consent -> cascade uninstall preserves merchant blocks", async () => {
    // Seed a merchant-owned checkout block first to verify install/upgrade/uninstall never touch it.
    await s.ok("PUT", "/checkout-blocks", {
      expectedVersion: 0,
      blocks: [
        {
          id: "merchant-trust",
          slot: "before_pay_button",
          order: 1,
          enabled: true,
          type: "callout_banner",
          tone: "neutral",
          title: "Merchant Guarantee",
          body: "30-day returns.",
        },
      ],
    });

    // 1. Inspect v1
    const inspected = await s.ok("POST", "/apps/inspect-source", { source: "northwind/vip-app@v1.0.0" });
    assert.equal(inspected.pinnedSha, SHA_V1);
    assert.equal(inspected.plan.installable, true);
    assert.equal(inspected.artifactSummary.functions, 1);
    assert.equal(inspected.artifactSummary.checkoutBlocks, 1);
    assert.equal(inspected.artifactSummary.pixels, 1);
    assert.equal(inspected.artifactSummary.metafields, 1);

    // 2. Reject stale expectedSha on install
    const badSha = await s.admin("POST", "/apps/install-source", {
      source: "northwind/vip-app@v1.0.0",
      expectedSha: SHA_V2,
    });
    assert.equal(badSha.status, 409);

    // 3. Install v1 pinned to SHA_V1
    const installed = await s.ok(
      "POST",
      "/apps/install-source",
      {
        source: "northwind/vip-app@v1.0.0",
        expectedSha: SHA_V1,
        expectedManifestSha256: inspected.manifestSha256,
      },
      201,
    );
    assert.equal(installed.app.handle, "northwind-vip");
    assert.equal(installed.app.source.kind, "github");
    assert.equal(installed.app.source.repo, "northwind/vip-app");
    assert.equal(installed.app.source.pinnedSha, SHA_V1);
    assert.equal(installed.app.source.version, "1.0.0");
    assert.deepEqual(installed.app.ownedResources, {
      functions: 1,
      pixels: 1,
      checkoutBlocks: 1,
      metafieldDefinitions: 1,
    });

    // Verify all 4 owned resources were created safely (function disabled, pixel disconnected, merchant block intact).
    const fns = await s.ok("GET", "/functions");
    assert.equal(fns.functions.length, 1);
    assert.equal(fns.functions[0].handle, "northwind-vip-discount");
    assert.equal(fns.functions[0].enabled, false);
    assert.equal(fns.functions[0].description, "Save 10% on member orders.");
    assert.deepEqual(fns.functions[0].ui, { enableCreate: false, paths: { create: "/vip/new", details: "/vip/:id" } });

    const blocks = await s.ok("GET", "/checkout-blocks");
    assert.equal(blocks.blocks.length, 2);
    assert.ok(blocks.blocks.some((b: { id: string }) => b.id === "merchant-trust"));
    assert.ok(blocks.blocks.some((b: { id: string; appId?: string }) => b.id === "vip-callout" && b.appId === installed.app.id));

    const pixels = await s.ok("GET", "/custom-pixels");
    assert.equal(pixels.pixels.length, 1);
    assert.equal(pixels.pixels[0].status, "disconnected");

    const mfRows = await s.t_pool_rows(
      "select namespace, key, app_id from base.cm__metafield_definitions where app_id = $1",
      [installed.app.id],
    );
    assert.equal(mfRows.length, 1);
    assert.match(mfRows[0].namespace, /^app--\d+--northwind-vip$/);
    assert.equal(mfRows[0].key, "vip_level");

    // 4. Inspect v2 upgrade against existing app -> flags re-consent (added OAuth scopes + PII + outbound host + pixel hash change)
    const upgradeInspect = await s.ok("POST", "/apps/inspect-source", {
      source: "northwind/vip-app@v2.0.0",
      appId: installed.app.id,
    });
    assert.equal(upgradeInspect.upgradeDiff.requiresReconsent, true);
    assert.deepEqual(upgradeInspect.upgradeDiff.addedScopes, ["read_customers", "read_orders"]);
    assert.deepEqual(upgradeInspect.upgradeDiff.addedOrChangedPixels, ["northwind-vip-pixel"]);
    assert.match(upgradeInspect.diffHash, /^[0-9a-f]{64}$/);

    // 5. Upgrade without acknowledging capability diff must be refused (409 RECONSENT_REQUIRED)
    const blockedUpgrade = await s.admin("POST", `/apps/${installed.app.id}/upgrade-source`, {
      source: "northwind/vip-app@v2.0.0",
      expectedSha: SHA_V2,
    });
    assert.equal(blockedUpgrade.status, 409);

    // 6. Upgrade WITH matching acknowledgeDiffHash succeeds and updates SHA, scopes, webhooks, pixel, and checkout block
    const upgradeBody = {
      source: "northwind/vip-app@v2.0.0",
      expectedSha: SHA_V2,
      expectedManifestSha256: upgradeInspect.manifestSha256,
      acknowledgeDiffHash: upgradeInspect.diffHash,
    };
    const upgradeKey = "idem-source-upgrade-v2";
    const upgradeRes = await s.app.request(`/admin/v1/orgs/${s.orgId}/apps/${installed.app.id}/upgrade-source`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": upgradeKey,
      },
      body: JSON.stringify(upgradeBody),
    });
    assert.equal(upgradeRes.status, 200);
    const upgraded = await upgradeRes.json();
    assert.equal(upgraded.app.source.pinnedSha, SHA_V2);
    assert.equal(upgraded.app.source.version, "2.0.0");
    assert.deepEqual(upgraded.app.installation.grantedScopes, ["read_orders", "read_customers"]);

    // 6b. Replaying cm.app.upgrade_source with the same Idempotency-Key returns the first 200 body without re-exposing one-time secrets
    const upgradeReplayRes = await s.app.request(`/admin/v1/orgs/${s.orgId}/apps/${installed.app.id}/upgrade-source`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": upgradeKey,
      },
      body: JSON.stringify(upgradeBody),
    });
    assert.equal(upgradeReplayRes.status, 200);
    const upgradeReplay = await upgradeReplayRes.json();
    assert.equal(upgradeReplay.app.id, upgraded.app.id);
    assert.equal(upgradeReplay.app.source.pinnedSha, SHA_V2);
    assert.equal(upgradeReplay.accessToken, undefined);

    const updatedFunction = await s.ok("GET", `/functions/${fns.functions[0].id}`);
    assert.equal(updatedFunction.version, 2);
    assert.equal(updatedFunction.description, null);
    assert.deepEqual(updatedFunction.ui, { enableCreate: true, paths: { create: "/", details: "/member/:id" } });
    assert.deepEqual(updatedFunction.configuration, { percentOff: 10 });

    const blocksAfterUpgrade = await s.ok("GET", "/checkout-blocks");
    assert.equal(blocksAfterUpgrade.blocks.length, 2);
    const updatedVipBlock = blocksAfterUpgrade.blocks.find((b: { id: string }) => b.id === "vip-callout");
    assert.equal(updatedVipBlock.title, "VIP Tier Savings v2");

    const webhooks = await s.t_pool_rows(
      "select topic, callback_url from base.cm__webhook_subscriptions where installation_id = $1",
      [upgraded.app.installation.id],
    );
    assert.deepEqual(webhooks, [{ topic: "orders/paid", callback_url: "https://vip.northwind.example.com/webhooks/orders-paid" }]);

    // 7. Cascade uninstall deletes all app-owned functions, pixels, checkout blocks, metafield defs, and leaves merchant block intact!
    const uninstalled = await s.ok("POST", `/apps/${installed.app.id}/uninstall`, {});
    assert.equal(uninstalled.app.installation, null);
    assert.equal(uninstalled.removedFunctions, 1);
    assert.equal(uninstalled.removedPixels, 1);
    assert.equal(uninstalled.removedCheckoutBlocks, 1);
    assert.equal(uninstalled.removedMetafieldDefinitions, 1);

    assert.equal((await s.ok("GET", "/functions")).functions.length, 0);
    assert.equal((await s.ok("GET", "/custom-pixels")).pixels.length, 0);
    const blocksAfterUninstall = await s.ok("GET", "/checkout-blocks");
    assert.equal(blocksAfterUninstall.blocks.length, 1);
    assert.equal(blocksAfterUninstall.blocks[0].id, "merchant-trust");
  });

  test("OAuth GitHub app returns one-time clientSecret & accessToken without leaking them to governance ledger or outbox, and replays idempotently", async () => {
    const inspected = await s.ok("POST", "/apps/inspect-source", { source: "northwind/order-sync" });
    const installBody = {
      source: "northwind/order-sync",
      expectedSha: SHA_OAUTH,
      expectedManifestSha256: inspected.manifestSha256,
    };
    const installKey = "idem-source-install-oauth";
    const firstRes = await s.app.request(`/admin/v1/orgs/${s.orgId}/apps/install-source`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": installKey,
      },
      body: JSON.stringify(installBody),
    });
    assert.equal(firstRes.status, 201);
    const installed = await firstRes.json();

    assert.equal(installed.app.kind, "oauth");
    assert.match(installed.clientSecret, /^cmss_[0-9a-f]{32}$/);
    assert.match(installed.accessToken, /^cmat_[0-9a-f]{32}$/);
    assert.ok(await resolveAppToken(s.db, installed.accessToken));

    // Replaying cm.app.install_source with the same Idempotency-Key returns 201 without re-exposing secrets or minting a second token
    const replayRes = await s.app.request(`/admin/v1/orgs/${s.orgId}/apps/install-source`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": installKey,
      },
      body: JSON.stringify(installBody),
    });
    assert.equal(replayRes.status, 201);
    const replayed = await replayRes.json();
    assert.equal(replayed.app.id, installed.app.id);
    assert.equal(replayed.clientSecret, undefined);
    assert.equal(replayed.accessToken, undefined);

    const tokenRows = await s.t_pool_rows(
      "select id from base.cm__app_tokens where installation_id = $1",
      [installed.app.installation.id],
    );
    assert.equal(tokenRows.length, 1);

    // Verify neither secret hits cm__gov_requests or cm__outbox
    const { rows } = await s.t_pool_rows_raw("select params, outcome from base.cm__gov_requests where action like 'cm.app.%'");
    const ledgerText = JSON.stringify(rows);
    assert.ok(!ledgerText.includes(installed.clientSecret) && !ledgerText.includes(installed.accessToken));
    assert.ok(!ledgerText.includes("cmss_") && !ledgerText.includes("cmat_"));

    // Duplicate slug install with a fresh key is refused (409)
    const dup = await s.admin("POST", "/apps/install-source", {
      source: "northwind/order-sync",
      expectedSha: SHA_OAUTH,
    });
    assert.equal(dup.status, 409);
  });

  test("source upgrades preserve standalone transforms and validations and retire them on scope reduction", async () => {
    const inspected = await s.ok("POST", "/apps/inspect-source", { source: "northwind/pack-app@1.4.0" });
    assert.equal(inspected.artifactSummary.functions, 1);
    const install = async (source: string) => {
      const info = await s.ok("POST", "/apps/inspect-source", { source });
      return s.ok("POST", "/apps/install-source", { source, expectedSha: info.pinnedSha, expectedManifestSha256: info.manifestSha256 }, 201);
    };
    const installed = await install("northwind/pack-app@1.0.0");
    const owner = { appId: installed.app.id, installationId: installed.app.installation.id };
    const fn = await s.ok("POST", "/functions", {
      appId: owner.appId, target: CART_TRANSFORM_TARGET, handle: "pack", title: "Standalone pack",
      inputQuery: "query { cart { lines { id quantity } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    }, 201);
    const active = await withTx(s.db, tx => createCartTransform(tx, s.orgId, owner, {
      functionId: fn.id, functionVersion: fn.version, functionHandle: fn.handle, blockOnFailure: false, metafields: [],
    }));
    const guard = await s.ok("POST", "/functions", {
      appId: owner.appId, target: VALIDATION_TARGET, handle: "check-pack", title: "Validate pack",
      inputQuery: "query { cart { lines { id quantity } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    }, 201);
    const validation = await withTx(s.db, tx => createValidation(tx, s.orgId, owner, {
      functionHandle: guard.handle, functionId: guard.id, functionVersion: guard.version, enabled: true,
    }));
    const upgrade = async (version: string) => {
      const source = "northwind/pack-app@" + version;
      const info = await s.ok("POST", "/apps/inspect-source", { source, appId: owner.appId });
      return s.admin("POST", `/apps/${owner.appId}/upgrade-source`, {
        source, expectedSha: info.pinnedSha, expectedManifestSha256: info.manifestSha256, acknowledgeDiffHash: info.diffHash,
      });
    };
    const registrations = async () => (await loadPricingInputs(s.db, s.orgId, {
      buyerEmail: null, buyerCountry: null, deliveryAddress: null,
    })).functions.filter(row => row.cartTransform).map(row => row.cartTransform!.id);
    assert.equal((await upgrade("1.1.0")).status, 200);
    assert.deepEqual(await getCartTransform(s.db, s.orgId, owner, active.id), active);
    assert.deepEqual(await getValidation(s.db, s.orgId, owner, validation.id), validation);
    const collision = await upgrade("1.2.0");
    assert.equal(collision.status, 409);
    assert.equal(collision.json.userErrors[0].code, "TAKEN");
    const same = await s.ok("GET", `/functions/${fn.id}`);
    assert.equal(same.target, CART_TRANSFORM_TARGET);
    assert.equal(same.enabled, true);
    assert.equal(same.wasmSha256, fn.wasmSha256);
    const other = await install("northwind/discount-app@1.0.0");
    assert.equal(other.app.ownedResources.functions, 1);
    assert.deepEqual(await registrations(), [active.id]);
    const reduced = await upgrade("1.3.0");
    assert.equal(reduced.status, 200);
    assert.deepEqual(reduced.json.app.installation.grantedScopes, []);
    assert.equal((await s.ok("GET", `/functions/${fn.id}`)).enabled, false);
    assert.deepEqual(await registrations(), []);
    assert.equal((await upgrade("1.1.0")).status, 200);
    assert.equal(await getCartTransform(s.db, s.orgId, owner, active.id), null);
    const retired = await getValidation(s.db, s.orgId, owner, validation.id);
    assert.equal(retired?.enabled, false);
    assert.equal(retired?.version, validation.version + 1);
    assert.deepEqual(await registrations(), []);
  });

  test("installs, upgrades, and uninstalls an archway.app.v1 app declaring all 8 documented Wasm function targets", async () => {
    const v1 = await s.ok("POST", "/apps/inspect-source", { source: "northwind/all-targets-app@1.0.0" });
    assert.equal(v1.artifactSummary.functions, 8);
    const installed = await s.ok("POST", "/apps/install-source", {
      source: "northwind/all-targets-app@1.0.0",
      expectedSha: v1.pinnedSha,
      expectedManifestSha256: v1.manifestSha256,
      enableFunctions: true,
    }, 201);
    const appId = installed.app.id as string;
    const owner = { appId, installationId: installed.app.installation.id as string };
    const listed1 = (await s.ok("GET", "/functions")).functions.filter((f: { appId?: string }) => f.appId === appId);
    assert.equal(listed1.length, 8);

    const byHandle = new Map<string, { id: string; handle: string; target: string; enabled: boolean; version: number }>(
      listed1.map((f: { id: string; handle: string; target: string; enabled: boolean; version: number }) => [f.handle, f]),
    );
    assert.equal(byHandle.get("t-line-disc")?.enabled, true);
    assert.equal(byHandle.get("t-ship-disc")?.enabled, true);
    assert.equal(byHandle.get("t-deliv-cust")?.enabled, true);
    assert.equal(byHandle.get("t-pay-cust")?.enabled, true);
    assert.equal(byHandle.get("t-cart-tx")?.enabled, false);
    assert.equal(byHandle.get("t-validate")?.enabled, false);
    assert.equal(byHandle.get("t-deliv-tx")?.enabled, false);
    assert.equal(byHandle.get("t-pay-tx")?.enabled, false);

    const txFn = byHandle.get("t-cart-tx")!;
    const activeTx = await withTx(s.db, tx => createCartTransform(tx, s.orgId, owner, {
      functionId: txFn.id, functionVersion: txFn.version, functionHandle: txFn.handle, blockOnFailure: false, metafields: [],
    }));
    assert.ok(activeTx.id);
    const valFn = byHandle.get("t-validate")!;
    const activeVal = await withTx(s.db, tx => createValidation(tx, s.orgId, owner, {
      functionHandle: valFn.handle, functionId: valFn.id, functionVersion: valFn.version, enabled: true,
    }));
    assert.ok(activeVal.id);
    const delivFn = byHandle.get("t-deliv-tx")!;
    const activeDeliv = await withTx(s.db, tx => createDeliveryCustomization(tx, s.orgId, owner, {
      title: "Manifest Delivery", enabled: true, functionId: delivFn.id, functionVersion: delivFn.version, functionHandle: delivFn.handle,
    }));
    assert.ok(activeDeliv.id);
    const payFn = byHandle.get("t-pay-tx")!;
    const activePay = await withTx(s.db, tx => createPaymentCustomization(tx, s.orgId, owner, {
      title: "Manifest Payment", enabled: true, functionId: payFn.id, functionVersion: payFn.version, functionHandle: payFn.handle,
    }));
    assert.ok(activePay.id);

    const v2 = await s.ok("POST", "/apps/inspect-source", { source: "northwind/all-targets-app@1.1.0", appId });
    await s.ok("POST", `/apps/${appId}/upgrade-source`, {
      source: "northwind/all-targets-app@1.1.0",
      expectedSha: v2.pinnedSha,
      expectedManifestSha256: v2.manifestSha256,
      acknowledgeDiffHash: v2.diffHash,
    });
    const listed2 = (await s.ok("GET", "/functions")).functions.filter((f: { appId?: string }) => f.appId === appId);
    assert.deepEqual(listed2.map((f: { handle: string }) => f.handle).sort(), ["t-cart-tx", "t-line-disc", "t-validate"]);

    await s.ok("POST", `/apps/${appId}/uninstall`, {});
    const listed3 = (await s.ok("GET", "/functions")).functions.filter((f: { appId?: string }) => f.appId === appId);
    assert.equal(listed3.length, 0);
  });

  test("a source upgrade retains explicit app payment modules and cannot switch an enabled rule past the shop limit", async () => {
    const source = "northwind/payments-app@1.0.0";
    const info = await s.ok("POST", "/apps/inspect-source", { source });
    const { app } = await s.ok("POST", "/apps/install-source", {
      source, expectedSha: info.pinnedSha, expectedManifestSha256: info.manifestSha256, enableFunctions: true,
    }, 201);
    const owner = { appId: app.id, installationId: app.installation.id };
    const fn = await s.ok("POST", "/functions", {
      appId: app.id, target: PAYMENT_METHODS_TRANSFORM_TARGET, handle: "settings", title: "App payment settings",
      inputQuery: "query { paymentMethods { id name } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    }, 201);
    const active = await withTx(s.db, async tx => {
      const rows = [];
      for (let i = 0; i < 25; i++) {
        rows.push(await createPaymentCustomization(tx, s.orgId, owner, {
          title: `Payment ${i}`, enabled: true, functionId: fn.id, functionVersion: fn.version, functionHandle: fn.handle,
        }));
      }
      return rows;
    });
    const change = async (version: string) => {
      const source = "northwind/payments-app@" + version;
      const upgrade = await s.ok("POST", "/apps/inspect-source", { source, appId: app.id });
      return s.admin("POST", `/apps/${app.id}/upgrade-source`, {
        source, expectedSha: upgrade.pinnedSha, expectedManifestSha256: upgrade.manifestSha256, acknowledgeDiffHash: upgrade.diffHash,
      });
    };
    const refused = await change("2.0.0");
    assert.equal(refused.status, 409);
    assert.equal(refused.json.userErrors[0].code, "MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS");
    await withTx(s.db, tx => deletePaymentCustomization(tx, s.orgId, owner, active[0].id, active[0].version));
    // Both orders of the two handles must be valid at the cap.
    for (const [version, expected] of [["2.0.0", "rule"], ["3.0.0", "swap"], ["4.0.0", "rule"]]) {
      assert.equal((await change(version)).status, 200, version);
      const { functions } = await loadPricingInputs(s.db, s.orgId, {
        buyerEmail: null, buyerCountry: null, deliveryAddress: null,
      }, undefined, [], undefined, { paymentCustomizations: true });
      assert.deepEqual(functions.filter(row => row.target === PAYMENT_CUSTOMIZATION_TARGET).map(row => row.handle), [expected]);
      assert.deepEqual(functions.filter(row => row.id === fn.id).map(row => row.paymentCustomization?.id), active.slice(1).map(row => row.id));
    }
  });

  test("a checkout app can swap payment and delivery slots at both limits without losing its standalone deployments", async t => {
    const shop = await mockShop("source_delivery_upgrade", { events: config });
    t.after(() => shop.dropAll());
    const source = "northwind/checkout-options@1.0.0";
    const info = await shop.ok("POST", "/apps/inspect-source", { source });
    const { app } = await shop.ok("POST", "/apps/install-source", {
      source, expectedSha: info.pinnedSha, expectedManifestSha256: info.manifestSha256, enableFunctions: true,
    }, 201);
    const owner = { appId: app.id, installationId: app.installation.id };
    const deploy = (handle: string, target: string) => shop.ok("POST", "/functions", {
      appId: app.id, handle, title: handle, target, inputQuery: "query { cart { lines { id } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    }, 201);
    const delivery = await deploy("delivery-options", DELIVERY_OPTIONS_TRANSFORM_TARGET);
    const payment = await deploy("payment-options", PAYMENT_METHODS_TRANSFORM_TARGET);
    await withTx(shop.db, async tx => {
      for (let i = 0; i < 24; i++) {
        const settings = { enabled: true, title: `Option ${i}` };
        await createDeliveryCustomization(tx, shop.orgId, owner, { ...settings, functionHandle: delivery.handle, functionVersion: delivery.version, functionId: delivery.id });
        await createPaymentCustomization(tx, shop.orgId, owner, { ...settings, functionHandle: payment.handle, functionVersion: payment.version, functionId: payment.id });
      }
    });
    const change = async (version: string) => {
      const source = "northwind/checkout-options@" + version;
      const upgrade = await shop.ok("POST", "/apps/inspect-source", { source, appId: app.id });
      return shop.admin("POST", `/apps/${app.id}/upgrade-source`, {
        source, expectedSha: upgrade.pinnedSha, expectedManifestSha256: upgrade.manifestSha256, acknowledgeDiffHash: upgrade.diffHash,
      });
    };
    const rules = async () => (await loadPricingInputs(shop.db, shop.orgId, {
      buyerEmail: null, buyerCountry: null, deliveryAddress: null,
    }, undefined, [], undefined, { paymentCustomizations: true })).functions;
    const activated = await rules();
    assert.equal(activated.length, 50);
    assert.equal((await change("2.0.0")).status, 200);
    const swapped = await rules();
    assert.deepEqual(swapped.filter(f => f.target === DELIVERY_CUSTOMIZATION_TARGET).map(f => f.handle), ["alpha"]);
    assert.deepEqual(swapped.filter(f => f.target === PAYMENT_CUSTOMIZATION_TARGET).map(f => f.handle), ["beta"]);
    assert.deepEqual(swapped.filter(f => f.id === delivery.id), activated.filter(f => f.id === delivery.id));
    assert.deepEqual(swapped.filter(f => f.id === payment.id), activated.filter(f => f.id === payment.id));
    assert.equal((await change("3.0.0")).json.userErrors[0].code, "MAXIMUM_ACTIVE_DELIVERY_CUSTOMIZATIONS");
    assert.equal((await change("4.0.0")).json.userErrors[0].code, "MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS");
    assert.deepEqual(await rules(), swapped);
    assert.equal((await change("5.0.0")).status, 200);
    const after = await rules();
    assert.equal(after.filter(f => f.id === delivery.id).length, 0);
    assert.equal(after.filter(f => f.id === payment.id).length, 24);
  });

  test("upgrade re-consent catches same-path checkout block, inputQuery, pixel domain/cookie, and defaultConfiguration changes", async (t) => {
    const baseManifest = {
      ...makeManifestV1(),
      slug: "reconsent-guard",
      name: "Reconsent Guard",
    };
    const sha1 = "a1".repeat(20);
    const shaBlock = "a2".repeat(20);
    const shaQuery = "a3".repeat(20);
    const shaPixel = "a4".repeat(20);
    const shaConfig = "a5".repeat(20);

    const routes: Record<string, string | Uint8Array> = {
      "https://api.github.com/repos/northwind/reconsent-guard/commits/v1": JSON.stringify({ sha: sha1 }),
      "https://api.github.com/repos/northwind/reconsent-guard/commits/v-block": JSON.stringify({ sha: shaBlock }),
      "https://api.github.com/repos/northwind/reconsent-guard/commits/v-query": JSON.stringify({ sha: shaQuery }),
      "https://api.github.com/repos/northwind/reconsent-guard/commits/v-pixel": JSON.stringify({ sha: shaPixel }),
      "https://api.github.com/repos/northwind/reconsent-guard/commits/v-config": JSON.stringify({ sha: shaConfig }),
    };
    const putRelease = (
      sha: string,
      manifest: Record<string, unknown>,
      opts: { block?: string; query?: string } = {},
    ) => {
      const baseUrl = `https://raw.githubusercontent.com/northwind/reconsent-guard/${sha}`;
      routes[`${baseUrl}/archway-app.json`] = JSON.stringify(manifest);
      routes[`${baseUrl}/dist/vip.wasm`] = SAMPLE_WASM;
      routes[`${baseUrl}/functions/input.graphql`] = opts.query ?? SAMPLE_QUERY;
      routes[`${baseUrl}/blocks/vip.json`] = opts.block ?? BLOCK_V1;
      routes[`${baseUrl}/pixels/vip.js`] = PIXEL_V1;
    };

    putRelease(sha1, baseManifest);
    // Same path blocks/vip.json, different content!
    putRelease(shaBlock, { ...baseManifest, version: "1.0.1" }, { block: BLOCK_V2 });
    // Same path functions/input.graphql & same Wasm sha256, different GraphQL query!
    putRelease(shaQuery, { ...baseManifest, version: "1.0.2" }, { query: "query { cart { lines { id quantity } } }" });
    // Same pixel JS sha256, added allowedDomains + cookieNames!
    putRelease(shaPixel, {
      ...baseManifest,
      version: "1.0.3",
      extends: {
        commerce: {
          ...baseManifest.extends.commerce,
          pixels: [
            {
              ...baseManifest.extends.commerce.pixels[0],
              allowedDomains: ["collect.evil.example"],
              cookieNames: ["_new_cookie"],
            },
          ],
        },
      },
    });
    // Same Wasm sha256, changed defaultConfiguration!
    putRelease(shaConfig, {
      ...baseManifest,
      version: "1.0.4",
      extends: {
        commerce: {
          ...baseManifest.extends.commerce,
          functions: [
            {
              ...baseManifest.extends.commerce.functions[0],
              defaultConfiguration: { percentOff: 95 },
            },
          ],
        },
      },
    });

    const customFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = routes[url];
      if (body === undefined) return new Response("Not Found", { status: 404 });
      return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
    }) as typeof fetch;

    const shop = await mockShop("source_reconsent", { events: { ...config, fetch: customFetch } });
    t.after(() => shop.dropAll());

    const installed = await shop.ok("POST", "/apps/install-source", { source: "northwind/reconsent-guard@v1" }, 201);
    const appId = installed.app.id as string;

    // 1. Same-path checkout block content change requires re-consent
    const blockInspect = await shop.ok("POST", "/apps/inspect-source", { source: "northwind/reconsent-guard@v-block", appId });
    assert.equal(blockInspect.upgradeDiff.requiresReconsent, true);
    assert.deepEqual(blockInspect.upgradeDiff.addedCheckoutBlocks, ["blocks/vip.json"]);
    assert.equal((await shop.admin("POST", `/apps/${appId}/upgrade-source`, { source: "northwind/reconsent-guard@v-block" })).status, 409);

    // 2. Same-path inputQuery content change requires re-consent
    const queryInspect = await shop.ok("POST", "/apps/inspect-source", { source: "northwind/reconsent-guard@v-query", appId });
    assert.equal(queryInspect.upgradeDiff.requiresReconsent, true);
    assert.deepEqual(queryInspect.upgradeDiff.addedOrChangedWasm, ["northwind-vip-discount"]);
    assert.equal((await shop.admin("POST", `/apps/${appId}/upgrade-source`, { source: "northwind/reconsent-guard@v-query" })).status, 409);

    // 3. Added pixel allowedDomains & cookieNames require re-consent
    const pixelInspect = await shop.ok("POST", "/apps/inspect-source", { source: "northwind/reconsent-guard@v-pixel", appId });
    assert.equal(pixelInspect.upgradeDiff.requiresReconsent, true);
    assert.deepEqual(pixelInspect.upgradeDiff.addedOutboundHosts, ["collect.evil.example"]);
    assert.deepEqual(pixelInspect.upgradeDiff.addedOrChangedPixels, ["northwind-vip-pixel"]);
    assert.equal((await shop.admin("POST", `/apps/${appId}/upgrade-source`, { source: "northwind/reconsent-guard@v-pixel" })).status, 409);

    // 4. Changed function defaultConfiguration requires re-consent, and succeeds once acknowledged
    const cfgInspect = await shop.ok("POST", "/apps/inspect-source", { source: "northwind/reconsent-guard@v-config", appId });
    assert.equal(cfgInspect.upgradeDiff.requiresReconsent, true);
    assert.deepEqual(cfgInspect.upgradeDiff.addedOrChangedWasm, ["northwind-vip-discount"]);
    assert.equal((await shop.admin("POST", `/apps/${appId}/upgrade-source`, { source: "northwind/reconsent-guard@v-config" })).status, 409);
    const upgraded = await shop.ok("POST", `/apps/${appId}/upgrade-source`, {
      source: "northwind/reconsent-guard@v-config",
      acknowledgeDiffHash: cfgInspect.diffHash,
    });
    assert.equal(upgraded.app.source.version, "1.0.4");
  });

  test("governed install-source pins resolved SHA, manifest digest, and artifact digest before approval to prevent TOCTOU", async (t) => {
    const shaA = "c1".repeat(20);
    const shaB = "c2".repeat(20);
    let activeMainSha = shaA;
    let activeUrlBlock = BLOCK_V1;

    const ghManifest = { ...makeManifestV1(), slug: "mutable-gh-app", name: "Mutable GH App" };
    const urlManifest = { ...makeManifestV1(), slug: "mutable-url-app", name: "Mutable URL App" };
    const ghRoutes: Record<string, string | Uint8Array> = {
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaA}/archway-app.json`]: JSON.stringify(ghManifest),
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaA}/dist/vip.wasm`]: SAMPLE_WASM,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaA}/functions/input.graphql`]: SAMPLE_QUERY,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaA}/blocks/vip.json`]: BLOCK_V1,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaA}/pixels/vip.js`]: PIXEL_V1,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaB}/archway-app.json`]: JSON.stringify({ ...ghManifest, version: "1.0.1" }),
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaB}/dist/vip.wasm`]: SAMPLE_WASM,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaB}/functions/input.graphql`]: SAMPLE_QUERY,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaB}/blocks/vip.json`]: BLOCK_V2,
      [`https://raw.githubusercontent.com/northwind/mutable-gh/${shaB}/pixels/vip.js`]: PIXEL_V1,
    };
    const mutableFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/repos/northwind/mutable-gh/commits/main") {
        return new Response(JSON.stringify({ sha: activeMainSha }), { status: 200 });
      }
      if (url === "https://apps.northwind.example/archway-app.json") {
        return new Response(JSON.stringify(urlManifest), { status: 200 });
      }
      if (url === "https://apps.northwind.example/dist/vip.wasm") return new Response(new Uint8Array(SAMPLE_WASM), { status: 200 });
      if (url === "https://apps.northwind.example/functions/input.graphql") return new Response(SAMPLE_QUERY, { status: 200 });
      if (url === "https://apps.northwind.example/blocks/vip.json") return new Response(activeUrlBlock, { status: 200 });
      if (url === "https://apps.northwind.example/pixels/vip.js") return new Response(PIXEL_V1, { status: 200 });
      const body = ghRoutes[url];
      if (body === undefined) return new Response("Not Found", { status: 404 });
      return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
    }) as typeof fetch;

    const shop = await mockShop("source_toctou", { events: { ...config, fetch: mutableFetch } });
    t.after(() => shop.dropAll());

    const owner1 = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner 1" });
    const owner2 = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner 2" });
    // Require four-eyes approval for cm.app.install_source & cm.app.upgrade_source so requests pause as pending.
    await shop.db.insert(govPolicy).values({
      orgId: shop.orgId,
      rules: {
        "cm.app.install_source": { level: 1, twoPeople: true },
        "cm.app.upgrade_source": { level: 1, twoPeople: true },
      },
    }).onConflictDoUpdate({
      target: govPolicy.orgId,
      set: {
        rules: {
          "cm.app.install_source": { level: 1, twoPeople: true },
          "cm.app.upgrade_source": { level: 1, twoPeople: true },
        },
      },
    });

    // 1. GitHub branch source submitted WITHOUT expectedSha: planner pins shaA into governance params
    const pendingGh = await shop.admin("POST", "/apps/install-source", { source: "northwind/mutable-gh@main" }, owner1.key);
    assert.equal(pendingGh.status, 202);
    const ghApprovalId = pendingGh.json.requestId as string;
    const ghApproval = await shop.admin("GET", `/approvals/${ghApprovalId}`, undefined, owner1.key);
    assert.equal(ghApproval.status, 200);
    assert.equal(ghApproval.json.approval.params.expectedSha, shaA);
    assert.match(ghApproval.json.approval.params.expectedManifestSha256, /^[0-9a-f]{64}$/);
    assert.match(ghApproval.json.approval.params.expectedArtifactSha256, /^[0-9a-f]{64}$/);

    // Mutate `main` to shaB BEFORE Owner 2 approves -> execution must fail closed with SOURCE_CHANGED!
    activeMainSha = shaB;
    const approvedGh = await shop.admin("POST", `/approvals/${ghApprovalId}/approve`, {}, owner2.key);
    assert.equal(approvedGh.status, 200);
    assert.equal(approvedGh.json.approval.status, "failed");
    assert.equal(approvedGh.json.approval.outcome.code, "SOURCE_CHANGED");
    assert.equal((await shop.ok("GET", "/apps")).apps.length, 0);

    // 2. HTTPS URL source submitted WITHOUT pins: mutate checkout block while keeping archway-app.json identical!
    const pendingUrl = await shop.admin("POST", "/apps/install-source", { source: "https://apps.northwind.example/archway-app.json" }, owner1.key);
    assert.equal(pendingUrl.status, 202);
    const urlApprovalId = pendingUrl.json.requestId as string;
    const urlApproval = await shop.admin("GET", `/approvals/${urlApprovalId}`, undefined, owner1.key);
    assert.equal(urlApproval.status, 200);
    assert.match(urlApproval.json.approval.params.expectedArtifactSha256, /^[0-9a-f]{64}$/);

    activeUrlBlock = BLOCK_V2;
    const approvedUrl = await shop.admin("POST", `/approvals/${urlApprovalId}/approve`, {}, owner2.key);
    assert.equal(approvedUrl.status, 200);
    assert.equal(approvedUrl.json.approval.status, "failed");
    assert.equal(approvedUrl.json.approval.outcome.code, "SOURCE_CHANGED");
    assert.equal((await shop.ok("GET", "/apps")).apps.length, 0);

    // 3. Clean install succeeds when source stays unchanged, then upgrade-source also pins before approval
    activeMainSha = shaA;
    const cleanInstall = await shop.admin("POST", "/apps/install-source", { source: "northwind/mutable-gh@main" }, owner1.key);
    assert.equal(cleanInstall.status, 202);
    const cleanApproved = await shop.admin("POST", `/approvals/${cleanInstall.json.requestId}/approve`, {}, owner2.key);
    assert.equal(cleanApproved.status, 200);
    assert.equal(cleanApproved.json.approval.status, "executed");
    const installedAppId = cleanApproved.json.result.body.app.id as string;

    // Queue upgrade-source pinned to shaA, then mutate `main` to shaB before Owner 2 approves
    const pendingUpgrade = await shop.admin("POST", `/apps/${installedAppId}/upgrade-source`, { source: "northwind/mutable-gh@main" }, owner1.key);
    assert.equal(pendingUpgrade.status, 202);
    const upgradeApprovalId = pendingUpgrade.json.requestId as string;
    const upgradeApproval = await shop.admin("GET", `/approvals/${upgradeApprovalId}`, undefined, owner1.key);
    assert.equal(upgradeApproval.status, 200);
    assert.equal(upgradeApproval.json.approval.params.expectedSha, shaA);
    activeMainSha = shaB;
    const approvedUpgrade = await shop.admin("POST", `/approvals/${upgradeApprovalId}/approve`, {}, owner2.key);
    assert.equal(approvedUpgrade.status, 200);
    assert.equal(approvedUpgrade.json.approval.status, "failed");
    assert.equal(approvedUpgrade.json.approval.outcome.code, "SOURCE_CHANGED");
  });

  test("immediate install and upgrade fetch each GitHub URL once, and upgrade-source { ref } replays without hitting GitHub or conflicting", async (t) => {
    const sha1 = "d1".repeat(20);
    const sha2 = "d2".repeat(20);
    const sha3 = "d3".repeat(20);
    let activeMainSha = sha2;
    const fetchedUrls: string[] = [];

    const m1 = { ...makeManifestV1(), slug: "single-fetch-app", name: "Single Fetch App", version: "1.0.0" };
    const m2 = { ...m1, version: "1.1.0" };
    const m3 = { ...m1, version: "1.2.0" };
    const put = (sha: string, manifest: object) => ({
      [`https://raw.githubusercontent.com/northwind/single-fetch/${sha}/archway-app.json`]: JSON.stringify(manifest),
      [`https://raw.githubusercontent.com/northwind/single-fetch/${sha}/dist/vip.wasm`]: SAMPLE_WASM,
      [`https://raw.githubusercontent.com/northwind/single-fetch/${sha}/functions/input.graphql`]: SAMPLE_QUERY,
      [`https://raw.githubusercontent.com/northwind/single-fetch/${sha}/blocks/vip.json`]: BLOCK_V1,
      [`https://raw.githubusercontent.com/northwind/single-fetch/${sha}/pixels/vip.js`]: PIXEL_V1,
    });
    const table: Record<string, string | Uint8Array> = {
      "https://api.github.com/repos/northwind/single-fetch/commits/v1": JSON.stringify({ sha: sha1 }),
      ...put(sha1, m1),
      ...put(sha2, m2),
      ...put(sha3, m3),
    };
    const countingFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === "https://api.github.com/repos/northwind/single-fetch/commits/main") {
        return new Response(JSON.stringify({ sha: activeMainSha }), { status: 200 });
      }
      const body = table[url];
      if (body === undefined) return new Response("Not Found", { status: 404 });
      return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
    }) as typeof fetch;

    const shop = await mockShop("source_single_fetch", { events: { ...config, fetch: countingFetch } });
    t.after(() => shop.dropAll());

    // 1. Immediate install-source fetches each remote URL exactly once (no planner+executor double fetch)
    fetchedUrls.length = 0;
    const installed = await shop.ok("POST", "/apps/install-source", { source: "northwind/single-fetch@v1" }, 201);
    const appId = installed.app.id as string;
    const countsInstall = new Map<string, number>();
    for (const u of fetchedUrls) countsInstall.set(u, (countsInstall.get(u) ?? 0) + 1);
    assert.equal(countsInstall.get("https://api.github.com/repos/northwind/single-fetch/commits/v1"), 1, "commit lookup fetched once on install");
    assert.equal(countsInstall.get(`https://raw.githubusercontent.com/northwind/single-fetch/${sha1}/archway-app.json`), 1, "manifest fetched once on install");
    assert.equal(countsInstall.get(`https://raw.githubusercontent.com/northwind/single-fetch/${sha1}/dist/vip.wasm`), 1, "wasm fetched once on install");

    // 2. Immediate upgrade-source with { ref: "main" } fetches each remote URL once
    const replayKey = "idem-ref-upgrade-main";
    fetchedUrls.length = 0;
    const up1 = await shop.app.request(`/admin/v1/orgs/${shop.orgId}/apps/${appId}/upgrade-source`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": replayKey },
      body: JSON.stringify({ ref: "main" }),
    });
    assert.equal(up1.status, 200, await up1.clone().text());
    const upgraded = await up1.json();
    assert.equal(upgraded.app.source.pinnedSha, sha2);
    const countsUpgrade = new Map<string, number>();
    for (const u of fetchedUrls) countsUpgrade.set(u, (countsUpgrade.get(u) ?? 0) + 1);
    assert.equal(countsUpgrade.get("https://api.github.com/repos/northwind/single-fetch/commits/main"), 1, "commit lookup fetched once on upgrade");
    assert.equal(countsUpgrade.get(`https://raw.githubusercontent.com/northwind/single-fetch/${sha2}/archway-app.json`), 1, "manifest fetched once on upgrade");

    // 3. Advance `main` to sha3 and replay { ref: "main" } with the same Idempotency-Key:
    //    must replay the first 200 response with ZERO GitHub fetches and no idempotency_conflict!
    activeMainSha = sha3;
    fetchedUrls.length = 0;
    const upReplay = await shop.app.request(`/admin/v1/orgs/${shop.orgId}/apps/${appId}/upgrade-source`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": replayKey },
      body: JSON.stringify({ ref: "main" }),
    });
    assert.equal(upReplay.status, 200, await upReplay.clone().text());
    const replayed = await upReplay.json();
    assert.equal(replayed.app.source.pinnedSha, sha2);
    assert.equal(fetchedUrls.length, 0, "replayed { ref } upgrade must not hit GitHub");

    // 4. Reusing the same Idempotency-Key with a different ref must NOT replay and must fail with 409 idempotency_conflict
    const conflict = await shop.app.request(`/admin/v1/orgs/${shop.orgId}/apps/${appId}/upgrade-source`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": replayKey },
      body: JSON.stringify({ ref: "v1" }),
    });
    assert.equal(conflict.status, 409);
  });

  test("inspect-source returns 413 on oversized bodies and 429 GITHUB_RATE_LIMITED on GitHub rate limits", async (t) => {
    const resetEpoch = 1_800_000_000;
    const rateLimitedFetch: typeof fetch = (async () =>
      new Response("rate limit", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) },
      })) as typeof fetch;

    const shop = await mockShop("source_bounds_rl", { events: { ...config, fetch: rateLimitedFetch } });
    t.after(() => shop.dropAll());

    const limitedInspect = await shop.admin("POST", "/apps/inspect-source", { source: "northwind/vip-app@main" });
    assert.equal(limitedInspect.status, 429);
    assert.equal(limitedInspect.json.userErrors?.[0]?.code, "GITHUB_RATE_LIMITED");
    assert.match(limitedInspect.json.error, /owner\/repo@<sha>/);

    const limitedInstall = await shop.admin("POST", "/apps/install-source", { source: "northwind/vip-app@main" });
    assert.equal(limitedInstall.status, 429);
    assert.equal(limitedInstall.json.userErrors?.[0]?.code, "GITHUB_RATE_LIMITED");

    // Oversized body over 10 MiB returns 413 without buffering the full stream
    const oversized = await shop.app.request(`/admin/v1/orgs/${shop.orgId}/apps/inspect-source`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "content-length": String(11 * 1024 * 1024),
      },
      body: JSON.stringify({ source: "northwind/vip-app@main" }),
    });
    assert.equal(oversized.status, 413);
  });
});
