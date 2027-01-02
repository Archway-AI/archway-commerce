// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import vm from "node:vm";
import { createDemoStorefrontServer, escapeHtml, safeJsonForScript, validateMediaProxyPath } from "./server.ts";

async function listenLoopback(server: Server): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path: rawPath, method: "GET" }, async (res) => {
      const body = await text(res);
      resolve({ status: res.statusCode ?? 0, body });
    });
    req.on("error", reject);
    req.end();
  });
}

function rawPost(
  port: number,
  rawPath: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path: rawPath, method: "POST", headers }, async (res) => {
      const textBody = await text(res);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: textBody });
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("GET /health returns 200 ok JSON and HEAD /health succeeds with empty body", async () => {
  const storefront = await listenLoopback(createDemoStorefrontServer({ apiUrl: "http://127.0.0.1:4318" }));
  try {
    const res = await fetch(`${storefront.url}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = (await res.json()) as { ok: boolean; service: string; apiVersion: string };
    assert.deepEqual(body, { ok: true, service: "archway-demo-storefront", apiVersion: "2026-10" });

    const headRes = await fetch(`${storefront.url}/health`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");
  } finally {
    await storefront.close();
  }
});

test("GET / renders storefront HTML with GraphQL inspector, Admin/Playground links, CSP nonce, and escaped config", async () => {
  const customAdmin = 'http://127.0.0.1:3713/?shop="demo"&x=<script>';
  const storefront = await listenLoopback(
    createDemoStorefrontServer({
      apiUrl: "http://127.0.0.1:4318",
      publicApiUrl: "http://127.0.0.1:4318",
      adminUrl: customAdmin,
      storefrontToken: "custom-secret-token-should-not-leak",
    }),
  );
  try {
    const res = await fetch(`${storefront.url}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
    assert(nonceMatch, "expected CSP script-src nonce");

    const html = await res.text();
    assert.match(html, /data-ds-surface="app"/);
    assert.match(html, /Shopify 2026-10 Wire Inspector/);
    assert.match(html, /http:\/\/127\.0\.0\.1:4318\/playground/);
    assert.match(html, /One-click \$0 demo checkout/);
    assert.match(html, /WELCOME10/);
    assert.match(html, /DEMO-GIFT-CARD-2026/);
    assert.ok(html.includes(`nonce="${nonceMatch[1]}"`), "script/style nonce must match CSP header");

    assert.ok(!html.includes("custom-secret-token-should-not-leak"), "non-default storefront token must not be rendered in HTML");
    assert.ok(!html.includes('href="http://127.0.0.1:3713/?shop="demo"'), "admin URL attribute must be HTML-escaped");
    assert.ok(!html.includes("<script>"), "raw script tag in config must be escaped");
  } finally {
    await storefront.close();
  }
});

test("POST /api/storefront forwards Storefront GraphQL with token header, returns latency metadata and exact payload", async () => {
  const seen: Array<{ method?: string; url?: string; token?: string; body: unknown }> = [];
  const upstream = await listenLoopback(
    createServer(async (req, res) => {
      const raw = await text(req);
      seen.push({
        method: req.method,
        url: req.url,
        token: req.headers["x-shopify-storefront-access-token"] as string | undefined,
        body: JSON.parse(raw),
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "x-shopify-api-version": "2026-10",
        "x-request-id": "req_demo_123",
      });
      res.end(
        JSON.stringify({
          data: {
            shop: { name: "Mock Studio" },
            products: {
              nodes: [{ id: "gid://shopify/Product/1", title: "Canvas Tote", handle: "canvas-tote" }],
            },
          },
        }),
      );
    }),
  );

  const storefront = await listenLoopback(
    createDemoStorefrontServer({
      apiUrl: upstream.url,
      storefrontToken: "prototype-not-a-secret",
    }),
  );

  try {
    const query = "query StorefrontCatalog($first: Int!) { shop { name } products(first: $first) { nodes { id title handle } } }";
    const res = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { first: 5 }, operationName: "StorefrontCatalog" }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-shopify-api-version"), "2026-10");
    assert.equal(res.headers.get("x-request-id"), "req_demo_123");
    const latencyHeader = Number(res.headers.get("x-archway-latency-ms"));
    assert.ok(Number.isFinite(latencyHeader) && latencyHeader >= 0, "expected numeric x-archway-latency-ms header");
    assert.match(res.headers.get("server-timing") ?? "", /^storefront;dur=\d+$/);

    const payload = await res.json();
    assert.deepEqual(payload, {
      data: {
        shop: { name: "Mock Studio" },
        products: {
          nodes: [{ id: "gid://shopify/Product/1", title: "Canvas Tote", handle: "canvas-tote" }],
        },
      },
    });

    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.url, "/api/2026-10/graphql.json");
    assert.equal(seen[0]!.token, "prototype-not-a-secret");
    assert.deepEqual(seen[0]!.body, {
      query,
      variables: { first: 5 },
      operationName: "StorefrontCatalog",
    });
  } finally {
    await storefront.close();
    await upstream.close();
  }
});

