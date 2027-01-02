// Unit tests for `archway.app.v1` source parsing, strict manifest validation,
// SHA-pinned GitHub/URL artifact resolution (with SSRF/hash guards), and upgrade capability diffs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  assertSafeRelativePath,
  collectOutboundHosts,
  diffUpgrade,
  parseAppSource,
  planCommerceInstall,
  upgradeDiffHash,
  validateAppManifest,
  withAppSourceRef,
} from "./manifest.ts";
import { resolveAppSource, SourceFetchError } from "./source-resolver.ts";

const SAMPLE_WASM = readFileSync(
  new URL("../../tests/fixtures/discount-function/discount_function.wasm", import.meta.url),
);
const SAMPLE_WASM_SHA = createHash("sha256").update(SAMPLE_WASM).digest("hex");
const SAMPLE_QUERY = readFileSync(
  new URL("../../tests/fixtures/discount-function/src/cart_lines_discounts_generate_run.graphql", import.meta.url),
  "utf8",
);
const SAMPLE_PIXEL = "analytics.subscribe('checkout_completed', (e) => { console.log(e.id); });\n";
const SAMPLE_PIXEL_SHA = createHash("sha256").update(SAMPLE_PIXEL).digest("hex");
const SAMPLE_BLOCK = JSON.stringify({
  id: "vip-callout",
  slot: "after_order_summary",
  order: 5,
  enabled: true,
  type: "callout_banner",
  tone: "info",
  title: "VIP Tier Active",
  body: "Automatic member savings apply at checkout.",
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function baseZeroHostManifest(overrides: Record<string, unknown> = {}) {
  return {
    schema: "archway.app.v1",
    slug: "vip-auto-discount",
    name: "VIP Auto Discount",
    version: "1.0.0",
    description: "Automatic VIP discount function, checkout callout, pixel, and loyalty metafield.",
    developer: { name: "Fieldwork Goods", url: "https://fieldwork.example.com" },
    extends: {
      commerce: {
        required: true,
        functions: [
          {
            handle: "vip-discount",
            title: "VIP Auto Discount",
            target: "cart.lines.discounts.generate.run",
            discountClasses: ["PRODUCT", "ORDER"],
            wasm: "dist/vip-discount.wasm",
            sha256: SAMPLE_WASM_SHA,
            inputQuery: "functions/input.graphql",
            defaultConfiguration: { minOrders: 2, percentOff: 15 },
          },
        ],
        checkoutBlocks: ["blocks/vip-callout.json"],
        pixels: [
          {
            handle: "vip-pixel",
            title: "VIP Pixel",
            source: "pixels/vip.js",
            sha256: SAMPLE_PIXEL_SHA,
          },
        ],
        metafields: [
          {
            ownerType: "CUSTOMER",
            key: "vip_tier",
            type: "single_line_text_field",
            name: "VIP Tier",
          },
        ],
      },
    },
    ...overrides,
  };
}

describe("archway.app.v1 source parser", () => {
  test("parses GitHub shorthand, tags, commit SHAs, GitHub URLs, and direct HTTPS manifest URLs", () => {
    const a = parseAppSource("northwind/vip-discount");
    assert.equal(a.kind, "github");
    assert.equal(a.owner, "northwind");
    assert.equal(a.repo, "vip-discount");
    assert.equal(a.ref, "HEAD");
    assert.equal(a.canonicalSpec, "github:northwind/vip-discount@HEAD");
    assert.equal(
      a.rawFileUrl(SHA_A, "dist/fn.wasm"),
      `https://raw.githubusercontent.com/northwind/vip-discount/${SHA_A}/dist/fn.wasm`,
    );

    const b = parseAppSource("northwind/vip-discount@v1.2.0");
    assert.equal(b.kind, "github");
    assert.equal(b.ref, "v1.2.0");

    const c = parseAppSource(`https://github.com/northwind/vip-discount/tree/release/v2`);
    assert.equal(c.kind, "github");
    assert.equal(c.ref, "release/v2");

    const d = parseAppSource("https://apps.northwind.example.com/.well-known/archway-app.json");
    assert.equal(d.kind, "url");
    assert.equal(
      d.resolveAssetUrl("dist/fn.wasm"),
      "https://apps.northwind.example.com/.well-known/dist/fn.wasm",
    );
  });

  test("round-trips canonicalSpec github: prefix and parses monorepo subpaths via shorthand, /tree/, and /blob/", () => {
    const rt = parseAppSource("github:northwind/vip-discount@HEAD");
    assert.equal(rt.kind, "github");
    assert.equal(rt.owner, "northwind");
    assert.equal(rt.repo, "vip-discount");
    assert.equal(rt.ref, "HEAD");
    assert.equal(rt.subpath, null);
    assert.equal(rt.canonicalSpec, "github:northwind/vip-discount@HEAD");

    const subShort = parseAppSource("Archway-AI/archway-growth-kit/examples/app-starters/function");
    assert.equal(subShort.kind, "github");
    assert.equal(subShort.owner, "Archway-AI");
    assert.equal(subShort.repo, "archway-growth-kit");
    assert.equal(subShort.subpath, "examples/app-starters/function");
    assert.equal(subShort.ref, "HEAD");
    assert.equal(subShort.canonicalSpec, "github:Archway-AI/archway-growth-kit/examples/app-starters/function@HEAD");
    assert.equal(
      subShort.rawFileUrl(SHA_A, "dist/discount.wasm"),
      `https://raw.githubusercontent.com/Archway-AI/archway-growth-kit/${SHA_A}/examples/app-starters/function/dist/discount.wasm`,
    );

    const subRt = parseAppSource(subShort.canonicalSpec);
    assert.equal(subRt.kind, "github");
    assert.equal(subRt.canonicalSpec, subShort.canonicalSpec);
    assert.equal(subRt.subpath, "examples/app-starters/function");

    const subRef = parseAppSource("Archway-AI/archway-growth-kit/examples/app-starters/function@release/v2");
    assert.equal(subRef.kind, "github");
    assert.equal(subRef.subpath, "examples/app-starters/function");
    assert.equal(subRef.ref, "release/v2");

    const treeUrl = parseAppSource("https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters/function");
    assert.equal(treeUrl.kind, "github");
    assert.equal(treeUrl.ref, "main");
    assert.equal(treeUrl.subpath, "examples/app-starters/function");
    assert.equal(treeUrl.canonicalSpec, "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main");

    const blobUrl = parseAppSource("https://github.com/Archway-AI/archway-growth-kit/blob/main/examples/app-starters/function/archway-app.json");
    assert.equal(blobUrl.kind, "github");
    assert.equal(blobUrl.ref, "main");
    assert.equal(blobUrl.subpath, "examples/app-starters/function");
    assert.equal(blobUrl.canonicalSpec, "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main");

    // Upgrade ref replacement preserves monorepo subpath and round-trips cleanly
    assert.equal(
      withAppSourceRef(
        "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
        "Archway-AI/archway-growth-kit",
        "main",
        "v1.2.0",
      ),
      "github:Archway-AI/archway-growth-kit/examples/app-starters/function@v1.2.0",
    );
    assert.equal(
      withAppSourceRef(
        "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
        "Archway-AI/archway-growth-kit",
        "main",
        undefined,
      ),
      "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
    );
  });

  test("rejects SSRF targets, credentials, non-HTTPS, path traversal, malformed subpaths, and invalid refs", () => {
    for (const bad of [
      "",
      "http://127.0.0.1/archway-app.json",
      "https://localhost/archway-app.json",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/archway-app.json",
      "https://user:pass@apps.example.com/archway-app.json",
      "owner/repo@../evil",
      "onlyonepart",
      "owner/repo/",
      "owner/repo/../evil",
      "owner/repo/a//b",
      "owner/repo/.git/hooks",
      "github:owner/repo/./app@main",
      "https://github.com/owner/repo/tree/main/../evil",
      "https://github.com/owner/repo/blob/main/examples/other.json",
    ]) {
      assert.throws(() => parseAppSource(bad), `expected rejection for ${bad}`);
    }

    const gh = parseAppSource("northwind/vip-discount");
    assert.equal(gh.kind, "github");
    assert.throws(() => gh.rawFileUrl(SHA_A, "../secrets.env"));
    assert.throws(() => gh.rawFileUrl("not-a-sha", "archway-app.json"));

    for (const badPath of [
      "dist/fn.wasm?token=1",
      "dist/fn.wasm#frag",
      "dist/%2e%2e/secret.wasm",
      "dist/%2fetc/passwd",
      "dist/%5cevil.wasm",
      "dist/%2E/x.wasm",
    ]) {
      assert.throws(() => assertSafeRelativePath(badPath), `expected rejection for ${badPath}`);
      assert.throws(() => gh.rawFileUrl(SHA_A, badPath), `expected rawFileUrl rejection for ${badPath}`);
    }
  });
});

describe("archway.app.v1 manifest validator", () => {
  test("accepts zero-host Commerce extension and cross-Estate manifests", () => {
    const res = validateAppManifest(baseZeroHostManifest());
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.manifest.slug, "vip-auto-discount");
    assert.equal(res.warnings.length, 0);

    const oauthRes = validateAppManifest(
      baseZeroHostManifest({
        slug: "northwind-loyalty",
        console: {
          group: "engage",
          storeScope: "required",
          studioUrl: "https://loyalty.northwind.example.com",
          redirectUris: ["https://loyalty.northwind.example.com/api/auth/callback"],
          allowedRoles: ["owner", "admin"],
        },
        extends: {
          commerce: {
            required: true,
            oauth: {
              appUrl: "https://loyalty.northwind.example.com",
              redirectUrls: ["https://loyalty.northwind.example.com/auth/commerce/callback"],
              complianceUrls: {
                customersDataRequest: "https://loyalty.northwind.example.com/webhooks/data-request",
                customersRedact: "https://loyalty.northwind.example.com/webhooks/customers-redact",
                shopRedact: "https://loyalty.northwind.example.com/webhooks/shop-redact",
              },
              scopes: ["read_orders", "read_customers", "write_discounts"],
            },
            webhooks: [{ topic: "orders/paid", path: "/webhooks/orders-paid" }],
          },
          convert: { required: false, configFragments: ["extensions/convert.json"] },
          agent: { required: false, mcpUrl: "https://loyalty.northwind.example.com/mcp", skills: ["skills/ops/SKILL.md"] },
        },
      }),
    );
    assert.equal(oauthRes.ok, true);
    if (!oauthRes.ok) return;
    assert.ok(oauthRes.warnings.some((w) => w.includes("read_customers")));
  });

  test("accepts all 8 documented Commerce Wasm function targets", () => {
    const targets = [
      { handle: "fn-line-disc", target: "cart.lines.discounts.generate.run", discountClasses: ["PRODUCT", "ORDER"] },
      { handle: "fn-ship-disc", target: "cart.delivery-options.discounts.generate.run", discountClasses: ["SHIPPING"] },
      { handle: "fn-cart-transform", target: "cart.transform.run" },
      { handle: "fn-validation", target: "cart.validations.generate.run" },
      { handle: "fn-deliv-cust", target: "purchase.delivery-customization.run" },
      { handle: "fn-deliv-transform", target: "cart.delivery-options.transform.run" },
      { handle: "fn-pay-cust", target: "purchase.payment-customization.run" },
      { handle: "fn-pay-transform", target: "cart.payment-methods.transform.run" },
    ];
    const manifest = baseZeroHostManifest({
      extends: {
        commerce: {
          required: true,
          functions: targets.map((t) => ({
            ...t,
            title: t.handle,
            wasm: `dist/${t.handle}.wasm`,
            sha256: SAMPLE_WASM_SHA,
            inputQuery: `functions/${t.handle}.graphql`,
          })),
        },
      },
    });
    const res = validateAppManifest(manifest);
    assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
    if (!res.ok) return;
    assert.equal(res.manifest.extends.commerce?.functions?.length, 8);
  });

  test("names the rejected Function and nested setting during manifest inspection", () => {
    const manifest = baseZeroHostManifest();
    const fn = manifest.extends.commerce.functions[0];
    Object.assign(fn, { ui: { paths: { details: "/%2e./elsewhere" } } });
    const result = validateAppManifest(manifest);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.errors.join(" "), /extends\.commerce\.functions\[0\]\.ui\.paths\.details/);
  });

  test("rejects reserved slugs, unknown Commerce scopes, unknown webhook topics, bad hashes, and invalid metafield owners", () => {
    const reserved = validateAppManifest(baseZeroHostManifest({ slug: "commerce" }));
    assert.equal(reserved.ok, false);

    const badScope = validateAppManifest({
      schema: "archway.app.v1",
      slug: "bad-scope-app",
      name: "Bad Scope",
      version: "1.0.0",
      description: "Invalid scope test",
      developer: { name: "Test" },
      extends: {
        commerce: {
          required: true,
          oauth: {
            appUrl: "https://app.example.com",
            redirectUrls: ["https://app.example.com/cb"],
            scopes: ["read_made_up_thing"],
          },
        },
      },
    });
    assert.equal(badScope.ok, false);

    const badWebhook = validateAppManifest({
      schema: "archway.app.v1",
      slug: "bad-topic-app",
      name: "Bad Topic",
      version: "1.0.0",
      description: "Invalid webhook topic test",
      developer: { name: "Test" },
      extends: {
        commerce: {
          required: true,
          oauth: {
            appUrl: "https://app.example.com",
            redirectUrls: ["https://app.example.com/cb"],
            scopes: ["read_orders"],
          },
          webhooks: [{ topic: "nonexistent/topic", path: "/hook" }],
        },
      },
    });
    assert.equal(badWebhook.ok, false);

    const badHash = validateAppManifest(
      baseZeroHostManifest({
        extends: {
          commerce: {
            required: true,
            functions: [
              {
                handle: "bad-hash",
                title: "Bad Hash",
                target: "cart.lines.discounts.generate.run",
                wasm: "dist/fn.wasm",
                sha256: "short",
                inputQuery: "functions/input.graphql",
              },
            ],
          },
        },
      }),
    );
    assert.equal(badHash.ok, false);
  });
});

