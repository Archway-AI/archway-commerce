import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { getOperationAST, Kind, parse, validate } from "graphql";
import { customerAccountResolvers, loadCustomerAccountSchema } from "../../../../src/customer/graphql.ts";
import { API_VERSION } from "../../../../src/http/api-version.ts";
import { loadStorefrontSchema, storefrontResolvers } from "../../../../src/schema.ts";
import { buildPlan, CUSTOMER_ACCOUNT_QUERIES, ROUTES, STOREFRONT_QUERIES } from "./mapper.ts";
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
    const files = Object.fromEntries(scaffoldFiles(plan).map((f) => [f.path, f.content]));
    assert.doesNotMatch(files["lib/queries.ts"]!, /customerAccessToken/);
    assert.doesNotMatch(files["THEME_MIGRATION.md"]!, deadStorefrontOps);
    assert.match(files["THEME_MIGRATION.md"]!, /Customer Account API/);
  });
});
