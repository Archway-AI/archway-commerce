// The per-request GraphQL checks (budgetOf, argumentLimitError, variableErrors) now read a plan worked out once per document (src/http/derived.ts).
// Here they are held to the code they replaced, kept below exactly as it was at 84840038 (generated from `git show`), which walked the whole
// document on every request: every recorded Storefront and Customer Account query with its recorded variables and with variables made wrong,
// missing, null or huge, and hand-made hostile documents (fragments spread and nested, aliases, nested connections, `nodes(ids:)`, variable
// defaults, several operations, mutations, costs past 2^53, cycles and unknown fields in documents never validated). Each case runs twice on
// one document, so the second answer comes from the kept plan.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GraphQLError, GraphQLIncludeDirective, GraphQLSkipDirective, Kind, getArgumentValues, getDirectiveValues, getNamedType, getNullableType, getOperationAST, getVariableValues, isAbstractType, isCompositeType, isEnumType, isInputObjectType, isInputType, isListType, isNonNullType, isObjectType, print, typeFromAST, validateInputValue } from "graphql";
import type { DocumentNode, FieldNode, FragmentDefinitionNode, FragmentSpreadNode, InlineFragmentNode, GraphQLCompositeType, GraphQLField, GraphQLInputType, GraphQLSchema, SelectionSetNode } from "graphql";
import { adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { checkBound, checkInputSize } from "../admin-graphql/paging.ts";
import { customerAccountSchema } from "../customer/graphql.ts";
import { buildSchema } from "../schema.ts";
import { checkedDocument } from "./document-cache.ts";
import { argumentLimitError, budgetOf, nodesAsked, parseBounded } from "./query-budget.ts";
import type { Budget } from "./query-budget.ts";
import { loadStorefrontQueries } from "../../conformance/lib/oracle.ts";
import { variableErrorBody, variableErrors } from "./query-errors.ts";

// ---- the reference: 84840038 ----
type VariableValues = Parameters<typeof getArgumentValues>[2];
type Vars = Record<string, unknown>;
type Json = Record<string, unknown>;
type Problem = { path: (string | number)[]; explanation: string };
const MAX_PAGE = 250;
const isConnection = (type: GraphQLCompositeType | undefined) => Boolean(type && isObjectType(type) && type.name.endsWith("Connection") && type.getFields().edges);

/** What running the operation would cost, counting every alias, every fragment spread and every list at its requested size (of fragments on different object types of one interface or union, the largest). */
export function oldBudgetOf(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Vars): Budget {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  const operations = document.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  const operation = operationName ? operations.find((o) => o.name?.value === operationName) : operations[0];
  if (!operation) return { cost: 0, depth: 0, nodes: 0 };
  const memo = new Map<string, Budget>();
  const { variableValues } = getVariableValues(schema, operation.variableDefinitions ?? [], variables);

  const sizeOf = (args: readonly import("graphql").ArgumentNode[] | undefined): number => {
    let size: number | null = null;
    for (const a of args ?? []) {
      if (a.name.value !== "first" && a.name.value !== "last") continue;
      const v = a.value;
      const n = v.kind === Kind.INT ? Number(v.value) : v.kind === Kind.VARIABLE ? variables[v.name.value] : null;
      if (typeof n === "number" && Number.isFinite(n)) size = Math.max(size ?? 0, n);
    }
    return Math.min(MAX_PAGE, Math.max(0, size ?? MAX_PAGE));
  };

  const add = (into: Budget, inner: Budget) => { into.cost += inner.cost; into.nodes += inner.nodes; into.depth = Math.max(into.depth, inner.depth); };

  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined, seen: ReadonlySet<string>): Budget => {
    const total: Budget = { cost: 0, depth: 0, nodes: 0 };
    // Under an interface or union, an object is of exactly one object type, so fragments on different object types never all run: each type's
    // fragments are added up, and only the largest is charged. A fragment on an interface may run alongside any of them, so it is added to the total.
    const byType = new Map<string, Budget>();
    const addFragment = (type: GraphQLCompositeType | undefined, inner: Budget) => {
      if (!(parent && isAbstractType(parent) && type && isObjectType(type))) return add(total, inner);
      let one = byType.get(type.name);
      if (!one) byType.set(type.name, (one = { cost: 0, depth: 0, nodes: 0 }));
      add(one, inner);
    };
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const def = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        const named = def ? getNamedType(def.type) : undefined;
        const composite = named && isCompositeType(named) ? named : undefined;
        const inner = sel.selectionSet ? walk(sel.selectionSet, composite, seen) : { cost: 0, depth: 0, nodes: 0 };
        // a connection's requested size multiplies what is selected under it; `nodes(ids:)` multiplies the object it returns too
        const ids = nodesAsked(schema, parent, sel, variableValues);
        const times = ids ?? (composite && isConnection(composite) ? sizeOf(sel.arguments) : 1);
        const own = sel.selectionSet ? 1 : 0;
        total.cost += own * (ids ?? 1) + inner.cost * times;
        total.nodes += 1 + inner.nodes * times;
        total.depth = Math.max(total.depth, 1 + inner.depth);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const type = sel.typeCondition ? (schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent;
        addFragment(sel.typeCondition ? type : undefined, walk(sel.selectionSet, type, seen));
      } else {
        const name = sel.name.value;
        const def = fragments.get(name);
        if (!def || seen.has(name)) continue;
        const type = schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined;
        let inner = memo.get(name);
        if (!inner) {
          inner = walk(def.selectionSet, type, new Set([...seen, name]));
          memo.set(name, inner);
        }
        addFragment(type, inner);
      }
    }
    if (byType.size) {
      const widest = [...byType.values()].reduce((a, b) => ({ cost: Math.max(a.cost, b.cost), depth: Math.max(a.depth, b.depth), nodes: Math.max(a.nodes, b.nodes) }));
      add(total, widest);
    }
    return total;
  };

  const root = operation.operation === "query" ? schema.getQueryType() : operation.operation === "mutation" ? schema.getMutationType() : schema.getSubscriptionType();
  const b = walk(operation.selectionSet, root ?? undefined, new Set());
  // Each mutation field costs 10 on Shopify, on top of what it selects.
  if (operation.operation === "mutation") b.cost += 10 * operation.selectionSet.selections.length;
  return b;
}

