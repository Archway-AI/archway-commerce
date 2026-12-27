// Compare local root handlers before permission, cost and concurrency wrappers are installed.
// Those wrappers can assign a resolver even to a field with no implementation.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildClientSchema, valueFromASTUntyped, type GraphQLField, type GraphQLSchema } from "graphql";
import { operationScope, type Surface } from "./shopify-scope.ts";
import { nestedGap } from "./shopify-nested.ts";
import { adminMutationResolvers, adminQueryResolvers, loadAdminGraphqlSchema } from "../src/admin-graphql/schema.ts";
import { customerAccountResolvers, loadCustomerAccountSchema } from "../src/customer/graphql.ts";
import { loadStorefrontSchema, storefrontResolvers } from "../src/schema.ts";

function signature(field: GraphQLField) {
  const args = field.args.filter((arg) => arg.deprecationReason == null).map((arg) => {
    const value = arg.default?.literal ? valueFromASTUntyped(arg.default.literal) : arg.default?.value;
    return [arg.name, String(arg.type), arg.default != null, value];
  });
  args.sort(([a], [b]) => String(a).localeCompare(String(b)));
  return JSON.stringify([String(field.type), args]);
}

type Registry = Record<string, Record<string, unknown>>;

function compare(api: Surface, path: string, schema: GraphQLSchema, resolvers: Registry) {
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  const upstream = buildClientSchema(snapshot.data ?? snapshot, { assumeValid: true });
  const scope: Record<"deprecated" | ReturnType<typeof operationScope>, string[]> = {
    deprecated: [], legacy: [], provider: [], candidate: [],
  };
  const gaps: { operation: string; path: string; reason: string }[] = [];
  const matched: string[] = [], changed: string[] = [], missing: string[] = [], outsideTarget: string[] = [];
  for (const operation of ["query", "mutation"] as const) {
    const reference = upstream.getRootType(operation);
    const local = schema.getRootType(operation);
    if (!reference || !local) throw new Error(`Expected a ${operation} root in both schemas`);
    const handlers = resolvers[local.name] ?? {};
    const fields = local.getFields();
    const all = Object.values(reference.getFields());
    const active = all.filter((field) => field.deprecationReason == null);
    for (const field of all) {
      const name = `${operation}.${field.name}`;
      const group = field.deprecationReason == null ? operationScope(api, name) : "deprecated";
      scope[group].push(name);
    }
    const names = new Set(active.map((field) => field.name));
    for (const name of Object.keys(handlers)) {
      if (!fields[name]) throw new Error(`Missing schema field for ${local.name}.${name}`);
      if (!names.has(name)) outsideTarget.push(`${operation}.${name}`);
    }
    for (const field of active) {
      const name = `${operation}.${field.name}`;
      const actual = fields[field.name];
      if (!actual || typeof handlers[field.name] !== "function") missing.push(name);
      else if (signature(actual) !== signature(field)) changed.push(name);
      else {
        matched.push(name);
        if (values.nested) {
          const gap = nestedGap(upstream, schema, field);
          if (gap) gaps.push({ operation: name, ...gap });
        }
      }
    }
  }
  return {
    counts: { active: matched.length + changed.length + missing.length, matched: matched.length, changed: changed.length, missing: missing.length },
    matched, changed, missing, outsideTarget, scope,
    nested: values.nested ? {
      staticOnly: true,
      counts: { checked: matched.length, clear: matched.length - gaps.length, affected: gaps.length },
      gaps,
    } : undefined,
  };
}

const { values } = parseArgs({
  options: { nested: { type: "boolean" }, admin: { type: "string" }, storefront: { type: "string" }, customer: { type: "string" } },
});
if (!values.admin && !values.storefront && !values.customer) {
  throw new Error("Provide a Shopify introspection JSON file with --admin, --storefront or --customer.");
}
const results = {
  admin: values.admin && compare("admin", values.admin, loadAdminGraphqlSchema(), { QueryRoot: adminQueryResolvers, Mutation: adminMutationResolvers }),
  storefront: values.storefront && compare("storefront", values.storefront, loadStorefrontSchema(), storefrontResolvers()),
  customer: values.customer && compare("customer", values.customer, loadCustomerAccountSchema(), customerAccountResolvers),
};
console.log(JSON.stringify(results, null, 2));
