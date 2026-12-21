import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractOperationInfo, extractRootFields, startRecordingProxy } from "./proxy.ts";
import type { GraphqlTraceEntry } from "./proxy.ts";
import {
  buildVerificationReport,
  formatReportMarkdown,
  loadConformanceFixtures,
  matchConformanceFixtures,
  parseArchwayServerLog,
  parsePlaywrightJsonReport,
} from "./report.ts";

const FIXTURES_DIR = fileURLToPath(new URL("../../conformance/fixtures", import.meta.url));

describe("GraphQL query parsing", () => {
  it("extracts operation name and kind across queries, mutations, subscriptions, and anonymous ops", () => {
    assert.deepEqual(
      extractOperationInfo("query FeaturedProducts($first: Int) { products(first: $first) { nodes { id } } }"),
      { operationName: "FeaturedProducts", operationKind: "query" },
    );

    assert.deepEqual(
      extractOperationInfo("mutation CartLinesAdd($cartId: ID!) { cartLinesAdd(cartId: $cartId, lines: []) { cart { id } } }"),
      { operationName: "CartLinesAdd", operationKind: "mutation" },
    );

    assert.deepEqual(
      extractOperationInfo("subscription CartUpdated { cartUpdated { id } }"),
      { operationName: "CartUpdated", operationKind: "subscription" },
    );

    assert.deepEqual(extractOperationInfo("{ shop { name } }"), {
      operationName: null,
      operationKind: "query",
    });

    assert.deepEqual(extractOperationInfo(undefined), {
      operationName: null,
      operationKind: "unknown",
    });
  });

  it("extracts root fields with aliases, fragments before and after, comments, and strings with braces", () => {
    const query = `
      # Leading comment with { fakeField }
      fragment HeroCard on Collection {
        id
        title
      }

      query HomePage($country: CountryCode) @inContext(country: $country) {
        __typename
        heroCollections: collections(first: 1, query: "title:{ignored}") {
          nodes {
            ...HeroCard
          }
        }
        ... on Query {
          featuredProducts: products(first: 4) {
            nodes {
              ...ProductCard
            }
          }
        }
        ...ShopRoot
      }

      fragment ProductCard on Product {
        id
      }

      fragment ShopRoot on Query {
        shop {
          name
        }
      }
    `;

    assert.deepEqual(extractOperationInfo(query), {
      operationName: "HomePage",
      operationKind: "query",
    });
    assert.deepEqual(extractRootFields(query), ["collections", "products", "shop"]);
  });

  it("selects the matching operation when multiple operations exist and explicitName is provided", () => {
    const doc = `
      query FirstOp { shop { name } }
      mutation SecondOp { cartCreate { cart { id } } }
    `;
    assert.deepEqual(extractOperationInfo(doc, "SecondOp"), {
      operationName: "SecondOp",
      operationKind: "mutation",
    });
    assert.deepEqual(extractRootFields(doc, "SecondOp"), ["cartCreate"]);
  });
});

