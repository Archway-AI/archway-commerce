import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertValidSchema, buildClientSchema, buildSchema, getLocation, getNamedType, isCompositeType, Kind, validate, visit } from "graphql";
import type { FragmentDefinitionNode, GraphQLCompositeType, GraphQLSchema, IntrospectionQuery, OperationDefinitionNode, SelectionSetNode, ValueNode } from "graphql";
import { scopeDef } from "../../../src/apps/scopes.ts";
import { EVENT_CATALOGUE, topicFrom } from "../../../src/events/catalogue.ts";
import { parseFilter } from "../../../src/events/shopify/filter.ts";
import type { AppScan } from "./scan.ts";

const bundledSchemaPath = fileURLToPath(new URL("./schemas/admin.graphql", import.meta.url));
const repoSchemaPath = fileURLToPath(new URL("../../../src/admin-graphql/schema.graphql", import.meta.url));
export const defaultSchemaPath = existsSync(bundledSchemaPath) ? bundledSchemaPath : repoSchemaPath;
const documentedCoverage = "docs/parity/merchant-gaps.md (Admin GraphQL API missing)";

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
    return {
      schema,
      source: path ?? (file === bundledSchemaPath ? "bundled Admin GraphQL schema (dist/schemas/admin.graphql)" : "src/admin-graphql/schema.graphql"),
    };
  } catch {
    throw new Error("Could not load the Admin GraphQL schema");
  }
}

type Fragments = Map<string, FragmentDefinitionNode>;
export type RuntimeStatus = "Schema compatible" | "Explicitly refused at runtime" | "Conditionally supported";
type OperationCoverage = { name: string; source: string; unsupportedFields: string[]; supported: boolean; detail: string; runtime: { status: RuntimeStatus; detail: string } };

export const COMPATIBILITY_DOC = "docs/compatibility-matrix.md";

/** Inputs the engine validates in SDL but refuses or gates when it runs the operation (src/admin-graphql/return-process.ts). */
const RUNTIME_RULES: Record<string, { argument: string; refused: string[]; conditional: Record<string, string> }> = {
  returnProcess: {
    argument: "input",
    refused: ["exchangeLineItems", "refundDuties", "refundShipping", "tipLineId"],
    conditional: { financialTransfer: "financialTransfer.issueRefund needs write_orders and is refused when governance runs in base mode" },
  },
};

const setsValue = (value: ValueNode) => value.kind !== Kind.NULL && !(value.kind === Kind.LIST && value.values.length === 0);

function runtimeStatus(operation: OperationDefinitionNode): OperationCoverage["runtime"] {
  const refused: string[] = [];
  const conditional: string[] = [];
  for (const node of operation.operation === "mutation" ? operation.selectionSet.selections : []) {
    if (node.kind !== Kind.FIELD) continue;
    const rule = RUNTIME_RULES[node.name.value];
    if (!rule) continue;
    const root = node.name.value;
    const value = node.arguments?.find((a) => a.name.value === rule.argument)?.value;
    if (value?.kind !== Kind.OBJECT) {
      conditional.push(`${root} is refused at runtime when ${rule.argument} sets ${rule.refused.join(", ")}; ${Object.values(rule.conditional).join("; ")}`);
      continue;
    }
    for (const field of value.fields) {
      const path = `${root}(${rule.argument}.${field.name.value})`;
      if (rule.refused.includes(field.name.value) && (field.value.kind === Kind.VARIABLE || setsValue(field.value))) {
        (field.value.kind === Kind.VARIABLE ? conditional : refused).push(`${path} is refused at runtime${field.value.kind === Kind.VARIABLE ? " unless the variable is null or empty" : ""}`);
      } else if (rule.conditional[field.name.value] && setsValue(field.value)) {
        conditional.push(rule.conditional[field.name.value]);
      }
    }
  }
  if (refused.length) return { status: "Explicitly refused at runtime", detail: [...refused, ...conditional].join("; ") };
  if (conditional.length) return { status: "Conditionally supported", detail: conditional.join("; ") };
  return { status: "Schema compatible", detail: "" };
}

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
        unsupportedFields: missing, supported: detail.length === 0, detail: detail.join(". "), runtime: runtimeStatus(operation),
      });
    }
  }
  return operations;
}

const cell = (value: string) => value.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");

const FUNCTION_EXTENSION_TYPES = new Set([
  "function", "discounts", "product_discounts", "order_discounts", "shipping_discounts",
  "cart_checkout_validation", "cart_transform", "delivery_customization", "payment_customization",
  "fulfillment_constraints", "order_routing_location_rule",
]);

export const WRITE_TOKEN_GUIDANCE =
  "ARCHWAY_ADMIN_TOKEN is read-only by default; generated config uses ARCHWAY_OWNER_KEY (use an OAuth cmat_ token or shop owner cmk_ key for writes, or set ARCHWAY_ADMIN_TOKEN_WRITES=1 for trusted local dev).";

export function writeAccessSummary(app: AppScan): { writeScopes: string[]; mutations: string[] } {
  const writeScopes = [...new Set([...app.requiredScopes, ...app.optionalScopes].filter((scope) => scope.startsWith("write_")))];
  const mutations: string[] = [];
  for (const doc of app.documents) {
    for (const def of doc.ast.definitions) {
      if (def.kind === Kind.OPERATION_DEFINITION && def.operation === "mutation") {
        mutations.push(def.name?.value ?? "(anonymous mutation)");
      }
    }
  }
  return { writeScopes, mutations };
}

