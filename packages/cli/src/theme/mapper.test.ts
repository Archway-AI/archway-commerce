import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { getOperationAST, Kind, parse, validate } from "graphql";
import { customerAccountResolvers, loadCustomerAccountSchema } from "../../../../src/customer/graphql.ts";
import { API_VERSION } from "../../../../src/http/api-version.ts";
import { loadStorefrontSchema, storefrontResolvers } from "../../../../src/schema.ts";
import { buildPlan, CUSTOMER_ACCOUNT_QUERIES, ROUTES, STOREFRONT_QUERIES, TARGETS } from "./mapper.ts";
import { scaffoldFiles } from "./scaffold.ts";
import type { ThemeScan } from "./scanner.ts";

describe("theme mapper queries and customer account routes", () => {
  test("every query in STOREFRONT_QUERIES validates against the Storefront schema and hits only implemented root resolvers", () => {
    const schema = loadStorefrontSchema();
    const implementedQueries = new Set(Object.keys(storefrontResolvers().QueryRoot ?? {}));

    assert.equal("CustomerPage" in STOREFRONT_QUERIES, false, "dead Storefront customer() query must not be generated");
    for (const [name, source] of Object.entries(STOREFRONT_QUERIES)) {
      const doc = parse(source);
      assert.deepEqual(validate(schema, doc).map((e) => e.message), [], name);
      const op = getOperationAST(doc);
      assert.equal(op?.operation, "query", name);
      for (const sel of op.selectionSet.selections) {
        if (sel.kind === Kind.FIELD) {
          assert.ok(implementedQueries.has(sel.name.value), `${name} selects unimplemented Storefront root field ${sel.name.value}`);
        }
      }
    }
  });

  test("every query in CUSTOMER_ACCOUNT_QUERIES validates against the Customer Account schema and hits only implemented root resolvers", () => {
    const schema = loadCustomerAccountSchema();
    const implementedQueries = new Set(Object.keys(customerAccountResolvers.QueryRoot ?? {}));

    assert.ok(Object.keys(CUSTOMER_ACCOUNT_QUERIES).length > 0);
    for (const [name, source] of Object.entries(CUSTOMER_ACCOUNT_QUERIES)) {
      const doc = parse(source);
      assert.deepEqual(validate(schema, doc).map((e) => e.message), [], name);
      const op = getOperationAST(doc);
      assert.equal(op?.operation, "query", name);
      for (const sel of op.selectionSet.selections) {
        if (sel.kind === Kind.FIELD) {
          assert.ok(implementedQueries.has(sel.name.value), `${name} selects unimplemented Customer Account root field ${sel.name.value}`);
        }
      }
    }
  });

  test("customer templates target the Customer Account API (OIDC + PKCE) instead of dead Storefront customer mutations", () => {
    const deadStorefrontOps = /\b(?:customerAccessToken|customerCreate|customerActivate|customerReset)\b/;
    const customerTemplates = [
      "customers/account",
      "customers/activate_account",
      "customers/addresses",
      "customers/login",
      "customers/order",
      "customers/register",
      "customers/reset_password",
    ] as const;

    for (const tpl of customerTemplates) {
      const spec = ROUTES[tpl];
      assert.ok(spec, tpl);
      assert.equal(spec.query, null, `${tpl} must not bind a Storefront API query`);
      assert.deepEqual(spec.variables, {}, `${tpl} must not bind Storefront session variables`);
      assert.ok(spec.note && spec.note.includes("Customer Account API"), `${tpl} note should name the Customer Account API`);
      assert.doesNotMatch(spec.note, deadStorefrontOps, `${tpl} note must not recommend unsupported Storefront mutations`);
    }

    assert.equal(ROUTES["customers/account"]!.customerAccountQuery, "CustomerAccountPage");
    assert.equal(ROUTES["customers/addresses"]!.customerAccountQuery, "CustomerAddressesPage");
    assert.equal(ROUTES["customers/order"]!.customerAccountQuery, "CustomerOrderPage");
    assert.match(ROUTES["customers/account"]!.note!, new RegExp(`/:shopId/account/customer/api/${API_VERSION}/graphql`));
    assert.match(ROUTES["customers/account"]!.note!, /OIDC \+ PKCE/);
    assert.match(ROUTES["customers/account"]!.note!, /\bcustomerUpdate\b/);
    assert.match(ROUTES["customers/addresses"]!.note!, /customerAddressCreate.*customerAddressUpdate.*customerAddressDelete/);
    assert.match(ROUTES["customers/login"]!.note!, /OIDC \+ PKCE/);

    const scan: ThemeScan = {
      files: [
        { dir: "layout", path: "layout/theme.liquid", text: "{{ content_for_layout }}" },
        ...customerTemplates.map((tpl) => ({
          dir: "templates" as const,
          path: `templates/${tpl}.liquid`,
          text: "<div>{{ customer.email }}</div>",
        })),
      ],
      diagnostics: [],
    };
    const plan = buildPlan(scan, { target: "nextjs" });
    assert.deepEqual(plan.queries, {}, "no dead Storefront customer query should be emitted");
    assert.deepEqual(plan.customerAccountQueries, CUSTOMER_ACCOUNT_QUERIES, "used Customer Account queries must be wired into the plan");
    const files = Object.fromEntries(scaffoldFiles(plan).map((f) => [f.path, f.content]));
    const parsedPlan = JSON.parse(files["theme-migration-plan.json"]!);
    assert.deepEqual(parsedPlan.customerAccountQueries, CUSTOMER_ACCOUNT_QUERIES);
    assert.doesNotMatch(files["lib/queries.ts"]!, /customerAccessToken/);
    for (const [name, query] of Object.entries(CUSTOMER_ACCOUNT_QUERIES)) {
      assert.ok(files["lib/queries.ts"]!.includes(`export const ${name} =`), `lib/queries.ts should export ${name}`);
      assert.ok(files["THEME_MIGRATION.md"]!.includes(`### ${name}`), `THEME_MIGRATION.md should document ${name}`);
      assert.ok(files["THEME_MIGRATION.md"]!.includes(query), `THEME_MIGRATION.md should include ${name} query body`);
    }
    assert.match(files["THEME_MIGRATION.md"]!, /## Customer Account queries/);
    assert.doesNotMatch(files["THEME_MIGRATION.md"]!, deadStorefrontOps);
    assert.match(files["THEME_MIGRATION.md"]!, /Customer Account API/);
    assert.doesNotMatch(files["app/account/page.tsx"]!, /\bstorefrontQuery\b/);
    assert.match(files["app/account/page.tsx"]!, /CustomerAccountPage.*Customer Account API/);

    const storefrontOnly = buildPlan({
      files: [
        { dir: "layout", path: "layout/theme.liquid", text: "{{ content_for_layout }}" },
        { dir: "templates", path: "templates/index.liquid", text: "<h1>Home</h1>" },
      ],
      diagnostics: [],
    }, { target: "nextjs" });
    assert.deepEqual(storefrontOnly.customerAccountQueries, {});
    const storefrontFiles = Object.fromEntries(scaffoldFiles(storefrontOnly).map((f) => [f.path, f.content]));
    assert.doesNotMatch(storefrontFiles["lib/queries.ts"]!, /CustomerAccountPage/);
    assert.doesNotMatch(storefrontFiles["THEME_MIGRATION.md"]!, /## Customer Account queries/);
  });

  test("astro target maps every route to src/pages/*.astro and wires Customer Account queries", () => {
    assert.ok(TARGETS.includes("astro"), "TARGETS must include astro");
    for (const [template, spec] of Object.entries(ROUTES)) {
      assert.match(spec.astro, /^src\/pages\/.+\.astro$/, `${template} must map to an Astro page under src/pages/`);
    }

    const scan: ThemeScan = {
      files: [
        { dir: "layout", path: "layout/theme.liquid", text: "{{ content_for_layout }}" },
        { dir: "templates", path: "templates/index.liquid", text: "<h1>Home</h1>" },
        { dir: "templates", path: "templates/customers/account.liquid", text: "<div>{{ customer.email }}</div>" },
        { dir: "templates", path: "templates/customers/addresses.liquid", text: "<div>{{ customer.addresses }}</div>" },
        { dir: "templates", path: "templates/customers/order.liquid", text: "<div>{{ order.name }}</div>" },
      ],
      diagnostics: [],
    };

    const plan = buildPlan(scan, { target: "astro" });
    assert.equal(plan.target, "astro");
    assert.deepEqual(plan.customerAccountQueries, CUSTOMER_ACCOUNT_QUERIES);
    assert.equal(plan.routes.find((r) => r.template === "index")!.file, "src/pages/index.astro");
    assert.equal(plan.routes.find((r) => r.template === "customers/account")!.file, "src/pages/account/index.astro");
    assert.equal(plan.routes.find((r) => r.template === "customers/addresses")!.file, "src/pages/account/addresses.astro");
    assert.equal(plan.routes.find((r) => r.template === "customers/order")!.file, "src/pages/account/orders/[id].astro");

    const files = Object.fromEntries(scaffoldFiles(plan).map((f) => [f.path, f.content]));
    assert.ok(files["astro.config.mjs"]);
    assert.ok(files["package.json"]);
    assert.ok(files["tsconfig.json"]);
    assert.ok(files["src/styles/tokens.css"]);
    assert.ok(files["src/lib/storefront.ts"]);
    assert.ok(files["src/lib/queries.ts"]);
    assert.ok(files["src/layouts/Layout.astro"]);
    for (const [name, query] of Object.entries(CUSTOMER_ACCOUNT_QUERIES)) {
      assert.ok(files["src/lib/queries.ts"]!.includes(`export const ${name} =`), `src/lib/queries.ts should export ${name}`);
      assert.ok(files["THEME_MIGRATION.md"]!.includes(query), `THEME_MIGRATION.md should include ${name}`);
    }
    assert.doesNotMatch(files["src/pages/account/index.astro"]!, /\bstorefrontQuery\b/);
    assert.match(files["src/pages/account/index.astro"]!, /CustomerAccountPage.*Customer Account API/);
    assert.match(files["src/pages/index.astro"]!, /storefrontQuery\(IndexPage, \{\}\)/);
  });
});