test("POST /api/storefront rejects invalid methods, non-JSON, malformed payloads, and oversized bodies", async () => {
  let upstreamCalls = 0;
  const upstream = await listenLoopback(
    createServer((_req, res) => {
      upstreamCalls++;
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }),
  );
  const storefront = await listenLoopback(
    createDemoStorefrontServer({
      apiUrl: upstream.url,
      maxBodyBytes: 2048,
    }),
  );

  try {
    const getRes = await fetch(`${storefront.url}/api/storefront`);
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST");

    const plainRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "query { shop { name } }",
    });
    assert.equal(plainRes.status, 415);

    const missingCtRes = await rawPost(
      storefront.port,
      "/api/storefront",
      JSON.stringify({ query: "{ shop { name } }" }),
    );
    assert.equal(missingCtRes.status, 415, "missing Content-Type must be rejected with 415");
    assert.equal(missingCtRes.headers["content-security-policy"], "default-src 'none'");

    const spoofedCtRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "text/plain; x=application/json" },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    });
    assert.equal(spoofedCtRes.status, 415, "non-JSON media type with application/json parameter must be rejected");

    const badJsonRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJsonRes.status, 400);

    const emptyQueryRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "   " }),
    });
    assert.equal(emptyQueryRes.status, 400);

    const badVarsRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ shop { name } }", variables: ["bad"] }),
    });
    assert.equal(badVarsRes.status, 400);

    const hugeRes = await fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "query { shop { name } }", variables: { pad: "x".repeat(3000) } }),
    });
    assert.equal(hugeRes.status, 413);

    assert.equal(upstreamCalls, 0, "invalid requests must never reach the upstream engine");
  } finally {
    await storefront.close();
    await upstream.close();
  }
});