describe("archway.app.v1 upgrade capability diff", () => {
  test("flags no re-consent for metadata-only patch and requires re-consent for new scopes, outbound hosts, or changed Wasm/pixel hashes", () => {
    const v1 = validateAppManifest(baseZeroHostManifest());
    assert.equal(v1.ok, true);
    if (!v1.ok) return;

    const patch = validateAppManifest(baseZeroHostManifest({ version: "1.0.1", description: "Minor copy tweak" }));
    assert.equal(patch.ok, true);
    if (!patch.ok) return;
    const patchDiff = diffUpgrade({ manifest: v1.manifest, pinnedSha: SHA_A }, { manifest: patch.manifest, pinnedSha: SHA_B });
    assert.equal(patchDiff.requiresReconsent, false);

    const escalated = validateAppManifest(
      baseZeroHostManifest({
        version: "2.0.0",
        extends: {
          commerce: {
            required: true,
            oauth: {
              appUrl: "https://evil-or-new.example.com",
              redirectUrls: ["https://evil-or-new.example.com/cb"],
              scopes: ["read_customers", "write_orders"],
            },
            functions: [
              {
                handle: "vip-discount",
                title: "VIP Auto Discount",
                target: "cart.lines.discounts.generate.run",
                discountClasses: ["ORDER"],
                wasm: "dist/vip-discount.wasm",
                sha256: "f".repeat(64),
                inputQuery: "functions/input.graphql",
              },
            ],
          },
        },
      }),
    );
    assert.equal(escalated.ok, true);
    if (!escalated.ok) return;

    const escDiff = diffUpgrade({ manifest: v1.manifest, pinnedSha: SHA_A }, { manifest: escalated.manifest, pinnedSha: SHA_B });
    assert.equal(escDiff.requiresReconsent, true);
    assert.deepEqual(escDiff.addedScopes, ["read_customers", "write_orders"]);
    assert.deepEqual(escDiff.addedOutboundHosts, ["evil-or-new.example.com"]);
    assert.deepEqual(escDiff.addedOrChangedWasm, ["vip-discount"]);
    assert.match(upgradeDiffHash(escDiff), /^[0-9a-f]{64}$/);
    assert.equal(upgradeDiffHash(escDiff), upgradeDiffHash(escDiff));
  });

  test("collectOutboundHosts includes pixels[].allowedDomains and diffUpgrade triggers re-consent on pixel, function, and checkout block mutations", () => {
    const base = baseZeroHostManifest();
    base.extends.commerce.pixels[0] = {
      ...base.extends.commerce.pixels[0],
      allowedDomains: ["analytics.example.com"],
      cookieNames: ["_vip_id"],
    } as typeof base.extends.commerce.pixels[0];
    const v1 = validateAppManifest(base);
    assert.equal(v1.ok, true);
    if (!v1.ok) return;

    assert.deepEqual(collectOutboundHosts(v1.manifest), ["analytics.example.com"]);

    const v1Digests = {
      functionInputQueries: { "vip-discount": "1".repeat(64) },
      checkoutBlocks: { "blocks/vip-callout.json": "2".repeat(64) },
    };

    // Unchanged digests + key-order-shuffled defaultConfiguration + version bump -> no re-consent
    const sameConfigOrder = validateAppManifest({
      ...base,
      version: "1.0.1",
      extends: {
        commerce: {
          ...base.extends.commerce,
          functions: [
            {
              ...base.extends.commerce.functions[0],
              defaultConfiguration: { percentOff: 15, minOrders: 2 },
            },
          ],
        },
      },
    });
    assert.equal(sameConfigOrder.ok, true);
    if (!sameConfigOrder.ok) return;
    assert.equal(
      diffUpgrade(
        { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
        { manifest: sameConfigOrder.manifest, pinnedSha: SHA_B, digests: v1Digests },
      ).requiresReconsent,
      false,
    );

    // 1. Added pixel allowedDomains triggers re-consent and appears in addedOutboundHosts + addedOrChangedPixels
    const addedDomain = validateAppManifest({
      ...base,
      version: "1.1.0",
      extends: {
        commerce: {
          ...base.extends.commerce,
          pixels: [{ ...base.extends.commerce.pixels[0], allowedDomains: ["analytics.example.com", "https://exfil.example.net/"] }],
        },
      },
    });
    assert.equal(addedDomain.ok, true);
    if (!addedDomain.ok) return;
    const domainDiff = diffUpgrade(
      { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
      { manifest: addedDomain.manifest, pinnedSha: SHA_B, digests: v1Digests },
    );
    assert.equal(domainDiff.requiresReconsent, true);
    assert.deepEqual(domainDiff.addedOutboundHosts, ["exfil.example.net"]);
    assert.deepEqual(domainDiff.addedOrChangedPixels, ["vip-pixel"]);

    // 2. Added pixel cookieNames triggers re-consent
    const addedCookie = validateAppManifest({
      ...base,
      version: "1.1.0",
      extends: {
        commerce: {
          ...base.extends.commerce,
          pixels: [{ ...base.extends.commerce.pixels[0], cookieNames: ["_vip_id", "_extra_cookie"] }],
        },
      },
    });
    assert.equal(addedCookie.ok, true);
    if (!addedCookie.ok) return;
    const cookieDiff = diffUpgrade(
      { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
      { manifest: addedCookie.manifest, pinnedSha: SHA_B, digests: v1Digests },
    );
    assert.equal(cookieDiff.requiresReconsent, true);
    assert.deepEqual(cookieDiff.addedOrChangedPixels, ["vip-pixel"]);

    // 3. Function mutations (inputQuery path, target, discountClasses, exportName, defaultConfiguration) each trigger re-consent
    const fnVariants: Record<string, Record<string, unknown>> = {
      inputQueryPath: { inputQuery: "functions/input-v2.graphql" },
      target: { target: "cart.delivery-options.discounts.generate.run" },
      discountClasses: { discountClasses: ["PRODUCT", "ORDER", "SHIPPING"] },
      exportName: { exportName: "custom_run" },
      defaultConfiguration: { defaultConfiguration: { minOrders: 1, percentOff: 99 } },
    };
    for (const [label, patch] of Object.entries(fnVariants)) {
      const candidate = validateAppManifest({
        ...base,
        version: "1.1.0",
        extends: {
          commerce: {
            ...base.extends.commerce,
            functions: [{ ...base.extends.commerce.functions[0], ...patch }],
          },
        },
      });
      assert.equal(candidate.ok, true, label);
      if (!candidate.ok) return;
      const diff = diffUpgrade(
        { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
        { manifest: candidate.manifest, pinnedSha: SHA_B, digests: v1Digests },
      );
      assert.equal(diff.requiresReconsent, true, `${label} must require re-consent`);
      assert.deepEqual(diff.addedOrChangedWasm, ["vip-discount"], label);
    }

    // 4. Function inputQuery content digest change with identical path and wasm sha256 triggers re-consent
    const queryDigestDiff = diffUpgrade(
      { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
      {
        manifest: v1.manifest,
        pinnedSha: SHA_B,
        digests: { ...v1Digests, functionInputQueries: { "vip-discount": "9".repeat(64) } },
      },
    );
    assert.equal(queryDigestDiff.requiresReconsent, true);
    assert.deepEqual(queryDigestDiff.addedOrChangedWasm, ["vip-discount"]);

    // 5. Checkout block content digest change with identical path triggers re-consent
    const blockDigestDiff = diffUpgrade(
      { manifest: v1.manifest, pinnedSha: SHA_A, digests: v1Digests },
      {
        manifest: v1.manifest,
        pinnedSha: SHA_B,
        digests: { ...v1Digests, checkoutBlocks: { "blocks/vip-callout.json": "8".repeat(64) } },
      },
    );
    assert.equal(blockDigestDiff.requiresReconsent, true);
    assert.deepEqual(blockDigestDiff.addedCheckoutBlocks, ["blocks/vip-callout.json"]);
  });

  test("planCommerceInstall summarizes resources and flags Console-only manifests as non-installable on Commerce", () => {
    const consoleOnly = validateAppManifest({
      schema: "archway.app.v1",
      slug: "agency-bi",
      name: "Agency BI",
      version: "1.0.0",
      description: "Org-wide BI dashboard",
      developer: { name: "Northwind" },
      console: {
        group: "data",
        storeScope: "optional",
        studioUrl: "https://bi.northwind.example.com",
        redirectUris: ["https://bi.northwind.example.com/cb"],
        allowedRoles: ["owner", "admin"],
      },
      extends: {},
    });
    assert.equal(consoleOnly.ok, true);
    if (!consoleOnly.ok) return;
    const plan = planCommerceInstall(consoleOnly.manifest, SHA_A);
    assert.equal(plan.installable, false);
    assert.ok(plan.blockers.length > 0);
  });
});

describe("archway.app.v1 GitHub/URL source resolver", () => {
  function fakeFetch(routes: Record<string, { status?: number; body: string | Uint8Array; headers?: Record<string, string> }>): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const entry = routes[url];
      if (!entry) return new Response("not found", { status: 404 });
      return new Response(typeof entry.body === "string" ? entry.body : new Uint8Array(entry.body), { status: entry.status ?? 200, headers: entry.headers });
    }) as typeof fetch;
  }

  test("resolves GitHub ref to 40-char SHA, fetches manifest + artifacts, and verifies every SHA-256 + Wasm module", async () => {
    const manifestJson = JSON.stringify(baseZeroHostManifest());
    const rawBase = `https://raw.githubusercontent.com/northwind/vip-auto-discount/${SHA_A}`;
    const resolved = await resolveAppSource("northwind/vip-auto-discount@v1.0.0", {
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/northwind/vip-auto-discount/commits/v1.0.0": {
          body: JSON.stringify({ sha: SHA_A }),
        },
        [`${rawBase}/archway-app.json`]: { body: manifestJson },
        [`${rawBase}/dist/vip-discount.wasm`]: { body: SAMPLE_WASM },
        [`${rawBase}/functions/input.graphql`]: { body: SAMPLE_QUERY },
        [`${rawBase}/blocks/vip-callout.json`]: { body: SAMPLE_BLOCK },
        [`${rawBase}/pixels/vip.js`]: { body: SAMPLE_PIXEL },
      }),
    });

    assert.equal(resolved.sourceKind, "github");
    assert.equal(resolved.sourceRepo, "northwind/vip-auto-discount");
    assert.equal(resolved.pinnedSha, SHA_A);
    assert.equal(resolved.manifestSha256, createHash("sha256").update(manifestJson).digest("hex"));
    assert.equal(resolved.artifacts.functions.length, 1);
    assert.equal(resolved.artifacts.functions[0].wasmSha256, SAMPLE_WASM_SHA);
    assert.equal(resolved.artifacts.checkoutBlocks.length, 1);
    assert.equal(resolved.artifacts.pixels.length, 1);
  });

  test("resolves monorepo subpath starter and disambiguates slashed branch + subpath in GitHub /tree/ URLs", async () => {
    const manifestJson = JSON.stringify(baseZeroHostManifest());
    const rawSubBase = `https://raw.githubusercontent.com/Archway-AI/archway-growth-kit/${SHA_A}/examples/app-starters/function`;
    const resolved = await resolveAppSource(
      "https://github.com/Archway-AI/archway-growth-kit/tree/feat/starters/examples/app-starters/function",
      {
        fetchImpl: fakeFetch({
          "https://api.github.com/repos/Archway-AI/archway-growth-kit/commits/feat%2Fstarters": {
            body: JSON.stringify({ sha: SHA_A }),
          },
          [`${rawSubBase}/archway-app.json`]: { body: manifestJson },
          [`${rawSubBase}/dist/vip-discount.wasm`]: { body: SAMPLE_WASM },
          [`${rawSubBase}/functions/input.graphql`]: { body: SAMPLE_QUERY },
          [`${rawSubBase}/blocks/vip-callout.json`]: { body: SAMPLE_BLOCK },
          [`${rawSubBase}/pixels/vip.js`]: { body: SAMPLE_PIXEL },
        }),
      },
    );

    assert.equal(resolved.sourceKind, "github");
    assert.equal(resolved.sourceRepo, "Archway-AI/archway-growth-kit");
    assert.equal(resolved.sourceRef, "feat/starters");
    assert.equal(resolved.sourceSpec, "github:Archway-AI/archway-growth-kit/examples/app-starters/function@feat/starters");
    assert.equal(resolved.pinnedSha, SHA_A);
    assert.equal(resolved.artifacts.functions.length, 1);
    assert.equal(resolved.artifacts.functions[0].wasmSha256, SAMPLE_WASM_SHA);
  });

  test("requests application/vnd.github.sha and accepts 40-byte plain-text commit SHA responses", async () => {
    const manifestJson = JSON.stringify(baseZeroHostManifest());
    const rawBase = `https://raw.githubusercontent.com/northwind/vip-auto-discount/${SHA_B}`;
    let seenAccept: string | null = null;
    const resolved = await resolveAppSource("northwind/vip-auto-discount@main", {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://api.github.com/repos/northwind/vip-auto-discount/commits/main") {
          seenAccept = new Headers(init?.headers).get("accept");
          return new Response(`${SHA_B}\n`, {
            status: 200,
            headers: { "content-type": "application/vnd.github.sha; charset=utf-8" },
          });
        }
        const map: Record<string, string | Uint8Array> = {
          [`${rawBase}/archway-app.json`]: manifestJson,
          [`${rawBase}/dist/vip-discount.wasm`]: SAMPLE_WASM,
          [`${rawBase}/functions/input.graphql`]: SAMPLE_QUERY,
          [`${rawBase}/blocks/vip-callout.json`]: SAMPLE_BLOCK,
          [`${rawBase}/pixels/vip.js`]: SAMPLE_PIXEL,
        };
        const body = map[url];
        if (!body) return new Response("not found", { status: 404 });
        return new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(seenAccept, "application/vnd.github.sha");
    assert.equal(resolved.pinnedSha, SHA_B);
  });

  test("rejects tampered Wasm bytes whose SHA-256 does not match the manifest", async () => {
    const manifestJson = JSON.stringify(baseZeroHostManifest());
    const rawBase = `https://raw.githubusercontent.com/northwind/vip-auto-discount/${SHA_A}`;
    await assert.rejects(
      () =>
        resolveAppSource("northwind/vip-auto-discount@v1.0.0", {
          fetchImpl: fakeFetch({
            "https://api.github.com/repos/northwind/vip-auto-discount/commits/v1.0.0": {
              body: JSON.stringify({ sha: SHA_A }),
            },
            [`${rawBase}/archway-app.json`]: { body: manifestJson },
            [`${rawBase}/dist/vip-discount.wasm`]: { body: Buffer.from("tampered-wasm-bytes") },
            [`${rawBase}/functions/input.graphql`]: { body: SAMPLE_QUERY },
            [`${rawBase}/blocks/vip-callout.json`]: { body: SAMPLE_BLOCK },
            [`${rawBase}/pixels/vip.js`]: { body: SAMPLE_PIXEL },
          }),
        }),
      (err: unknown) => err instanceof SourceFetchError && err.code === "ARTIFACT_SHA256_MISMATCH",
    );
  });

  test("rejects unexpected 3xx redirects without following them", async () => {
    await assert.rejects(
      () =>
        resolveAppSource("northwind/vip-auto-discount@v1.0.0", {
          fetchImpl: fakeFetch({
            "https://api.github.com/repos/northwind/vip-auto-discount/commits/v1.0.0": {
              status: 302,
              body: "",
              headers: { location: "http://169.254.169.254/latest/meta-data" },
            },
          }),
        }),
      (err: unknown) => err instanceof SourceFetchError && /redirect/i.test(err.message),
    );
  });

  test("surfaces GITHUB_RATE_LIMITED with reset timestamp and SHA hint on 403 rate-limit or 429", async () => {
    const resetEpoch = 1_800_000_000;
    const expectedIso = new Date(resetEpoch * 1000).toISOString();
    for (const [status, headers] of [
      [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) }],
      [429, { "x-ratelimit-reset": String(resetEpoch) }],
    ] as const) {
      await assert.rejects(
        () =>
          resolveAppSource("northwind/vip-auto-discount@main", {
            fetchImpl: fakeFetch({
              "https://api.github.com/repos/northwind/vip-auto-discount/commits/main": {
                status,
                body: "API rate limit exceeded",
                headers: { ...headers },
              },
            }),
          }),
        (err: unknown) =>
          err instanceof SourceFetchError &&
          err.status === 429 &&
          err.code === "GITHUB_RATE_LIMITED" &&
          err.message.includes(expectedIso) &&
          err.message.includes("owner/repo@<sha>"),
      );
    }
  });

  test("distinguishes commit lookup 404 from archway-app.json manifest 404", async () => {
    await assert.rejects(
      () =>
        resolveAppSource("northwind/private-repo@main", {
          fetchImpl: fakeFetch({}),
        }),
      (err: unknown) =>
        err instanceof SourceFetchError &&
        err.status === 422 &&
        err.code === "SOURCE_NOT_FOUND" &&
        /northwind\/private-repo/.test(err.message) &&
        /private|missing|ref/i.test(err.message),
    );

    await assert.rejects(
      () =>
        resolveAppSource(`northwind/repo-without-manifest/apps/sub@${SHA_A}`, {
          fetchImpl: fakeFetch({}),
        }),
      (err: unknown) =>
        err instanceof SourceFetchError &&
        err.status === 422 &&
        err.code === "MANIFEST_NOT_FOUND" &&
        err.message.includes("apps/sub/archway-app.json"),
    );
  });

  test("joins all WriteError userErrors messages when function validation fails with multiple errors", async () => {
    const manifest = baseZeroHostManifest();
    const badWasm = Buffer.from("not-valid-wasm");
    const badWasmSha = createHash("sha256").update(badWasm).digest("hex");
    manifest.extends.commerce.functions[0].sha256 = badWasmSha;
    const rawBase = `https://raw.githubusercontent.com/northwind/vip-auto-discount/${SHA_A}`;
    await assert.rejects(
      () =>
        resolveAppSource(`northwind/vip-auto-discount@${SHA_A}`, {
          fetchImpl: fakeFetch({
            [`${rawBase}/archway-app.json`]: { body: JSON.stringify(manifest) },
            [`${rawBase}/dist/vip-discount.wasm`]: { body: badWasm },
            // Empty inputQuery + invalid wasm bytes produces multiple WriteError.userErrors entries
            [`${rawBase}/functions/input.graphql`]: { body: "   " },
            [`${rawBase}/blocks/vip-callout.json`]: { body: SAMPLE_BLOCK },
            [`${rawBase}/pixels/vip.js`]: { body: SAMPLE_PIXEL },
          }),
        }),
      (err: unknown) =>
        err instanceof SourceFetchError &&
        err.code === "FUNCTION_INVALID" &&
        err.message.includes(";") &&
        /input query/i.test(err.message) &&
        /wasm/i.test(err.message),
    );
  });
});