describe("startRecordingProxy", () => {
  it("forwards GraphQL traffic, tags steps, records errors, and never logs storefront token headers", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "verify-hydrogen-proxy-test-"));
    const traceFile = join(workDir, "trace.jsonl");
    const observedHeaders: Array<{ privateToken?: string; publicToken?: string }> = [];

    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        observedHeaders.push({
          privateToken: req.headers["shopify-storefront-private-token"] as string | undefined,
          publicToken: req.headers["x-shopify-storefront-access-token"] as string | undefined,
        });

        if (req.url === "/api/2026-10/graphql.json" && req.headers["shopify-storefront-private-token"] === "bad-token-val") {
          res.writeHead(401, {
            "content-type": "application/json",
            "x-request-id": "req-unauth-401",
          });
          res.end(JSON.stringify({ errors: "[API] Invalid API key or access token" }));
          return;
        }

        if (req.url === "/api/unstable/graphql.json") {
          res.writeHead(401, {
            "content-type": "application/json",
            "x-request-id": "req-consent-401",
          });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }

        const parsed = bodyText ? (JSON.parse(bodyText) as { operationName?: string }) : {};
        if (parsed.operationName === "BrokenQuery") {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-request-id": "req-gql-err",
          });
          res.end(JSON.stringify({ data: null, errors: [{ message: "Field boom", extensions: { code: "BAD_USER_INPUT" } }] }));
          return;
        }

        res.writeHead(200, {
          "content-type": "application/json",
          "x-request-id": "req-ok-1",
        });
        res.end(JSON.stringify({ data: { shop: { name: "Mock Shop" } } }));
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = mockUpstream.address();
    assert(upstreamAddr && typeof upstreamAddr !== "string");

    const proxy = await startRecordingProxy({
      targetUrl: `http://127.0.0.1:${upstreamAddr.port}`,
      traceFile,
    });

    const privateSecret = "fake-private-header-value-9911";
    const publicSecret = "fake-public-header-value-8822";

    try {
      // Tag step 1
      const stepRes = await fetch(`${proxy.url}/__harness/step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: "step 1: home" }),
      });
      assert.equal(stepRes.status, 204);

      // 1. Normal 200 GraphQL request
      const okRes = await fetch(`${proxy.url}/api/2026-10/graphql.json`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Shopify-Storefront-Private-Token": privateSecret,
          "X-Shopify-Storefront-Access-Token": publicSecret,
        },
        body: JSON.stringify({
          operationName: "ShopInfo",
          query: "query ShopInfo { shop { name } }",
          variables: { country: "US" },
        }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("x-request-id"), "req-ok-1");
      assert.deepEqual(await okRes.json(), { data: { shop: { name: "Mock Shop" } } });

      // Tag step 2
      await fetch(`${proxy.url}/__harness/step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: "step 2: collection" }),
      });

      // 2. GraphQL error with null data
      const errRes = await fetch(`${proxy.url}/api/2026-10/graphql.json`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Shopify-Storefront-Private-Token": privateSecret,
        },
        body: JSON.stringify({
          operationName: "BrokenQuery",
          query: "query BrokenQuery { collections(first: 1) { nodes { id } } }",
        }),
      });
      assert.equal(errRes.status, 200);

      // 3. 401 with string errors (Archway unauthorized shape)
      const unauthRes = await fetch(`${proxy.url}/api/2026-10/graphql.json`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Shopify-Storefront-Private-Token": "bad-token-val",
        },
        body: JSON.stringify({
          query: "query UnauthCheck { shop { name } }",
        }),
      });
      assert.equal(unauthRes.status, 401);

      // 4. Tokenless 401 with { error: "unauthorized" } (requestShop rejection)
      const consentRes = await fetch(`${proxy.url}/api/unstable/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "query { consentManagement { customerAccountUrl } }" }),
      });
      assert.equal(consentRes.status, 401);

      // Upstream transparently received the token headers
      assert.equal(observedHeaders[0]?.privateToken, privateSecret);
      assert.equal(observedHeaders[0]?.publicToken, publicSecret);

      // Trace file must never contain header token values
      const rawTrace = readFileSync(traceFile, "utf8");
      assert.equal(rawTrace.includes(privateSecret), false);
      assert.equal(rawTrace.includes(publicSecret), false);
      assert.equal(rawTrace.includes("bad-token-val"), false);

      const entries = rawTrace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as GraphqlTraceEntry);
      assert.equal(entries.length, 4);

      assert.equal(entries[0].step, "step 1: home");
      assert.equal(entries[0].operationName, "ShopInfo");
      assert.equal(entries[0].operationKind, "query");
      assert.equal(entries[0].requestId, "req-ok-1");
      assert.equal(entries[0].graphqlErrors.length, 0);
      assert.equal(entries[0].dataNull, false);

      assert.equal(entries[1].step, "step 2: collection");
      assert.equal(entries[1].operationName, "BrokenQuery");
      assert.equal(entries[1].dataNull, true);
      assert.equal(entries[1].graphqlErrors.length, 1);

      assert.equal(entries[2].status, 401);
      assert.equal(entries[2].requestId, "req-unauth-401");
      assert.deepEqual(entries[2].graphqlErrors, [{ message: "[API] Invalid API key or access token" }]);
      assert.equal(entries[2].dataNull, true);

      assert.equal(entries[3].status, 401);
      assert.equal(entries[3].requestId, "req-consent-401");
      assert.deepEqual(entries[3].graphqlErrors, [{ message: "unauthorized" }]);
      assert.equal(entries[3].dataNull, true);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe("report generation and conformance fixture matching", () => {
  it("matches real conformance/fixtures and correlates server log errors into Markdown", () => {
    const fixtures = loadConformanceFixtures(FIXTURES_DIR);
    assert.ok(fixtures.length > 0, "expected real conformance fixtures to be loaded");

    const exactMatches = matchConformanceFixtures("PredictiveSearch", null, fixtures);
    assert.ok(exactMatches.length > 0);
    assert.ok(exactMatches.every((file) => file.startsWith("PredictiveSearch--")));

    const rootFieldMatches = matchConformanceFixtures(
      "CustomCartQueryName",
      "query CustomCartQueryName($id: ID!) { cart(id: $id) { id } }",
      fixtures,
    );
    assert.ok(rootFieldMatches.length > 0);
    assert.ok(rootFieldMatches.some((file) => file.startsWith("Cart--")));

    const archwayLogText = [
      JSON.stringify({ time: "2026-12-11T16:00:00.000Z", level: "info", event: "http.request", requestId: "req-1", method: "POST", path: "/api/2026-10/graphql.json", status: 200 }),
      JSON.stringify({ time: "2026-12-11T16:00:01.000Z", level: "error", event: "graphql.error", requestId: "req-2", path: "cartLinesAdd", error: { message: "Variant not found" } }),
      JSON.stringify({ time: "2026-12-11T16:00:02.000Z", level: "info", event: "http.request", requestId: "req-3", method: "GET", path: "/missing", status: 404 }),
    ].join("\n");

    const parsedLogs = parseArchwayServerLog(archwayLogText);
    assert.equal(parsedLogs.length, 2);
    assert.equal(parsedLogs[0].requestId, "req-2");
    assert.equal(parsedLogs[0].message, "Variant not found");
    assert.equal(parsedLogs[1].status, 404);

    const playwrightReport = {
      suites: [
        {
          title: "hydrogen.spec.mjs",
          specs: [
            {
              title: "step 1: home",
              ok: true,
              tests: [{ results: [{ status: "passed", duration: 420 }] }],
            },
            {
              title: "step 4: add to cart",
              ok: false,
              tests: [
                {
                  results: [
                    {
                      status: "failed",
                      duration: 1200,
                      error: { message: "Timed out waiting for cart line" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const parsedSteps = parsePlaywrightJsonReport(playwrightReport);
    assert.equal(parsedSteps.length, 2);
    assert.equal(parsedSteps[0].status, "passed");
    assert.equal(parsedSteps[1].status, "failed");
    assert.equal(parsedSteps[1].error, "Timed out waiting for cart line");

    const traceEntries: GraphqlTraceEntry[] = [
      {
        seq: 1,
        time: "2026-12-11T16:00:00.000Z",
        step: "step 1: home",
        method: "POST",
        path: "/api/2026-10/graphql.json",
        status: 200,
        durationMs: 12.3,
        requestId: "req-1",
        operationName: "PredictiveSearch",
        operationKind: "query",
        query: "query PredictiveSearch($term: String!) { predictiveSearch(query: $term) { products { id } } }",
        variables: { term: "shirt" },
        graphqlErrors: [],
        dataNull: false,
        responseBytes: 512,
      },
      {
        seq: 2,
        time: "2026-12-11T16:00:01.000Z",
        step: "step 4: add to cart",
        method: "POST",
        path: "/api/2026-10/graphql.json",
        status: 200,
        durationMs: 28.4,
        requestId: "req-2",
        operationName: "CartLinesAdd",
        operationKind: "mutation",
        query: "mutation CartLinesAdd($cartId: ID!) { cartLinesAdd(cartId: $cartId, lines: []) { cart { id } } }",
        variables: { cartId: "gid://shopify/Cart/1" },
        graphqlErrors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        dataNull: true,
        responseBytes: 128,
      },
      {
        seq: 3,
        time: "2026-12-11T16:00:02.000Z",
        step: "step 4: add to cart",
        method: "GET",
        path: "/missing",
        status: 404,
        durationMs: 3.1,
        requestId: "req-3",
        operationName: null,
        operationKind: "unknown",
        query: null,
        variables: null,
        graphqlErrors: [],
        dataNull: false,
        responseBytes: 24,
      },
    ];

    const report = buildVerificationReport({
      hydrogen: {
        ref: "main",
        commitSha: "abcdef1234567890",
        templatePath: "templates/react-router",
        unmodified: true,
        apiVersion: "2026-10",
      },
      archway: {
        url: "http://127.0.0.1:14318",
        apiVersion: "2026-10",
        managed: true,
      },
      traceEntries,
      playwrightReport,
      archwayLogText,
      fixturesDir: FIXTURES_DIR,
    });

    assert.equal(report.passed, false);
    assert.equal(report.failingOperations.length, 1);
    assert.equal(report.failingOperations[0].operationName, "CartLinesAdd");
    assert.ok(report.failingOperations[0].matchedFixtures.some((f) => f.startsWith("CartLinesAdd--")));
    assert.equal(report.failingOperations[0].serverLogs.length, 1);
    assert.equal(report.failingOperations[0].serverLogs[0].message, "Variant not found");
    assert.equal(report.nonGraphqlErrors.length, 1);

    const md = formatReportMarkdown(report);
    assert.ok(md.includes("abcdef1234567890"));
    assert.ok(md.includes("templates/react-router"));
    assert.ok(md.includes("step 1: home"));
    assert.ok(md.includes("CartLinesAdd"));
    assert.ok(md.includes("Variant not found"));
    assert.ok(md.includes("conformance/fixtures/CartLinesAdd--"));
    assert.ok(md.includes("## Non-GraphQL HTTP Errors"));
  });
});
