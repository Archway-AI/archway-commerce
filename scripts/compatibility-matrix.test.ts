import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { graphql } from "graphql";
import { adminGraphqlSchema } from "../src/admin-graphql/schema.ts";
import { savedSearches } from "../src/db/schema.ts";
import {
  CATEGORIES,
  buildCompatibilityMatrix,
  createSavedSearchProbeDb,
  makeAdminProbeCtx,
  probeAdminEnumArgumentRefusals,
  probeAdminSavedSearchArguments,
} from "./generate-compatibility-matrix.ts";
import type { Matrix } from "./generate-compatibility-matrix.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("compatibility matrix", () => {
  let matrix: Matrix;
  before(async () => {
    matrix = await buildCompatibilityMatrix();
  });

  it("matches the committed document", () => {
    assert.equal(readFileSync(join(root, "docs/compatibility-matrix.md"), "utf8"), matrix.markdown);
  });

  it("is deterministic", async () => {
    assert.equal((await buildCompatibilityMatrix()).markdown, matrix.markdown);
  });

  it("passes --check on the committed document", () => {
    const run = spawnSync(process.execPath, ["scripts/generate-compatibility-matrix.ts", "--check"], { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  });

  it("counts every SDL root field exactly once", () => {
    for (const [surface, total] of Object.entries(matrix.sdlCounts)) {
      const own = matrix.fields.filter((f) => f.surface === surface);
      assert.equal(own.length, total, surface);
      assert.equal(new Set(own.map((f) => `${f.kind}.${f.name}`)).size, total, `${surface} has a duplicated root field`);
      const summed = CATEGORIES.reduce((n, c) => n + matrix.counts[surface as keyof typeof matrix.counts][c], 0);
      assert.equal(summed, total, `${surface} category counts do not sum to the SDL total`);
    }
  });

  it("refuses every unresolved Storefront root and never reports one as implemented", () => {
    const refused = ["customerAccessTokenCreate", "shopPayPaymentRequestSessionCreate", "shopPayPaymentRequestSessionSubmit"];
    for (const name of [...refused, "cartPaymentRequestSessionCreate"]) {
      const field = matrix.fields.find((f) => f.surface === "Storefront" && f.name === name);
      if (!field && name === "cartPaymentRequestSessionCreate") continue;
      assert.equal(field?.category, "explicitly_refused", name);
    }
    const storefront = matrix.fields.filter((f) => f.surface === "Storefront");
    assert.ok(storefront.filter((f) => f.category === "explicitly_refused").length >= refused.length);
    assert.equal(storefront.filter((f) => f.category === "schema_only").length, 0);
    for (const f of storefront.filter((x) => x.detail.startsWith("UNSUPPORTED_OPERATION"))) assert.equal(f.category, "explicitly_refused", f.name);
  });

  it("classifies password sign-in roots as refused", () => {
    for (const name of ["customerAccessTokenCreate", "customerRecover", "customerReset", "customerActivate"]) {
      assert.equal(matrix.fields.find((f) => f.surface === "Storefront" && f.name === name)?.category, "explicitly_refused", name);
    }
  });

  it("marks fenced workflow roots as conditionally supported", () => {
    const category = (surface: string, name: string) => matrix.fields.find((f) => f.surface === surface && f.name === name)?.category;
    assert.equal(category("Admin GraphQL", "returnProcess"), "conditionally_supported");
    assert.equal(category("Admin GraphQL", "refundCreate"), "conditionally_supported");
    assert.equal(category("Storefront", "cartSubmitForCompletion"), "conditionally_supported");
    assert.equal(category("Customer Account", "orderRequestReturn"), "conditionally_supported");
  });

  it("classifies operations with argument-level rejections as conditionally_supported and names the rejected argument", () => {
    const fieldOf = (surface: string, name: string) => matrix.fields.find((f) => f.surface === surface && f.name === name);
    const hold = fieldOf("Admin GraphQL", "fulfillmentOrderHold");
    assert.equal(hold?.category, "conditionally_supported");
    assert.match(hold?.detail ?? "", /notifyMerchant/);

    const refund = fieldOf("Admin GraphQL", "refundCreate");
    assert.equal(refund?.category, "conditionally_supported");
    assert.match(refund?.detail ?? "", /processedAt/);
    assert.match(refund?.detail ?? "", /refundMethods/);

    const decline = fieldOf("Admin GraphQL", "returnDeclineRequest");
    assert.equal(decline?.category, "conditionally_supported");
    assert.match(decline?.detail ?? "", /notifyCustomer/);

    const productCreate = fieldOf("Admin GraphQL", "productCreate");
    assert.equal(productCreate?.category, "conditionally_supported");
    assert.match(productCreate?.detail ?? "", /giftCard/);

    const cartCreate = fieldOf("Storefront", "cartCreate");
    assert.equal(cartCreate?.category, "conditionally_supported");
    assert.match(cartCreate?.detail ?? "", /sourceName/);

    const productVariants = fieldOf("Admin GraphQL", "productVariants");
    assert.equal(productVariants?.category, "conditionally_supported");
    assert.match(productVariants?.detail ?? "", /CREATED_AT/);

    const translatableResources = fieldOf("Admin GraphQL", "translatableResources");
    assert.equal(translatableResources?.category, "conditionally_supported");
    assert.match(translatableResources?.detail ?? "", /BLOG/);

    for (const root of [
      "productVariantsCount",
      "metafieldDefinitions",
      "savedSearchCreate",
      "customerSegmentMembers",
      "subscriptionBillingCycleBulkCharge",
      "inventoryShipmentMarkInTransit",
      "fulfillmentCreate",
      "tagsAdd",
      "tagsRemove",
      "discountCodeFreeShippingCreate",
    ]) {
      assert.equal(fieldOf("Admin GraphQL", root)?.category, "conditionally_supported", root);
    }
  });

  it("matches runtime Admin GraphQL enum argument refusals for productVariants(sortKey: CREATED_AT) and translatableResources(resourceType: BLOG)", async () => {
    const findings = await probeAdminEnumArgumentRefusals();
    const byRoot = new Map(findings.map((f) => [f.root, f]));

    const pvFinding = byRoot.get("productVariants");
    assert.ok(pvFinding, "enum probe must detect productVariants sortKey refusals");
    assert.equal(pvFinding.arg, "sortKey");
    assert.ok(pvFinding.refusedValues.includes("CREATED_AT"), `expected CREATED_AT in ${pvFinding.refusedValues.join(", ")}`);

    const trFinding = byRoot.get("translatableResources");
    assert.ok(trFinding, "enum probe must detect translatableResources resourceType refusals");
    assert.equal(trFinding.arg, "resourceType");
    assert.ok(trFinding.refusedValues.includes("BLOG"), `expected BLOG in ${trFinding.refusedValues.join(", ")}`);

    for (const finding of findings) {
      const entry = matrix.fields.find((f) => f.surface === "Admin GraphQL" && f.name === finding.root);
      assert.equal(entry?.category, "conditionally_supported", `runtime-refused root ${finding.root} must be conditionally_supported`);
    }

    const schema = await adminGraphqlSchema();
    const sentinelDb: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") return (_resolve: unknown, reject: (err: unknown) => void) => reject(new Error("SENTINEL_DB"));
        return sentinelDb;
      },
      apply() {
        return sentinelDb;
      },
    });
    const ctx = () => ({
      db: sentinelDb,
      orgId: "00000000-0000-4000-8000-000000000001",
      credential: {
        sharedToken: false,
        scopes: [],
        actor: { id: "test", kind: "person", display: "Test", role: "owner", orgId: "00000000-0000-4000-8000-000000000001" },
      },
      canReadPii: true,
      memo: new Map(),
      governanceEvents: [],
      runtime: {},
      hono: { req: { header: () => undefined } },
    });

    const variantsRes = await graphql({
      schema,
      source: "query { productVariants(first: 1, sortKey: CREATED_AT) { nodes { id } } }",
      contextValue: ctx(),
    });
    assert.equal(variantsRes.errors?.length, 1);
    assert.equal(variantsRes.errors?.[0]?.extensions?.code, "BAD_USER_INPUT");
    assert.match(variantsRes.errors?.[0]?.message ?? "", /Unsupported variant sort key: CREATED_AT/);

    const translationsRes = await graphql({
      schema,
      source: "query { translatableResources(first: 1, resourceType: BLOG) { nodes { resourceId } } }",
      contextValue: ctx(),
    });
    assert.equal(translationsRes.errors?.length, 1);
    assert.equal(translationsRes.errors?.[0]?.extensions?.code, "BAD_USER_INPUT");
    assert.match(translationsRes.errors?.[0]?.message ?? "", /Translations for BLOG are unavailable/);
  });

  it("expands savedSearchId through the assembled Admin GraphQL schema wrapper instead of reporting false restrictions", async () => {
    const probed = await probeAdminSavedSearchArguments();
    const acceptedByRoot = new Map(probed.accepted.map((a) => [a.root, a.resourceType]));
    const refusedRoots = probed.refused.map((r) => r.root).sort();

    assert.deepEqual(refusedRoots, [
      "abandonedCheckouts",
      "abandonedCheckoutsCount",
      "giftCards",
      "giftCardsCount",
    ]);

    const expectedAccepted: Record<string, string> = {
      discountNodes: "PRICE_RULE",
      discountNodesCount: "PRICE_RULE",
      inventoryTransfers: "INVENTORY_TRANSFER",
      draftOrders: "DRAFT_ORDER",
      draftOrdersCount: "DRAFT_ORDER",
      pages: "PAGE",
      productsCount: "PRODUCT",
      ordersCount: "ORDER",
      urlRedirects: "URL_REDIRECT",
      urlRedirectsCount: "URL_REDIRECT",
    };
    for (const [rootName, expectedResource] of Object.entries(expectedAccepted)) {
      assert.equal(acceptedByRoot.get(rootName), expectedResource, `${rootName} must expand savedSearchId as ${expectedResource}`);
      const entry = matrix.fields.find((f) => f.surface === "Admin GraphQL" && f.name === rootName);
      assert.ok(entry, `matrix entry missing for ${rootName}`);
      assert.doesNotMatch(entry.detail, /\bsavedSearchId\b/, `${rootName} must not falsely claim savedSearchId refusal`);
    }

    const fieldOf = (name: string) => matrix.fields.find((f) => f.surface === "Admin GraphQL" && f.name === name);
    assert.equal(fieldOf("discountNodes")?.category, "conditionally_supported");
    assert.match(fieldOf("discountNodes")?.detail ?? "", /RELEVANCE/);
    assert.equal(fieldOf("discountNodesCount")?.category, "implemented");
    assert.equal(fieldOf("inventoryTransfers")?.category, "conditionally_supported");
    assert.match(fieldOf("inventoryTransfers")?.detail ?? "", /SOURCE_NAME/);
    assert.equal(fieldOf("draftOrders")?.category, "conditionally_supported");
    assert.equal(fieldOf("draftOrdersCount")?.category, "implemented");
    assert.equal(fieldOf("pages")?.category, "implemented");
    assert.equal(fieldOf("productsCount")?.category, "implemented");
    assert.equal(fieldOf("ordersCount")?.category, "implemented");
    assert.equal(fieldOf("customersCount")?.category, "implemented");
    assert.equal(fieldOf("urlRedirects")?.category, "conditionally_supported");
    assert.equal(fieldOf("urlRedirectsCount")?.category, "implemented");
    for (const refusedRoot of refusedRoots) {
      const entry = fieldOf(refusedRoot);
      assert.equal(entry?.category, "conditionally_supported", refusedRoot);
      assert.match(entry?.detail ?? "", /\bsavedSearchId\b/, refusedRoot);
    }

    const schema = await adminGraphqlSchema();
    const runWithSavedSearch = async (source: string, resourceType: string) => {
      const probe = createSavedSearchProbeDb(savedSearches, resourceType);
      const res = await graphql({
        schema,
        source,
        contextValue: makeAdminProbeCtx(probe.db),
      });
      return {
        res,
        savedSearchLookups: probe.getSavedSearchLookups(),
        innerDbQueries: probe.getInnerDbQueries(),
      };
    };

    const acceptedQueries: [string, string, string][] = [
      ["discountNodes", 'query { discountNodes(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }', "PRICE_RULE"],
      ["discountNodesCount", 'query { discountNodesCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }', "PRICE_RULE"],
      ["inventoryTransfers", 'query { inventoryTransfers(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }', "INVENTORY_TRANSFER"],
      ["draftOrders", 'query { draftOrders(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }', "DRAFT_ORDER"],
      ["draftOrdersCount", 'query { draftOrdersCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }', "DRAFT_ORDER"],
      ["pages", 'query { pages(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }', "PAGE"],
      ["productsCount", 'query { productsCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }', "PRODUCT"],
      ["ordersCount", 'query { ordersCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }', "ORDER"],
      ["urlRedirects", 'query { urlRedirects(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }', "URL_REDIRECT"],
      ["urlRedirectsCount", 'query { urlRedirectsCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }', "URL_REDIRECT"],
    ];
    for (const [label, source, resourceType] of acceptedQueries) {
      const { res, savedSearchLookups, innerDbQueries } = await runWithSavedSearch(source, resourceType);
      assert.equal(savedSearchLookups, 1, `${label} must look up the saved search through expandSavedQuery`);
      assert.ok(innerDbQueries >= 1, `${label} must reach the inner resolver query after savedSearchId expansion`);
      assert.equal(res.errors?.length, 1, `${label} should hit only the sentinel DB`);
      assert.equal(res.errors?.[0]?.message, "SENTINEL_DB", `${label} must not fail argument validation: ${res.errors?.[0]?.message}`);
      assert.equal(res.errors?.[0]?.extensions?.code, undefined, `${label} must not return BAD_USER_INPUT`);
    }

    const rejectedSavedSearchQueries: [string, string][] = [
      ["abandonedCheckouts", 'query { abandonedCheckouts(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }'],
      ["abandonedCheckoutsCount", 'query { abandonedCheckoutsCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }'],
      ["giftCards", 'query { giftCards(first: 1, savedSearchId: "gid://shopify/SavedSearch/1") { nodes { id } } }'],
      ["giftCardsCount", 'query { giftCardsCount(savedSearchId: "gid://shopify/SavedSearch/1") { count } }'],
    ];
    for (const [label, source] of rejectedSavedSearchQueries) {
      const { res, savedSearchLookups } = await runWithSavedSearch(source, "ORDER");
      assert.equal(savedSearchLookups, 0, `${label} must fail before saved search lookup`);
      assert.equal(res.errors?.length, 1, label);
      assert.equal(res.errors?.[0]?.extensions?.code, "BAD_USER_INPUT", label);
      assert.match(res.errors?.[0]?.message ?? "", /Saved searches are unavailable for this resource/, label);
    }

    const discountRelevance = await runWithSavedSearch("query { discountNodes(first: 1, sortKey: RELEVANCE) { nodes { id } } }", "PRICE_RULE");
    assert.equal(discountRelevance.res.errors?.[0]?.extensions?.code, "BAD_USER_INPUT");
    assert.match(discountRelevance.res.errors?.[0]?.message ?? "", /Unsupported discount sort key/);

    const transferSource = await runWithSavedSearch("query { inventoryTransfers(first: 1, sortKey: SOURCE_NAME) { nodes { id } } }", "INVENTORY_TRANSFER");
    assert.equal(transferSource.res.errors?.[0]?.extensions?.code, "BAD_USER_INPUT");
    assert.match(transferSource.res.errors?.[0]?.message ?? "", /Transfer sources are unavailable/);
  });

  it("lists the API version aliases", () => {
    for (const version of ["2026-01", "2026-04", "2026-07", "2026-10"]) {
      assert.match(matrix.markdown, new RegExp(`\\| \`${version}\` \\| \`2026-10\` \\|`));
    }
  });

  it("documents the operational limits", () => {
    for (const row of [
      "Exchanges refused",
      "Item refunds and returns refused after an edit",
      "Multi-payment return limit",
      "returnProcess exchange and shipping-refund limits",
      "Paid Storefront cart completion goes through checkout",
      "Customer passwords do not migrate",
      "Subscription payment token migration limits",
    ]) {
      assert.ok(matrix.markdown.includes(`| ${row} |`), row);
    }
  });

  it("carries no timestamps or revisions", () => {
    assert.doesNotMatch(matrix.markdown, /\b[0-9a-f]{40}\b|T\d\d:\d\d:\d\d/);
  });
});