/** Shopify's `predictiveSearch(limit:)`: "The value can range from 1 to 10, and the default is 10." */
const MAX_PREDICTIVE_LIMIT = 10;

/** A field's arguments, or null when execution cannot read them: execution then fails that field there, with its own error. */
function tryArgumentValues(...args: Parameters<typeof getArgumentValues>): ReturnType<typeof getArgumentValues> | null {
  try { return getArgumentValues(...args); } catch (e) { if (e instanceof GraphQLError) return null; throw e; }
}

/**
 * The first Storefront or Customer Account argument over its size limit, as the error to send, or null: every `first` and `last`, of a connection or a plain
 * list (0 to 250, as the Admin API), every input array, however deep in an argument (250, Shopify's cap), and `predictiveSearch(limit:)` (1 to 10). Read from
 * the values execution would use (variables and their defaults applied), for the operation that runs, before any resolver does. The two public routes ask:
 * the catalogue code behind the resolvers pages as far as its callers need. No Shopify answer to any of these is recorded here: the messages follow the
 * Admin API's (src/admin-graphql/paging.ts, redeem-codes.ts).
 */
export function oldArgumentLimitError(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Vars) {
  const operation = getOperationAST(document, operationName);
  if (!operation) return null;
  const { variableValues, errors } = getVariableValues(schema, operation.variableDefinitions ?? [], variables);
  // Variables execution cannot read fail the whole operation there, with its own errors.
  if (errors) return null;
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  const query = schema.getQueryType();
  // A fragment's arguments are the same wherever it is spread, so each is read once.
  const read = new Set<string>();

  // An array or input object is measured once, however many fields are given it.
  const measured = new Set<object>();
  // Walked by the declared type and never into a scalar: a custom scalar takes any JSON, however deep, and none of it is an input array. So the walk is no
  // deeper than the schema's input types, and none of those holds itself.
  const checkArrays = (name: string, type: GraphQLInputType, value: unknown) => {
    const declared = getNullableType(type);
    if (typeof value !== "object" || value === null || measured.has(value)) return;
    if (isListType(declared)) {
      measured.add(value);
      if (!Array.isArray(value)) return;
      checkInputSize(name, value.length);
      for (const item of value) checkArrays(name, declared.ofType, item);
    } else if (isInputObjectType(declared)) {
      measured.add(value);
      const fields = declared.getFields();
      for (const [key, v] of Object.entries(value)) if (fields[key]) checkArrays(key, fields[key].type, v);
    }
  };

  const check = (parent: GraphQLCompositeType, field: GraphQLField<unknown, unknown>, node: FieldNode) => {
    if (!field.args.length) return;
    const args = tryArgumentValues(field, node, variableValues);
    if (!args) return;
    for (const arg of field.args) checkArrays(arg.name, arg.type, args[arg.name]);
    checkBound("first", args.first as number | null | undefined);
    checkBound("last", args.last as number | null | undefined);
    if (parent === query && field.name === "predictiveSearch") {
      const limit = args.limit as number | null | undefined;
      if (limit != null && (limit < 1 || limit > MAX_PREDICTIVE_LIMIT)) throw new GraphQLError(`Argument 'limit' must be between 1 and ${MAX_PREDICTIVE_LIMIT}.`, { extensions: { code: "BAD_USER_INPUT" } });
    }
  };

  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined) => {
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const field = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        if (!parent || !field) continue;
        check(parent, field, sel);
        if (sel.selectionSet) walk(sel.selectionSet, getNamedType(field.type) as GraphQLCompositeType);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        walk(sel.selectionSet, sel.typeCondition ? (schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent);
      } else if (!read.has(sel.name.value)) {
        read.add(sel.name.value);
        const def = fragments.get(sel.name.value);
        if (def) walk(def.selectionSet, schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined);
      }
    }
  };

  try {
    walk(operation.selectionSet, (operation.operation === "mutation" ? schema.getMutationType() : query) ?? undefined);
    oldCheckNodeIds(schema, operation, variableValues, fragments);
  } catch (e) {
    if (e instanceof GraphQLError) return { message: e.message, extensions: e.extensions };
    throw e;
  }
  return null;
}