export function coverageTable(app: AppScan, admin: ReturnType<typeof loadAdminSchema>): string {
  const out = [
    `Admin GraphQL coverage source: ${admin.source}`,
    "",
    "| Area | Item | Coverage | Detail |",
    "| --- | --- | --- | --- |",
  ];
  const row = (area: string, item: string, coverage: string, detail: string) => {
    out.push(`| ${area} | ${cell(item)} | ${cell(coverage)} | ${cell(detail)} |`);
  };
  const subscriptions = new Map(app.topics.map(({ topic: raw, filter }) => {
    const topic = topicFrom(raw) ?? raw;
    return [JSON.stringify([topic, filter ?? null]), { topic, filter }];
  }));
  for (const { topic, filter } of subscriptions.values()) {
    const known = topicFrom(topic);
    const status = known && EVENT_CATALOGUE[known].status;
    const topicDetail = status === "emitted" ? "Emitted by Archway" : status === "reserved" ? "Reserved topic" : "Absent from the event catalogue";
    if (!filter) {
      row("Webhook", topic, status === "emitted" ? "Supported" : "Unsupported", topicDetail);
      continue;
    }
    const parsed = parseFilter(filter);
    if ("problem" in parsed) {
      row("Webhook", `${topic} (filter: ${filter})`, "Unsupported", `${topicDetail}. Invalid webhook filter: ${parsed.problem}`);
    } else {
      const fieldsNote = parsed.filter.fields.length
        ? `Filter syntax valid (fields: ${parsed.filter.fields.join(", ")}); evaluated at delivery time against the rendered payload`
        : "Filter syntax valid but names no field (bare terms match nothing in Shopify webhook filters)";
      row("Webhook", `${topic} (filter: ${filter})`, status === "emitted" ? "Supported" : "Unsupported", `${topicDetail}. ${fieldsNote}`);
    }
  }
  const scopeRow = (area: string, scope: string) => {
    const def = scopeDef(scope);
    if (!def) {
      row(area, scope, "Unsupported", "Unknown Shopify access scope");
      return;
    }
    if (def.removed) {
      row(area, scope, "Unsupported", def.removed);
      return;
    }
    if (def.support === "api") {
      row(area, scope, "Supported", def.note);
      return;
    }
    if (def.support === "webhooks") {
      row(area, scope, "Supported (webhooks)", `Supported for webhooks; no Admin GraphQL fields yet. ${def.note}`);
      return;
    }
    row(area, scope, "Recorded", `Recorded on OAuth grant; no Admin GraphQL enforcement. ${def.note}`);
  };
  for (const scope of new Set(app.requiredScopes)) scopeRow("Required scope", scope);
  for (const scope of new Set(app.optionalScopes)) scopeRow("Optional scope", scope);
  const operations = operationsOf(app, admin.schema);
  for (const operation of operations) {
    row("Admin GraphQL", operation.name, operation.supported ? operation.runtime.status : "Unsupported", [operation.source, operation.detail, operation.runtime.detail].filter(Boolean).join(". "));
  }
  for (const call of app.restAdminCalls ?? []) {
    row(
      "REST Admin API",
      call.path,
      "Unsupported",
      `${call.source}. Legacy REST Admin API endpoint is not implemented; migrate to Admin GraphQL or Archway REST (/admin/v1/orgs/<orgId>). Only /shop.json and /webhooks*.json probes are supported.`,
    );
  }
  if (app.embedded) {
    row(
      "App Bridge",
      "embedded = true",
      "Unsupported",
      "shopify.app.toml. Archway does not host Shopify Admin embedded iframes or App Bridge; run the app standalone (embedded = false).",
    );
  }
  for (const use of app.appBridgeUses ?? []) {
    row(
      "App Bridge",
      use.specifier,
      "Unsupported",
      `${use.source}. Archway does not provide Shopify Admin App Bridge; replace embedded UI and session-token calls with standalone OAuth or Archway Admin API calls.`,
    );
  }
  for (const ext of app.extensions ?? []) {
    const label = ext.types.length ? `${ext.path} (${ext.types.join(", ")})` : ext.path;
    const isFn = ext.types.some((type) => FUNCTION_EXTENSION_TYPES.has(type));
    const detail = isFn
      ? "Shopify CLI extension format is not deployed directly. Map function extensions to Archway Wasm Functions via an archway.app.v1 manifest."
      : "Shopify CLI extension format is not deployed directly. Map supported capabilities to an archway.app.v1 manifest (webhooks, app blocks, storefront slots) or Archway Wasm Functions.";
    row("App extension", label, "Unsupported", detail);
  }
  if (operations.length) {
    out.push("", `Admin GraphQL "Schema compatible" means the operation validates against the Admin GraphQL SDL. That is a schema check, not a runtime test: the engine can still refuse an input it parses. Runtime behavior is documented in ${COMPATIBILITY_DOC}.`);
  }
  out.push("", "Unsupported fields by operation");
  for (const operation of operations) out.push(`- ${operation.name}: ${operation.unsupportedFields.join(", ") || "none"}`);
  if (!operations.length) out.push("- No static GraphQL operations found.");
  const writes = writeAccessSummary(app);
  if (writes.writeScopes.length || writes.mutations.length) {
    const triggers = [
      ...(writes.writeScopes.length ? [`write scopes (${writes.writeScopes.join(", ")})`] : []),
      ...(writes.mutations.length ? [`GraphQL mutations (${writes.mutations.join(", ")})`] : []),
    ].join(" and ");
    out.push("", "Write authentication", `- Detected ${triggers}. ${WRITE_TOKEN_GUIDANCE}`);
  }
  if (app.diagnostics.length) out.push("", "Scan diagnostics", ...app.diagnostics.map((message) => `- ${message}`));
  return out.join("\n");
}
