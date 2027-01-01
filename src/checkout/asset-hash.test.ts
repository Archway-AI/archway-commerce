// Content-hashed checkout assets: the pages name /checkout-assets/checkout.<hash>.css and checkout.<hash>.js, served with an immutable cache;
// the old names keep working with the short cache they had, for pages and proxies that still name them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { ASSETS, assetUrl, hashedName, PROVIDER_ADAPTERS, providerAdapterUrl } from "./asset-names.ts";
import { CHECKOUT_PAYMENT_METHODS, providerMethods } from "./payment-methods.ts";
import { checkoutPage } from "./checkout-page.ts";
import { fixture, render } from "./checkout-page-test-support.ts";
import { checkoutRoutes } from "./routes.ts";
import { fakeDeps, FakeStripe } from "./test-support.ts";
import type { Db } from "../db/client.ts";

// The asset routes read no database.
const app = checkoutRoutes(undefined as unknown as Db, fakeDeps(new FakeStripe()));
const IMMUTABLE = "public, max-age=31536000, immutable";

describe("content-hashed checkout assets", () => {
  test("two different byte contents give two names; the same bytes give the same name", () => {
    const a = hashedName("checkout.css", ["body { color: red }"]);
    const b = hashedName("checkout.css", ["body { color: blue }"]);
    assert.match(a, /^checkout\.[0-9a-f]{12}\.css$/);
    assert.notEqual(a, b);
    assert.equal(hashedName("checkout.css", ["body { color: red }"]), a);
    // checkout.js's name covers the modules it imports, so a change to one of them is a new name too.
    assert.notEqual(hashedName("checkout.js", ["main", "fields v1"]), hashedName("checkout.js", ["main", "fields v2"]));
    assert.notEqual(hashedName("checkout.js", ["ab", "c"]), hashedName("checkout.js", ["a", "bc"]), "the parts are kept apart");
  });

  test("the checkout page names the hashed script and stylesheet, not the old names", () => {
    const html = render("payment");
    assert.match(assetUrl("checkout.js"), /^\/checkout-assets\/checkout\.[0-9a-f]{12}\.js$/);
    assert.match(assetUrl("checkout.css"), /^\/checkout-assets\/checkout\.[0-9a-f]{12}\.css$/);
    assert.ok(html.includes(`<script type="module" src="${assetUrl("checkout.js")}"></script>`));
    assert.ok(html.includes(`<link rel="stylesheet" href="${assetUrl("checkout.css")}">`));
    assert.ok(!html.includes('"/checkout-assets/checkout.js"') && !html.includes('"/checkout-assets/checkout.css"'));
  });

  test("only routed catalogs can restrict Stripe Link and Adyen Drop-in", () => {
    for (const provider of ["stripe", "adyen"] as const) {
      const page = (paymentCatalog: "merchant" | "provider") => checkoutPage({
        checkout: {
          ...fixture("payment"), paymentCatalog,
          paymentMethods: paymentCatalog === "merchant" ? [...CHECKOUT_PAYMENT_METHODS] : providerMethods(provider, "CAD", "CA", "automatic"),
        },
        clientSecret: "cs_test", sessionId: "cs", publishableKey: "pk_test", storefrontUrl: "https://shop.example",
        context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"],
        client: { provider, live: false, locale: "en", handle: null, grantPath: "/checkouts/cn/test/grant", adapterSrc: providerAdapterUrl(provider)! },
      });
      assert.doesNotMatch(page("merchant"), /data-dropin-methods=|data-express-wallets=/);
      assert.match(page("provider"), provider === "stripe" ? /data-express-wallets="apple_pay,google_pay,link"/
        : /data-dropin-methods="card,apple_pay,google_pay,paypal"/);
    }
  });

  test("other providers still preload their own hashed adapter and use the generic module", () => {
    for (const provider of ["adyen", "braintree", "nmi", "authorizenet", "paypal"] as const) {
      const adapterSrc = providerAdapterUrl(provider)!;
      const html = checkoutPage({
        checkout: fixture("payment"), clientSecret: "", sessionId: "", publishableKey: "", storefrontUrl: "https://shop.example",
        context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"],
        client: { provider, live: false, locale: "en", handle: null, grantPath: "/checkouts/cn/test/grant", adapterSrc },
      });
      assert.ok(html.includes(`<link rel="modulepreload" href="${adapterSrc}">`), provider);
      assert.ok(html.includes(`<script type="module" src="${assetUrl("checkout.js")}"></script>`), provider);
    }
  });

  test("a hashed name is served with an immutable cache, the same bytes as the old name", async () => {
    for (const name of ["checkout.js", "checkout.css", "tip.js", "tip.css", "express-embed.js", "pixels.js", "thanks.js", "pending.js", "hosted-card.js", "providers/braintree-3ds.js"] as const) {
      const hashed = await app.request(assetUrl(name));
      assert.equal(hashed.status, 200, name);
      assert.equal(hashed.headers.get("cache-control"), IMMUTABLE);
      assert.equal(hashed.headers.get("x-content-type-options"), "nosniff");
      const old = await app.request(`/checkout-assets/${name}`);
      assert.equal(old.status, 200);
      assert.equal(old.headers.get("cache-control"), "public, max-age=300", "the old name keeps its short cache");
      assert.equal(await hashed.text(), await old.text());
      assert.equal(hashed.headers.get("content-type"), old.headers.get("content-type"));
    }
  });

  test("the standalone storefront module is importable across origins", async () => {
    const url = assetUrl("express-embed.js");
    assert.match(url, /^\/checkout-assets\/express-embed\.[0-9a-f]{12}\.js$/);
    const response = await app.request(url, { headers: { Origin: "https://store.example" } });
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("content-type") ?? "", /javascript/);
    const module = await import("data:text/javascript;base64," + Buffer.from(await response.arrayBuffer()).toString("base64"));
    assert.equal(typeof module.createExpressClient, "function");
  });

  test("a hash this server did not make (another release, mid-deploy) gets today's bytes with the short cache, never an immutable copy", async () => {
    const res = await app.request("/checkout-assets/checkout.000000000000.js");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    assert.equal(await res.text(), ASSETS["checkout.js"].body, "an unknown bundle hash still gets the generic loader");
    assert.equal((await app.request("/checkout-assets/analytics.000000000000.js")).status, 404, "analytics.js has no hashed name");
    assert.equal((await app.request("/checkout-assets/checkout.zz.css")).status, 404);
  });

  test("checkout assets negotiate brotli and gzip with Vary: Accept-Encoding", async () => {
    const url = assetUrl("checkout.js");
    const rawRes = await app.request(url);
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get("vary"), "Accept-Encoding");
    assert.equal(rawRes.headers.get("content-encoding"), null);
    const rawText = await rawRes.text();

    const brRes = await app.request(url, { headers: { "Accept-Encoding": "gzip, deflate, br" } });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get("vary"), "Accept-Encoding");
    assert.equal(brRes.headers.get("content-encoding"), "br");
    const brBytes = Buffer.from(await brRes.arrayBuffer());
    assert.ok(brBytes.byteLength < Buffer.byteLength(rawText, "utf8"), "brotli payload is smaller than raw");
    assert.equal(brotliDecompressSync(brBytes).toString("utf8"), rawText);

    const gzRes = await app.request(url, { headers: { "Accept-Encoding": "gzip;q=1.0, br;q=0" } });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get("content-encoding"), "gzip");
    const gzBytes = Buffer.from(await gzRes.arrayBuffer());
    assert.ok(gzBytes.byteLength < Buffer.byteLength(rawText, "utf8"), "gzip payload is smaller than raw");
    assert.equal(gunzipSync(gzBytes).toString("utf8"), rawText);
  });

  test("the provider adapter has its own hashed name, served immutable, and its bytes are hashed into checkout.js's name too", async () => {
    const url = assetUrl("providers/stripe.js");
    assert.match(url, /^\/checkout-assets\/providers\/stripe\.[0-9a-f]{12}\.js$/);
    assert.equal(providerAdapterUrl("stripe"), url);
    const hashed = await app.request(url);
    assert.equal(hashed.status, 200);
    assert.equal(hashed.headers.get("cache-control"), IMMUTABLE);
    assert.equal(hashed.headers.get("x-content-type-options"), "nosniff");
    assert.match(hashed.headers.get("content-type") ?? "", /javascript/);
    const plain = await app.request("/checkout-assets/providers/stripe.js");
    assert.equal(plain.headers.get("cache-control"), "public, max-age=300");
    const body = await plain.text();
    assert.equal(await hashed.text(), body);
    assert.equal(body, ASSETS["providers/stripe.js"].body);
    // checkout.js's name is the hash of its own bytes, then its imports, then the adapters it may load: editing the adapter rolls both names.
    const parts = (stripe: string, adyen = ASSETS["providers/adyen.js"].body) =>
      [ASSETS["checkout.js"].body, ASSETS["analytics.js"].body, ASSETS["order-status.js"].body, ASSETS["fields.js"].body, stripe, ASSETS["providers/braintree.js"].body, adyen,
        ASSETS["providers/nmi.js"].body, ASSETS["providers/authorizenet.js"].body, ASSETS["providers/paypal.js"].body, ASSETS["hosted-card.js"].body];
    assert.equal(`/checkout-assets/${hashedName("checkout.js", parts(ASSETS["providers/stripe.js"].body))}`, assetUrl("checkout.js"));
    assert.notEqual(hashedName("checkout.js", parts(ASSETS["providers/stripe.js"].body + "\n")), assetUrl("checkout.js").split("/").pop());
    assert.notEqual(hashedName("checkout.js", parts(ASSETS["providers/stripe.js"].body, ASSETS["providers/adyen.js"].body + "\n")), assetUrl("checkout.js").split("/").pop());
    assert.notEqual(hashedName("providers/stripe.js", [ASSETS["providers/stripe.js"].body + "\n"]), url.split("/").pop());
  });

  test("all hosted adapters import the immutable shared module by its content hash", async () => {
    const shared = assetUrl("hosted-card.js");
    assert.equal(shared, `/checkout-assets/${hashedName("hosted-card.js", [ASSETS["hosted-card.js"].body])}`);
    for (const provider of ["nmi", "authorizenet", "paypal"] as const) {
      const url = providerAdapterUrl(provider)!;
      const body = await (await app.request(url)).text();
      const dependency = body.match(/import { hostedCard } from "([^"]+)"/)?.[1];
      assert.ok(dependency);
      assert.equal(new URL(dependency, `https://shop.example${url}`).pathname, shared);
    }
  });

  test("providers/ serves only the adapters the closed registry names, and none for a provider whose adapter has not shipped", async () => {
    assert.deepEqual(Object.keys(PROVIDER_ADAPTERS), ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"]);
    for (const provider of ["nmi", "authorizenet", "paypal"] as const) {
      const url = providerAdapterUrl(provider)!;
      const response = await app.request(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), IMMUTABLE);
      assert.equal(await response.text(), ASSETS[PROVIDER_ADAPTERS[provider]].body);
    }
    assert.equal(providerAdapterUrl("braintree"), assetUrl("providers/braintree.js"));
    assert.match(providerAdapterUrl("adyen") ?? "", /^\/checkout-assets\/providers\/adyen\.[0-9a-f]{12}\.js$/);
    assert.equal((await app.request("/checkout-assets/providers/adyen.js")).status, 200);
    for (const path of ["/checkout-assets/providers/unknown.js", "/checkout-assets/providers/stripe.css",
      "/checkout-assets/providers/stripe.000000000000.css", "/checkout-assets/providers/sub/stripe.js", "/checkout-assets/providers%2Fstripe.js"]) {
      assert.equal((await app.request(path)).status, 404, path);
    }
    const stale = await app.request("/checkout-assets/providers/stripe.000000000000.js");
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get("cache-control"), "public, max-age=300", "another release's hash is never cached for good");
    // No tenant data in a static asset: the adapter is the same bytes for every shop, with no key, secret or shop-specific URL in it.
    assert.ok(!/pk_(test|live)_|sk_(test|live)_|whsec_|client_secret/.test(ASSETS["providers/stripe.js"].body));
    assert.ok(!/AQE|test_[A-Z0-9]{20,}|live_[A-Z0-9]{20,}|hmac/i.test(ASSETS["providers/adyen.js"].body));
  });

  test("importing asset-names.ts lazily defers asset reads and SHA-256 hashes until first access", () => {
    const modUrl = new URL("./asset-names.ts", import.meta.url).href;
    const out = execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
        import fs from "node:fs";
        import crypto from "node:crypto";
        import { syncBuiltinESMExports } from "node:module";

        const reads = [];
        let hashes = 0;
        const origRead = fs.readFileSync;
        const origHash = crypto.createHash;
        fs.readFileSync = function (path, ...rest) {
          const text = String(path);
          if (text.includes("/checkout/assets/")) reads.push(text.slice(text.indexOf("/checkout/assets/") + "/checkout/assets/".length));
          return origRead.call(this, path, ...rest);
        };
        crypto.createHash = function (...args) {
          hashes++;
          return origHash.apply(this, args);
        };
        syncBuiltinESMExports();

        const mod = await import(${JSON.stringify(modUrl)});
        const afterImport = { reads: [...reads], hashes };

        const url1 = mod.assetUrl("checkout.js");
        const afterFirstAssetUrl = { readCount: reads.length, hashes };

        const url2 = mod.assetUrl("checkout.css");
        const current = mod.isCurrentHash("checkout.js", url1.slice(mod.ASSET_PATH.length + 1));
        const compressed = mod.compressedAsset("checkout.css", "br");
        const afterCachedCalls = { readCount: reads.length, hashes };

        const stripeFile = mod.STRIPE_ENTRY.file;
        const afterStripeEntry = { readCount: reads.length, hashes };

        console.log(JSON.stringify({
          afterImport,
          afterFirstAssetUrl,
          afterCachedCalls,
          afterStripeEntry,
          url1,
          url2,
          current,
          compressedPlain: compressed?.plain,
          stripeFile,
          pixelRuntimeLen: mod.PIXEL_RUNTIME.length,
        }));
      `,
    ], { encoding: "utf8" }).trim();
    const result = JSON.parse(out);
    // Importing asset-names.ts executes zero SHA-256 hashes and skips the 20 ASSETS + STRIPE_ENTRY file reads.
    assert.equal(result.afterImport.hashes, 0);
    assert.deepEqual(result.afterImport.reads.filter((f: string) => f !== "pixel-runtime.js"), []);
    // First assetUrl initializes the 19 ASSETS files + 17 hashes (hosted-card + 16 COVERS) once.
    assert.equal(result.afterFirstAssetUrl.readCount - result.afterImport.reads.length, 19);
    assert.equal(result.afterFirstAssetUrl.hashes, 17);
    // Subsequent assetUrl / isCurrentHash / compressedAsset (non-Stripe) reuse cached reads and hashes.
    assert.deepEqual(result.afterCachedCalls, result.afterFirstAssetUrl);
    // First STRIPE_ENTRY access lazily reads checkout-stripe.js (1 read) and hashes it (1 hash).
    assert.equal(result.afterStripeEntry.readCount - result.afterCachedCalls.readCount, 1);
    assert.equal(result.afterStripeEntry.hashes - result.afterCachedCalls.hashes, 1);
    assert.match(result.url1, /^\/checkout-assets\/checkout\.[0-9a-f]{12}\.js$/);
    assert.match(result.url2, /^\/checkout-assets\/checkout\.[0-9a-f]{12}\.css$/);
    assert.equal(result.current, true);
    assert.equal(result.compressedPlain, "checkout.css");
    assert.match(result.stripeFile, /^checkout\.[0-9a-f]{12}\.js$/);
    assert.ok(result.pixelRuntimeLen > 0);
  });
});