/**
 * Throws the input size error when the operation's `nodes` and `node` fields look up more than 250 ids in all. Each id is a lookup of its own, so aliases
 * share Shopify's 250 that one `nodes` takes. Root fields are collected as execution collects them: one response key runs once, and a field @skip or
 * @include leaves out does not run.
 */
function oldCheckNodeIds(schema: GraphQLSchema, operation: NonNullable<ReturnType<typeof getOperationAST>>, values: VariableValues, fragments: Map<string, FragmentDefinitionNode>) {
  const query = schema.getQueryType();
  if (!query || operation.operation !== "query") return;
  const nodes = query.getFields().nodes, node = query.getFields().node;
  const runs = (sel: FieldNode | InlineFragmentNode | FragmentSpreadNode) =>
    getDirectiveValues(GraphQLSkipDirective, sel, values)?.if !== true && getDirectiveValues(GraphQLIncludeDirective, sel, values)?.if !== false;
  const keys = new Set<string>();
  const spread = new Set<string>();
  let total = 0;
  const collect = (set: SelectionSetNode) => {
    for (const sel of set.selections) {
      if (!runs(sel)) continue;
      if (sel.kind === Kind.INLINE_FRAGMENT) collect(sel.selectionSet);
      else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const def = fragments.get(sel.name.value);
        if (def && !spread.has(sel.name.value)) { spread.add(sel.name.value); collect(def.selectionSet); }
      } else {
        const key = sel.alias?.value ?? sel.name.value;
        if (keys.has(key)) continue;
        keys.add(key);
        if (node && sel.name.value === "node") total += 1;
        else if (nodes && sel.name.value === "nodes") {
          const ids = tryArgumentValues(nodes, sel, values)?.ids;
          total += Array.isArray(ids) ? ids.length : 0;
        }
      }
    }
  };
  collect(operation.selectionSet);
  checkInputSize("ids", total);
}

/** The input type a path of field names and list indexes leads to, or null when the path leaves the type. */
function typeAt(type: GraphQLInputType, path: readonly (string | number)[]): GraphQLInputType | null {
  let at: GraphQLInputType | null = type;
  for (const step of path) {
    while (at && isNonNullType(at)) at = at.ofType;
    if (!at) return null;
    if (isListType(at)) at = at.ofType as GraphQLInputType;
    else if (isInputObjectType(at) && typeof step === "string") at = at.getFields()[step]?.type ?? null;
    else return null;
  }
  return at;
}

/** The value a path of field names and list indexes leads to inside what the client sent. */
const valueAt = (value: unknown, path: readonly (string | number)[]): unknown =>
  path.reduce<unknown>((at, step) => (at !== null && typeof at === "object" ? (at as Record<string | number, unknown>)[step] : undefined), value);