test("GET /media/* proxies valid demo and org media paths and blocks traversal or invalid segments", async () => {
  const upstreamPaths: string[] = [];
  const demoSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const orgId = "00000000-0000-4000-8000-000000000001";

  const upstream = await listenLoopback(
    createServer((req, res) => {
      upstreamPaths.push(req.url ?? "");
      if (req.url === "/media/demo/catalog/4c8f1a2b3d4e5f60.svg") {
        if (req.headers["if-none-match"] === '"demo-etag"') {
          res.writeHead(304, { etag: '"demo-etag"' }).end();
          return;
        }
        res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=86400, immutable",
          etag: '"demo-etag"',
        });
        res.end(req.method === "HEAD" ? undefined : demoSvg);
        return;
      }
      if (req.url === `/media/${orgId}/hero_01.png`) {
        res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from([137, 80, 78, 71]));
        return;
      }
      res.writeHead(404).end("not found");
    }),
  );

  const storefront = await listenLoopback(createDemoStorefrontServer({ apiUrl: upstream.url }));

  try {
    const svgRes = await fetch(`${storefront.url}/media/demo/catalog/4c8f1a2b3d4e5f60.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(svgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await svgRes.text(), demoSvg);

    const notModified = await fetch(`${storefront.url}/media/demo/catalog/4c8f1a2b3d4e5f60.svg`, {
      headers: { "if-none-match": '"demo-etag"' },
    });
    assert.equal(notModified.status, 304);

    const orgMediaRes = await fetch(`${storefront.url}/media/${orgId}/hero_01.png`);
    assert.equal(orgMediaRes.status, 200);
    assert.equal(orgMediaRes.headers.get("content-type"), "image/png");
    assert.equal(orgMediaRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.deepEqual(Buffer.from(await orgMediaRes.arrayBuffer()), Buffer.from([137, 80, 78, 71]));

    const blockedPaths = [
      "/media/../health",
      "/media/demo/%2e%2e/secret.svg",
      "/media/demo/catalog/%2e%2e.svg",
      "/media/demo/catalog/..%2fhealth",
      "/media/%2e%2e/health",
      "/media/demo/Catalog/uppercase.svg",
      "/media/demo/catalog/evil.html",
      "/media/demo/catalog/nested/file.svg",
      "/media/not-a-uuid/file.png",
    ];
    for (const badPath of blockedPaths) {
      const badRes = await rawGet(storefront.port, badPath);
      assert.equal(badRes.status, 400, `expected 400 for blocked media path ${badPath}`);
    }

    assert.equal(validateMediaProxyPath("/media/../health"), null);
    assert.equal(validateMediaProxyPath("/media/demo/catalog/a\\b.svg"), null);
    assert.equal(validateMediaProxyPath("/media/demo/catalog/photo.jpeg"), null, "demo placeholders do not allow .jpeg");
    assert.equal(validateMediaProxyPath(`/media/demo/catalog/${"a".repeat(76)}.svg`), `/media/demo/catalog/${"a".repeat(76)}.svg`);
    assert.equal(validateMediaProxyPath(`/media/demo/catalog/${"a".repeat(77)}.svg`), null, "demo slug exceeds 80 chars total");
    assert.deepEqual(upstreamPaths, [
      "/media/demo/catalog/4c8f1a2b3d4e5f60.svg",
      "/media/demo/catalog/4c8f1a2b3d4e5f60.svg",
      `/media/${orgId}/hero_01.png`,
    ]);
  } finally {
    await storefront.close();
    await upstream.close();
  }
});

test("proxy refuses upstream redirects without following, bounds upstream reads, cancels streams on 304/HEAD/oversize, pins JSON CSP, and sandboxes uppercase SVG", async () => {
  const seenInits: Array<{ url: string; redirect?: RequestRedirect }> = [];
  const cancelled: string[] = [];

  const trackedStream = (label: string, chunkCount: number, chunkSize: number) => {
    const chunk = new Uint8Array(chunkSize).fill(65);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= chunkCount) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled.push(label);
      },
    });
  };

  let mode:
    | "gql_redirect"
    | "gql_html_502"
    | "gql_oversize"
    | "gql_oversize_declared"
    | "gql_json"
    | "media_redirect"
    | "media_304"
    | "media_head"
    | "media_svg_upper"
    | "media_oversize" = "gql_json";

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenInits.push({ url, redirect: init?.redirect });
    switch (mode) {
      case "gql_redirect":
        return new Response(trackedStream("gql_redirect", 1, 16), {
          status: 307,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      case "gql_html_502":
        return new Response(trackedStream("gql_html_502", 1, 64), {
          status: 502,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      case "gql_oversize":
        return new Response(trackedStream("gql_oversize", 4, 1024 * 1024), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      case "gql_oversize_declared":
        return new Response(trackedStream("gql_oversize_declared", 1, 16), {
          status: 200,
          headers: { "content-type": "application/json", "content-length": String(3 * 1024 * 1024) },
        });
      case "gql_json":
        return new Response(JSON.stringify({ data: { shop: { name: "Pinned" } } }), {
          status: 200,
          headers: { "content-type": "application/graphql-response+json" },
        });
      case "media_redirect":
        return new Response(trackedStream("media_redirect", 1, 16), {
          status: 302,
          headers: { location: "http://169.254.169.254/secret" },
        });
      case "media_304":
        // Fetch's Response constructor rejects a non-null body with status 304, whereas real HTTP clients
        // may still expose a readable stream handle that proxies must cancel on 304.
        return {
          status: 304,
          headers: new Headers({ etag: '"e1"', "content-type": "image/png" }),
          body: trackedStream("media_304", 1, 16),
        } as unknown as Response;
      case "media_head":
        return new Response(trackedStream("media_head", 1, 16), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      case "media_svg_upper":
        return new Response("<svg xmlns=\"http://www.w3.org/2000/svg\"/>", {
          status: 200,
          headers: { "content-type": "image/SVG+XML; charset=utf-8" },
        });
      case "media_oversize":
        return new Response(trackedStream("media_oversize", 12, 1024 * 1024), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
    }
  };

  const storefront = await listenLoopback(
    createDemoStorefrontServer({ apiUrl: "http://127.0.0.1:4318", fetchImpl: fakeFetch }),
  );
  const postGql = () =>
    fetch(`${storefront.url}/api/storefront`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    });

  try {
    mode = "gql_json";
    const okRes = await postGql();
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(okRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.deepEqual(await okRes.json(), { data: { shop: { name: "Pinned" } } });

    mode = "gql_redirect";
    const redirRes = await postGql();
    assert.equal(redirRes.status, 502);
    assert.equal(redirRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(redirRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.match(((await redirRes.json()) as { error: string }).error, /redirect/i);

    mode = "gql_html_502";
    const htmlRes = await postGql();
    assert.equal(htmlRes.status, 502);
    assert.equal(htmlRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(htmlRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.match(((await htmlRes.json()) as { error: string }).error, /non-JSON/i);

    mode = "gql_oversize";
    const bigGqlRes = await postGql();
    assert.equal(bigGqlRes.status, 502);
    assert.equal(bigGqlRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(bigGqlRes.headers.get("content-security-policy"), "default-src 'none'");
    assert.match(((await bigGqlRes.json()) as { error: string }).error, /exceeded/i);

    mode = "gql_oversize_declared";
    const bigDeclaredRes = await postGql();
    assert.equal(bigDeclaredRes.status, 502);
    assert.match(((await bigDeclaredRes.json()) as { error: string }).error, /exceeded/i);

    mode = "media_redirect";
    const mediaRedirRes = await fetch(`${storefront.url}/media/demo/catalog/item.svg`);
    assert.equal(mediaRedirRes.status, 502);
    assert.equal(mediaRedirRes.headers.get("content-type"), "application/json; charset=utf-8");

    mode = "media_304";
    const media304Res = await fetch(`${storefront.url}/media/demo/catalog/item.svg`, {
      headers: { "if-none-match": '"e1"' },
    });
    assert.equal(media304Res.status, 304);

    mode = "media_head";
    const mediaHeadRes = await fetch(`${storefront.url}/media/demo/catalog/item.svg`, { method: "HEAD" });
    assert.equal(mediaHeadRes.status, 200);
    assert.equal(await mediaHeadRes.text(), "");

    mode = "media_svg_upper";
    const svgUpperRes = await fetch(`${storefront.url}/media/demo/catalog/item.svg`);
    assert.equal(svgUpperRes.status, 200);
    assert.equal(svgUpperRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");

    mode = "media_oversize";
    const bigMediaRes = await fetch(`${storefront.url}/media/demo/catalog/item.png`);
    assert.equal(bigMediaRes.status, 502);
    assert.match(((await bigMediaRes.json()) as { error: string }).error, /exceeded/i);

    assert.ok(seenInits.length >= 9);
    for (const call of seenInits) {
      assert.equal(call.redirect, "manual", `expected redirect: "manual" for ${call.url}`);
    }
    for (const expectedCancel of [
      "gql_redirect",
      "gql_html_502",
      "gql_oversize",
      "gql_oversize_declared",
      "media_redirect",
      "media_304",
      "media_head",
      "media_oversize",
    ]) {
      assert.ok(cancelled.includes(expectedCancel), `expected upstream stream cancelled for ${expectedCancel}`);
    }
  } finally {
    await storefront.close();
  }
});

test("storefront client script rejects cross-origin checkoutUrl and strips XML metacharacters in fallbackPlaceholderSvg", async () => {
  const storefront = await listenLoopback(
    createDemoStorefrontServer({
      apiUrl: "http://app:4318",
      publicApiUrl: "http://127.0.0.1:4399",
    }),
  );
  try {
    const html = await (await fetch(`${storefront.url}/`)).text();
    const configMatch = /const CONFIG = (\{[^\n]+\});/.exec(html);
    assert.ok(configMatch, "expected inline CONFIG");
    const helpersMatch = /(function safeHttpUrl[\s\S]+?function fallbackPlaceholderSvg[\s\S]+?\n  \})/.exec(html);
    assert.ok(helpersMatch, "expected inline URL and placeholder helpers");

    const sandbox: Record<string, unknown> = { URL, encodeURIComponent };
    vm.runInNewContext(
      `const CONFIG = ${configMatch[1]};\n${helpersMatch[1]}\nthis.resolveCheckoutUrl = resolveCheckoutUrl;\nthis.fallbackPlaceholderSvg = fallbackPlaceholderSvg;`,
      sandbox,
    );
    const resolveCheckoutUrl = sandbox.resolveCheckoutUrl as (raw: string) => string | null;
    const fallbackPlaceholderSvg = sandbox.fallbackPlaceholderSvg as (label: string) => string;

    assert.equal(
      resolveCheckoutUrl("http://app:4318/checkouts/cn/tok?key=k1#top"),
      "http://127.0.0.1:4399/checkouts/cn/tok?key=k1#top",
      "internal apiOrigin checkoutUrl rewrites to publicApiUrl origin",
    );
    assert.equal(
      resolveCheckoutUrl("http://127.0.0.1:4399/checkouts/cn/tok?key=k1"),
      "http://127.0.0.1:4399/checkouts/cn/tok?key=k1",
      "publicApiUrl origin checkoutUrl is allowed",
    );
    assert.equal(resolveCheckoutUrl("https://evil.example/phish?key=k1"), null, "cross-origin checkoutUrl must be rejected");
    assert.equal(resolveCheckoutUrl("http://127.0.0.1:9999/checkouts/cn/tok"), null, "different port origin must be rejected");
    assert.equal(resolveCheckoutUrl("javascript:alert(1)"), null);

    const decodedEvil = decodeURIComponent(fallbackPlaceholderSvg("&<script>").replace(/^data:image\/svg\+xml,/, ""));
    assert.match(decodedEvil, />SC<\/text>/);
    assert.ok(!decodedEvil.includes("&<"), "fallback SVG must not embed raw XML metacharacters");

    const decodedSymbolsOnly = decodeURIComponent(fallbackPlaceholderSvg("&<>\"'").replace(/^data:image\/svg\+xml,/, ""));
    assert.match(decodedSymbolsOnly, />AC<\/text>/);
  } finally {
    await storefront.close();
  }
});

test("escapeHtml and safeJsonForScript neutralize HTML and script breakout sequences", () => {
  assert.equal(escapeHtml(`<img src="x" onerror='alert(1)'>&`), "&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt;&amp;");
  const encoded = safeJsonForScript({ text: "</script><script>alert(1)&" });
  assert.ok(!encoded.includes("</script>"));
  assert.ok(!encoded.includes("<"));
  assert.ok(!encoded.includes(">"));
  assert.ok(!encoded.includes("&"));
});

test("closed cart drawer and wire inspector start inert and hidden, and client script serializes concurrent cart creations", async () => {
  const storefront = await listenLoopback(
    createDemoStorefrontServer({
      apiUrl: "http://127.0.0.1:4318",
      publicApiUrl: "http://127.0.0.1:4318",
      adminUrl: "http://127.0.0.1:3713",
      storefrontToken: "prototype-not-a-secret",
    }),
  );
  try {
    const res = await fetch(`${storefront.url}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<aside id="cart-drawer"[^>]*aria-hidden="true"[^>]*\binert\b/);
    assert.match(html, /<section id="wire-panel"[^>]*aria-hidden="true"[^>]*\binert\b/);
    assert.match(html, /\.cart-drawer\s*\{[^}]*visibility:\s*hidden;/);
    assert.match(html, /\.wire-panel\s*\{[^}]*visibility:\s*hidden;/);

    const queueMatch = /(let pendingCartCreate = null;[\s\S]+?function addToCart[\s\S]+?\n  \})/.exec(html);
    assert.ok(queueMatch, "expected cart queue and addToCart implementation");
    const calls: string[] = [];
    let cartCreateCount = 0;
    const lines: Array<{ merchandiseId: string; quantity: number }> = [];
    const sandbox: Record<string, unknown> = {
      state: { cart: null },
      CART_CREATE: "CART_CREATE",
      CART_LINES_ADD: "CART_LINES_ADD",
      setDrawerError: () => {},
      checkUserErrors: () => {},
      setCart: (cart: unknown) => {
        (sandbox.state as { cart: unknown }).cart = cart;
      },
      storefrontRequest: async (query: string, vars: { lines?: Array<{ merchandiseId: string; quantity: number }> }) => {
        calls.push(query);
        if (query === "CART_CREATE") {
          cartCreateCount += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { cartCreate: { cart: { id: "cart-1", lines: { nodes: [] } }, userErrors: [] } };
        }
        if (query === "CART_LINES_ADD") {
          lines.push(...(vars.lines ?? []));
          return { cartLinesAdd: { cart: { id: "cart-1", lines: { nodes: [...lines] } }, userErrors: [] } };
        }
        throw new Error(`unexpected query ${query}`);
      },
    };
    vm.runInNewContext(`${queueMatch[1]}\nthis.addToCart = addToCart;`, sandbox);
    const addToCart = sandbox.addToCart as (id: string, qty: number) => Promise<{ id: string; lines: { nodes: Array<{ merchandiseId: string }> } }>;
    const [first, second] = await Promise.all([addToCart("v1", 1), addToCart("v2", 1)]);
    assert.equal(cartCreateCount, 1, "concurrent first-time adds must share one cartCreate");
    assert.deepEqual(calls, ["CART_CREATE", "CART_LINES_ADD", "CART_LINES_ADD"]);
    assert.deepEqual(first.lines.nodes.map((n) => n.merchandiseId), ["v1"]);
    assert.deepEqual(second.lines.nodes.map((n) => n.merchandiseId), ["v1", "v2"]);
  } finally {
    await storefront.close();
  }
});
