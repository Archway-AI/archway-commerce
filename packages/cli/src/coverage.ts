import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertValidSchema, buildClientSchema, buildSchema, getLocation, getNamedType, isCompositeType, Kind, validate, visit } from "graphql";
import type { FragmentDefinitionNode, GraphQLCompositeType, GraphQLSchema, IntrospectionQuery, OperationDefinitionNode, SelectionSetNode } from "graphql";
import { EVENT_CATALOGUE, topicFrom } from "../../../src/events/catalogue.ts";
import type { AppScan } from "./scan.ts";

export const defaultSchemaPath = fileURLToPath(new URL("../../../src/admin-graphql/schema.graphql", import.meta.url));
const documentedCoverage = "docs/parity/merchant-gaps.md (Admin GraphQL API missing)";

const scopeAlternatives = new Map([
  ["read_products", "GET /products"],
  ["write_products", "Governed writes under /products and /collections"],
  ["read_orders", "GET /orders"],
  ["read_all_orders", "GET /orders with date filters"],
  ["write_orders", "Governed writes under /orders"],
  ["read_draft_orders", "GET /draft-orders"],
  ["write_draft_orders", "Governed writes under /draft-orders"],
  ["read_customers", "GET /customers"],
  ["write_customers", "Governed writes under /customers"],
  ["read_inventory", "GET /inventory"],
  ["write_inventory", "Governed writes under /inventory"],
  ["read_discounts", "GET /discounts"],
  ["write_discounts", "Governed writes under /discounts"],
]);

export function loadAdminSchema(path?: string): { schema?: GraphQLSchema; source: string } {
  const file = path ?? defaultSchemaPath;
  if (!path && !existsSync(file)) return { source: documentedCoverage };
  try {
    const text = readFileSync(file, "utf8");
    const schema = text.trimStart().startsWith("{")
      ? (() => {
          const json = JSON.parse(text) as IntrospectionQuery | { data: IntrospectionQuery };
          return buildClientSchema("data" in json ? json.data : json);
        })()
      : buildSchema(text);
    assertValidSchema(schema);
    return { schema, source: path ?? "src/admin-graphql/schema.graphql" };
  } catch {
    throw new Error("Could not load the Admin GraphQL schema");
  }
}

type Fragments = Map<string, FragmentDefinitionNode>;
type OperationCoverage = { name: string; source: string; unsupportedFields: string[]; supported: boolean; detail: string };

function operationFragments(operation: OperationDefinitionNode, resolve: (name: string) => FragmentDefinitionNode | undefined): Fragments {
  const fragments: Fragments = new Map();
  function collect(node: OperationDefinitionNode | FragmentDefinitionNode) {
    visit(node, {
      FragmentSpread({ name }) {
        if (fragments.has(name.value)) return;
        const fragment = resolve(name.value);
        if (!fragment) return;
        fragments.set(name.value, fragment);
        collect(fragment);
      },
    });
  }
  collect(operation);
  return fragments;
}

function unsupportedFields(operation: OperationDefinitionNode, fragments: Fragments, schema?: GraphQLSchema): string[] {
  const missing = new Set<string>();
  function composite(name: string | undefined, parent?: GraphQLCompositeType) {
    if (!parent || !name) return parent;
    const next = schema?.getType(name);
    return isCompositeType(next) ? next : undefined;
  }
  const active = new Set<string>();
  function check(selectionSet: SelectionSetNode, parent: GraphQLCompositeType | undefined, prefix: string) {
    for (const node of selectionSet.selections) {
      if (node.kind === Kind.FIELD) {
        const fieldName = node.name.value;
        const path = prefix + fieldName;
        const field = parent && schema?.getField(parent, fieldName);
        if (!field) missing.add(path);
        if (node.selectionSet) {
          const next = getNamedType(field?.type);
          check(node.selectionSet, isCompositeType(next) ? next : undefined, path + ".");
        }
      } else if (node.kind === Kind.INLINE_FRAGMENT) {
        check(node.selectionSet, composite(node.typeCondition?.name.value, parent), prefix);
      } else {
        const name = node.name.value;
        const fragment = fragments.get(name);
        if (!fragment || active.has(name)) continue;
        active.add(name);
        check(fragment.selectionSet, composite(fragment.typeCondition.name.value, parent), prefix);
        active.delete(name);
      }
    }
  }
  check(operation.selectionSet, schema?.getRootType(operation.operation) ?? undefined, "");
  return [...missing];
}