/** One graphql-js complaint about a variable's value as Shopify's problem: where, and what is wrong there. */
function problemOf(root: GraphQLInputType, given: unknown, error: GraphQLError, at: readonly (string | number)[]): Problem {
  const unknown = /not to include unknown field "([^"]+)"/.exec(error.message);
  if (unknown) {
    const parent = typeAt(root, at);
    return { path: [...at, unknown[1]], explanation: `Field is not defined on ${parent ? getNamedType(parent).name : "the input type"}` };
  }
  const required = /to include required field "([^"]+)"/.exec(error.message);
  if (required) return { path: [...at, required[1]], explanation: "Expected value to not be null" };
  const invalid = valueAt(given, at);
  if (/not to be null/.test(error.message) || invalid === null) return { path: [...at], explanation: "Expected value to not be null" };
  const leaf = typeAt(root, at);
  const named = leaf ? getNamedType(leaf) : null;
  if (named && isEnumType(named)) return { path: [...at], explanation: `Expected ${JSON.stringify(invalid)} to be one of: ${named.getValues().map((v) => v.name).join(", ")}` };
  if (named && isInputObjectType(named)) return { path: [...at], explanation: `Expected ${JSON.stringify(invalid)} to be an input object` };
  return { path: [...at], explanation: `Could not coerce value ${JSON.stringify(invalid)} to ${named ? named.name : "the expected type"}` };
}

/** The errors for the variables of the operation the request runs: one per variable that is missing or wrong. Empty when all are fine. */
export function oldVariableErrors(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Json): GraphQLError[] {
  const operation = getOperationAST(document, operationName);
  const out: GraphQLError[] = [];
  for (const def of operation?.variableDefinitions ?? []) {
    const name = def.variable.name.value;
    const type = typeFromAST(schema, def.type);
    if (!type || !isInputType(type)) continue;
    const given = Object.hasOwn(variables, name) ? variables[name] : undefined;
    const problems: Problem[] = [];
    if (given === undefined) {
      if (def.defaultValue || !isNonNullType(type)) continue;
      problems.push({ path: [], explanation: "Expected value to not be null" });
    } else {
      validateInputValue(given, type, (error, path) => { problems.push(problemOf(type, given, error, path)); });
    }
    if (!problems.length) continue;
    const first = problems[0];
    const where = first.path.length ? ` for ${first.path.join(".")} (${first.explanation})` : "";
    out.push(new GraphQLError(`Variable $${name} of type ${print(def.type)} was provided invalid value${where}`, {
      nodes: def, extensions: { value: given === undefined ? null : given, problems },
    }));
  }
  return out;
}


// ---- the comparison ----
let compared = 0;
function same(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Record<string, unknown>, label: string) {
  for (let round = 0; round < 2; round++) {
    const at = `${label} ${JSON.stringify(variables)} op=${String(operationName)} round ${round}`;
    assert.deepStrictEqual(budgetOf(schema, document, operationName, variables), oldBudgetOf(schema, document, operationName, variables), at);
    assert.deepStrictEqual(argumentLimitError(schema, document, operationName, variables), oldArgumentLimitError(schema, document, operationName, variables), at);
    assert.deepStrictEqual(variableErrors(schema, document, operationName, variables).map(variableErrorBody), oldVariableErrors(schema, document, operationName, variables).map(variableErrorBody), at);
    compared++;
  }
}
/** Variables made wrong in every way a client can: each declared variable missing, null, of another type, out of range, or a list over 250. */
function variants(document: DocumentNode, recorded: Record<string, unknown>): Record<string, unknown>[] {
  const names = document.definitions.flatMap((d) => (d.kind === Kind.OPERATION_DEFINITION ? (d.variableDefinitions ?? []).map((v) => v.variable.name.value) : []));
  const out: Record<string, unknown>[] = [recorded, {}];
  for (const name of new Set(names)) {
    const { [name]: _, ...without } = recorded;
    out.push(without);
    for (const v of [null, "x", 0, -1, 1.5, 251, 1e9, true, {}, [], Array.from({ length: 251 }, (_, i) => `gid://shopify/Product/${i}`), ["a", "b"], { first: 300 }]) out.push({ ...recorded, [name]: v });
  }
  return out;
}

test("every recorded Storefront query, with its own variables and wrong ones, gets the answers the walks gave", async () => {
  const schema = await buildSchema();
  let documents = 0;
  for (const fixture of loadStorefrontQueries()) {
    const { document, invalid } = checkedDocument(schema, fixture.query);
    if (invalid.length) continue;
    documents++;
    for (const variables of variants(document, fixture.variables ?? {})) same(schema, document, null, variables, fixture.file);
  }
  assert.ok(documents >= 100, `${documents} recorded documents`);
});

test("every recorded Customer Account query gets the answers the walks gave", async () => {
  const schema = await customerAccountSchema();
  const dir = new URL("../../conformance/customer-account/fixtures/", import.meta.url);
  let documents = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as { query?: string; variables?: Record<string, unknown> };
    if (typeof fixture.query !== "string") continue;
    const { document, invalid } = checkedDocument(schema, fixture.query);
    if (invalid.length) continue;
    documents++;
    for (const variables of variants(document, fixture.variables ?? {})) same(schema, document, null, variables, file);
  }
  assert.ok(documents >= 10, `${documents} recorded documents`);
});

test("hostile documents get the answers the walks gave, to the last bit of a cost past 2^53", async () => {
  const schema = await buildSchema();
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `gid://shopify/Product/${i}`);
  const nest = (levels: number, inner: string) => Array.from({ length: levels }).reduce<string>((s, _, i) => (i % 2 ? `collections(first: 250) { nodes { ${s} } }` : `products(first: $n) { nodes { ${s} } }`), inner);
  const cases: [string, Record<string, unknown>[], (string | null)[]?][] = [
    [`query($n: Int, $m: Int) { a: products(first: $n) { edges { node { id collections(first: $m) { nodes { id products(first: 250) { nodes { id } } } } } } } b: products(last: $m, first: 3) { nodes { id } } c: products { nodes { id } } }`,
      [{}, { n: 10 }, { n: 10, m: 300 }, { n: -5, m: 0 }, { n: "7" }, { n: 1e300, m: Number.MAX_VALUE }]],
    [`query($n: Int = 7) { ...F ...F products(first: 2) { ...P } ... { ...F } ... on QueryRoot { other: collections(first: 1) { nodes { ...C } } } }
      fragment F on QueryRoot { collections(first: $n) { nodes { ...C } } }
      fragment C on Collection { products(first: $n) { nodes { id ...Q } } }
      fragment P on ProductConnection { nodes { ...Q } }
      fragment Q on Product { variants(first: $n) { nodes { id } } }`, [{}, { n: null }, { n: 3 }, { n: 251 }]],
    [`query($ids: [ID!]!) { nodes(ids: $ids) { id ... on Product { variants(first: 250) { nodes { id } } } } }`, [{ ids: [] }, { ids: ids(3) }, { ids: ids(300) }, { ids: "x" }, { ids: null }, {}, { ids: [1, 2] }]],
    [`{ nodes(ids: ["gid://shopify/Product/1", "gid://shopify/Product/2"]) { id } many: nodes(ids: [${ids(251).map((i) => JSON.stringify(i)).join(",")}]) { id } }`, [{}]],
    [`query($l: Int) { predictiveSearch(query: "a", limit: $l) { products { id } } zero: predictiveSearch(query: "b", limit: 0) { products { id } } }`, [{}, { l: 5 }, { l: 11 }]],
    [`query($l: Int) { predictiveSearch(query: "a", limit: $l) { products { id } } }`, [{}, { l: 0 }, { l: 10 }, { l: 11 }, { l: "x" }]],
    [`query A($n: Int) { products(first: $n) { nodes { id } } } query B { collections(first: 300) { nodes { id } } } query D { products(first: 1) { nodes { id } } }`,
      [{}, { n: 5 }], ["A", "B", "", "C", null]],
    [`mutation($id: ID!, $lines: [CartLineInput!]!) { a: cartLinesAdd(cartId: $id, lines: $lines) { cart { id lines(first: 300) { nodes { id } } } } b: cartCreate { cart { id } } c: cartCreate(input: { lines: [${Array.from({ length: 251 }, () => '{ merchandiseId: "x" }').join(",")}] }) { cart { id } } }`,
      [{ id: "c", lines: [] }, { id: "c", lines: Array.from({ length: 251 }, () => ({ merchandiseId: "x" })) }, { id: "c" }]],
    [`query($n: Int) { ${nest(10, "id title handle")} }`, [{}, { n: 250 }, { n: 249 }, { n: 1 }]],
    [`query($n: Int = 5) { products(first: $n) { nodes { id } } last: products(last: $n) { nodes { id } } }`, [{}, { n: null }, { n: 300 }, { n: 1.5 }, { n: Number.NaN }]],
    [`query($c: CountryCode, $n: Int) @inContext(country: $c) { products(first: $n) { nodes { id } } }`, [{ c: "CA" }, { c: "NOPE", n: 2 }]],
    [`{ ${nest(25, "id")} }`.replaceAll("$n", "3"), [{}]],
    // A small field sized by a variable, after a cost past 2^53: (a + 1) + 2k and a + (1 + 2k) round differently there.
    // At 7 levels and n near 200 the cost is about 2.5e16, where a double steps by 4.
    [`query($n: Int, $k: Int) { ${nest(7, "id title handle")} p: products(first: $k) { nodes { id } } q: collections(first: $k) { nodes { id } } }`,
      [199, 200, 201].flatMap((n) => [0, 1, 2, 3, 4, 5, 6, 7].map((k) => ({ n, k })))],
    // The ids of every `nodes` and `node` field count together against 250, each response key once, minus what @skip or @include leaves out.
    [`{ a: nodes(ids: [${ids(200).map((i) => JSON.stringify(i)).join(",")}]) { id } b: nodes(ids: [${ids(200).map((i) => JSON.stringify(i)).join(",")}]) { id } }`, [{}]],
    [`{ ${Array.from({ length: 251 }, (_, i) => `n${i}: node(id: "gid://shopify/Product/${i}") { id }`).join(" ")} }`, [{}]],
    [`{ ${Array.from({ length: 250 }, (_, i) => `n${i}: node(id: "gid://shopify/Product/${i}") { id }`).join(" ")} }`, [{}]],
    [`query($s: Boolean!, $i: Boolean = true, $ids: [ID!]!) { a: nodes(ids: $ids) { id } b: nodes(ids: $ids) @skip(if: $s) { id } ... @include(if: $i) { ...F } }
      fragment F on QueryRoot { c: node(id: "gid://shopify/Product/1") { id } a: nodes(ids: $ids) { id } }`,
      [{ s: true, ids: ids(200) }, { s: false, ids: ids(200) }, { s: false, ids: ids(125) }, { s: false, ids: ids(124) }, { s: false, i: false, ids: ids(125) }, { s: true, ids: ids(250) }, { s: true, ids: ids(251) }, { s: false, ids: "x" }, { s: "no", ids: ids(3) }]],
  ];
  for (const [query, variableSets, names = [null]] of cases) {
    const { document, invalid } = checkedDocument(schema, query);
    assert.deepEqual(invalid.map((e) => e.message), [], query);
    for (const operationName of names) for (const variables of variableSets) same(schema, document, operationName, variables, query.slice(0, 60));
  }
  // The costs really pass 2^53, where floating-point order shows.
  const huge = checkedDocument(schema, `query($n: Int) { ${nest(7, "id title handle")} }`).document;
  assert.ok(budgetOf(schema, huge, null, { n: 200 }).cost > 2 ** 54);

  // Documents never validated: cycles, unknown fields and types, undeclared variables, a fragment spread under different `seen` sets.
  const unvalidated = [
    `{ ...A } fragment A on QueryRoot { ...B products(first: $n) { nodes { id } } } fragment B on QueryRoot { ...A collections(first: 2) { nodes { id } } }`,
    `{ ...A ...B } fragment A on QueryRoot { ...B } fragment B on QueryRoot { ...A products(first: 2) { nodes { id } } }`,
    `{ nope(first: 3) { x { y } } products(first: $undeclared) { nodes { id ... on Nope { z } } } ... on Nope { products(first: 1) { nodes { id } } } ...Missing }`,
    `query($n: Int) { products(first: $n, last: 999) { nodes { id } } } fragment Unused on Product { variants(first: $n) { nodes { id } } }`,
    `subscription { products(first: 2) { nodes { id } } }`,
    `fragment OnlyFragment on QueryRoot { products(first: 2) { nodes { id } } }`,
  ];
  for (const query of unvalidated) {
    const document = parseBounded(query);
    for (const operationName of [null, "x"]) for (const variables of [{}, { n: 3 }, { undeclared: 400 }]) same(schema, document, operationName, variables, query.slice(0, 60));
  }

  const admin = await adminGraphqlSchema();
  for (const query of [`query($n: Int) { products(first: $n) { nodes { id variants(first: 250) { nodes { id } } } } orders(last: $n) { nodes { id } } }`,
    `query($id: ID!) { product(id: $id) { id } }`]) {
    const { document } = checkedDocument(admin, query);
    for (const variables of [{}, { n: 3 }, { n: 300 }, { id: 5 }, { id: "gid://shopify/Product/1" }]) same(admin, document, null, variables, query.slice(0, 60));
  }
  assert.ok(compared > 5000, `${compared} comparisons`);
});