function operationsOf(app: AppScan, schema?: GraphQLSchema): OperationCoverage[] {
  const fragments = new Map<string, FragmentDefinitionNode[]>();
  // A fragment from a template with interpolation is incomplete, and so is every operation that spreads it.
  const interpolated = new WeakSet<FragmentDefinitionNode>();
  for (const doc of app.documents) {
    for (const def of doc.ast.definitions) {
      if (def.kind !== Kind.FRAGMENT_DEFINITION) continue;
      const name = def.name.value;
      if (doc.dynamic) interpolated.add(def);
      const definitions = fragments.get(name) ?? [];
      definitions.push(def);
      fragments.set(name, definitions);
    }
  }
  const operations: OperationCoverage[] = [];
  for (const doc of app.documents) {
    const local: Fragments = new Map(doc.ast.definitions.flatMap((def) => def.kind === Kind.FRAGMENT_DEFINITION ? [[def.name.value, def]] : []));
    for (const operation of doc.ast.definitions) {
      if (operation.kind !== Kind.OPERATION_DEFINITION) continue;
      const closure = operationFragments(operation, (name) => {
        const matches = fragments.get(name);
        return local.get(name) ?? (matches?.length === 1 ? matches[0] : undefined);
      });
      const missing = unsupportedFields(operation, closure, schema);
      const errors = schema ? validate(schema, { kind: Kind.DOCUMENT, definitions: [operation, ...closure.values()] }) : [];
      const detail = [];
      if (!schema) detail.push("Admin GraphQL is unavailable");
      if (missing.length) detail.push("Unsupported selections listed below");
      if (errors.length) {
        const locations = new Set(errors.flatMap((error) => (error.nodes ?? []).flatMap(({ loc }) => {
          if (!loc) return [];
          const { line, column } = getLocation(loc.source, loc.start);
          return [`${loc.source.name} (${line}:${column})`];
        })));
        detail.push(`Schema validation failed${locations.size ? ` at ${[...locations].join(", ")}` : ""}`);
      }
      if (doc.dynamic || [...closure.values()].some((fragment) => interpolated.has(fragment))) detail.push("Contains TypeScript interpolation");
      operations.push({
        name: operation.name?.value ?? `(anonymous ${operation.operation})`, source: doc.path,
        unsupportedFields: missing, supported: detail.length === 0, detail: detail.join(". "),
      });
    }
  }
  return operations;
}

const cell = (value: string) => value.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");

export function coverageTable(app: AppScan, admin: ReturnType<typeof loadAdminSchema>): string {
  const out = [
    `Admin GraphQL coverage source: ${admin.source}`,
    "",
    "| Area | Item | Coverage | Detail |",
    "| --- | --- | --- | --- |",
  ];
  const row = (area: string, item: string, supported: boolean, detail: string) => {
    out.push(`| ${area} | ${cell(item)} | ${supported ? "Supported" : "Unsupported"} | ${cell(detail)} |`);
  };
  const subscriptions = new Map(app.topics.map(({ topic: raw, filter }) => {
    const topic = topicFrom(raw) ?? raw;
    return [JSON.stringify([topic, filter ?? null]), { topic, filter }];
  }));
  for (const { topic, filter } of subscriptions.values()) {
    const known = topicFrom(topic);
    const status = known && EVENT_CATALOGUE[known].status;
    const detail = status === "emitted" ? "Emitted by Archway" : status === "reserved" ? "Reserved topic" : "Absent from the event catalogue";
    // Archway delivers every event of a topic. A filtered Shopify subscription would receive orders it used to exclude.
    row("Webhook", filter ? `${topic} (filter: ${filter})` : topic, status === "emitted" && !filter, filter ? `${detail}. Archway does not apply webhook filters, so the callback receives every ${topic} event` : detail);
  }
  const scopeRow = (area: string, scope: string) => {
    const alternative = scopeAlternatives.get(scope);
    row(area, scope, false, alternative ? `Shopify grant unavailable. Archway REST: ${alternative}` : "Shopify grant unavailable");
  };
  for (const scope of new Set(app.requiredScopes)) scopeRow("Required scope", scope);
  for (const scope of new Set(app.optionalScopes)) scopeRow("Optional scope", scope);
  const operations = operationsOf(app, admin.schema);
  for (const operation of operations) {
    row("Admin GraphQL", operation.name, operation.supported, [operation.source, operation.detail].filter(Boolean).join(". "));
  }
  out.push("", "Unsupported fields by operation");
  for (const operation of operations) out.push(`- ${operation.name}: ${operation.unsupportedFields.join(", ") || "none"}`);
  if (!operations.length) out.push("- No static GraphQL operations found.");
  if (app.diagnostics.length) out.push("", "Scan diagnostics", ...app.diagnostics.map((message) => `- ${message}`));
  return out.join("\n");
}