test("each request charges the largest concrete fragment total for its own variable sizes", async () => {
  const schema = await buildSchema();
  const query = `query Products($productSize: Int!, $collectionSize: Int!) {
    node(id: "1") {
      id
      ... on Product { title }
      ...Variants
      ...Variants
      ... on Collection { products(first: $collectionSize) { nodes { id title } } }
    }
  }
  fragment Variants on Product { variants(first: $productSize) { nodes { id } } }`;
  const { document, invalid } = checkedDocument(schema, query);
  assert.deepEqual(invalid.map((e) => e.message), []);
  for (const [productSize, collectionSize] of [[2, 19], [20, 2], [2, 4], [0, 0]]) {
    same(schema, document, null, { productSize, collectionSize }, "concrete fragments");
  }
});

test("root directives report explicit nulls even without node lookups", async () => {
  const schema = await buildSchema();
  for (const query of [
    `query($s: Boolean = false) { shop @skip(if: $s) { name } }`,
    `query($s: Boolean = true) { shop @include(if: $s) { name } }`,
    `query($s: Boolean = false) { ...F } fragment F on QueryRoot { ... @skip(if: $s) { shop { name } } }`,
    `query($s: Boolean = true) { ...F @include(if: $s) } fragment F on QueryRoot { shop { name } }`,
  ]) {
    const { document, invalid } = checkedDocument(schema, query);
    assert.deepEqual(invalid.map((e) => e.message), [], query);
    for (const variables of [{}, { s: null }, { s: true }, { s: false }]) same(schema, document, null, variables, query);
  }
});

test("a kept error is a copy: changing one request's answer leaves the next one alone", async () => {
  const schema = await buildSchema();
  const { document } = checkedDocument(schema, `{ predictiveSearch(query: "a", limit: 0) { products { id } } }`);
  const first = argumentLimitError(schema, document, null, {})!;
  (first.extensions as Record<string, unknown>).code = "CHANGED";
  assert.deepStrictEqual(argumentLimitError(schema, document, null, {}), oldArgumentLimitError(schema, document, null, {}));
  const b = budgetOf(schema, document, null, {});
  b.cost = -1;
  assert.deepStrictEqual(budgetOf(schema, document, null, {}), oldBudgetOf(schema, document, null, {}));
});

test("any operation name, known, unknown, empty, long or not a string, gets the answers the walks gave", async () => {
  const schema = await buildSchema();
  const documents = [
    `query($n: Int) { products(first: $n) { nodes { id } } }`,
    `query One($n: Int) { products(first: $n) { nodes { id } } }`,
    `query A($n: Int) { products(first: $n) { nodes { id } } } query B { collections(first: 300) { nodes { id } } } mutation C { cartCreate { cart { id } } }`,
    `query Limit($l: Int) { predictiveSearch(query: "a", limit: $l) { products { id } } } query Zero { predictiveSearch(query: "b", limit: 0) { products { id } } }`,
  ];
  const long = (seed: string) => `${seed}-`.padEnd(100_000, "x");
  for (const query of documents) {
    const { document, invalid } = checkedDocument(schema, query);
    assert.deepEqual(invalid.map((e) => e.message), [], query);
    const names: unknown[] = [null, undefined, "", "One", "A", "B", "C", "Limit", "Zero", ["A"].join(""), "a", "A ", long("A"), long("B"), 0, 1, true, false, {}, []];
    for (const operationName of names) {
      for (const variables of [{}, { n: 300 }, { n: "x" }, { l: 11 }]) same(schema, document, operationName as string | null, variables, `${query.slice(0, 40)} name ${typeof operationName === "string" ? operationName.slice(0, 12) : String(operationName)}`);
    }
  }
});
