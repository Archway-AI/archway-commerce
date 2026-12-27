// An execution budget for the Storefront and Customer Account GraphQL endpoints, checked after validation and before any resolver runs.
// Shopify's rules (shopify.dev, API rate limits): scalar and enum 0, object 1, a connection sized by its first/last, a mutation 10, and a
// query over 1,000 points refused as `MAX_COMPLEXITY_EXCEEDED` ({cost, maxCost}) in an HTTP 200 body. Shopify documents no depth limit,
// so the depth and node limits and their codes are ours. The Customer Account API answers an over-budget query as `THROTTLED`.
// After the resolvers run, both endpoints also refuse an answer whose JSON is over MAX_RESPONSE_BYTES, before the body is built.
import { readBoundedText } from "./body.ts";
import { GraphQLError, GraphQLIncludeDirective, GraphQLSkipDirective, Kind, defaultFieldResolver, getArgumentValues, getDirectiveValues, getNamedType, getNullableType, getOperationAST, getVariableValues, isAbstractType, isCompositeType, isInputObjectType, isListType, isObjectType, parse } from "graphql";
import type { ArgumentNode, DocumentNode, FieldNode, FragmentDefinitionNode, FragmentSpreadNode, InlineFragmentNode, OperationDefinitionNode, ValueNode, GraphQLCompositeType, GraphQLField, GraphQLFieldResolver, GraphQLInputType, GraphQLObjectType, GraphQLResolveInfo, GraphQLSchema, SelectionSetNode, getArgumentValues as argumentValues } from "graphql";
import { checkBound, checkInputSize } from "../admin-graphql/paging.ts";
import { derived } from "./derived.ts";

// Shopify's 1,000-point query limit binds tokenless Storefront access; a token holder has none documented. Our own recorded Hydrogen query
// (getProductByHandleWithBundles: variants(first: 250) with two nested bundle connections) costs 177,421 requested points, and a storefront's
// cart query (250 lines, each with its product's 250 variants, 2 images and 50 collections) costs 343,009. The Storefront cost cap of 1,000,000
// admits both queries and refuses a 250 x 250 x 250 fan-out (15,750,501). The Customer Account API documents a quota of 7,500 points per app,
// store and customer, so no query over 7,500 can ever succeed there.
export const MAX_COST = { storefront: 1_000_000, customer: 7500 } as const;
// Shopify documents no response-size limit, so this cap and its code (MAX_RESPONSE_SIZE_EXCEEDED, HTTP 200, no data) are ours. The cost counts objects,
// not text: an alias of a long-text field costs 0, and a 251-point query was answered with 312 MB (descriptions at Shopify's 262,144-unit rich-text cap).
// The largest answer we send to a recorded Storefront query is 105,843 bytes (searchProducts--3fe4039539, the shape-only "*" search), so 16 MiB is
// about 158 times that. At the density of the largest real Shopify answer (getProductByHandleWithBundles: 51,417 bytes, 70 bytes an object) a query that
// filled MAX_COST.storefront would come to about 70 MB, so for such an answer this cap binds first. The cap counts the JSON of `data` and `errors`, which is the whole body on
// the Storefront and Customer Account APIs; the Admin API's `extensions` (cost, governance) and HTTP headers are not counted. The Admin API uses it too.
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_DEPTH = 20;
export const MAX_NODES = 1_000_000;
// The cart query above requests 941,273 nodes. Each extra scalar on a variant adds 250 × 250 nodes to the static estimate.
export const MAX_STOREFRONT_NODES = 2_000_000;
/**
 * The most values the lists of one answer may hold, counted as the query runs (countListValues). The estimate sizes a connection by `first`, but a list
 * that is not one counts once however many objects it returns. Storefront keeps its runtime list limit at one million values even though the static
 * estimate allows more nodes. Admin 2026-10 full schema introspection returns ~307k values while 300x-aliased introspection returns ~1.19M, so Admin
 * allows 500k and Customer Account stays at 250k.
 */
export const MAX_LIST_VALUES = { storefront: MAX_NODES, admin: 500_000, customer: 250_000 } as const;
export const MAX_BODY_BYTES = 100_000;
/**
 * Admin writes: 10 MiB, the largest request payload Shopify documents (`metafieldsSet`: "maximum total request payload size of 10MB",
 * https://shopify.dev/docs/api/admin-graphql/latest/mutations/metafieldsSet). Shopify documents no general limit; arrays are capped at 250 items.
 */
export const MAX_ADMIN_BODY_BYTES = 10 * 1024 * 1024;
/**
 * Stripe webhook: 1 MiB. Stripe documents no maximum for an event; the events handled here (sessions, charges, disputes, refunds, invoices) are a few
 * KB, and Stripe's own sample reads 64 KiB (sample code, not a stated limit), so 1 MiB leaves a wide margin.
 */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_TOKENS = 5_000;
const MAX_PAGE = 250;

export type Budget = { cost: number; depth: number; nodes: number };
type Vars = Record<string, unknown>;
type VariableValues = Parameters<typeof argumentValues>[2];

/** A field's arguments, or null when execution cannot read them: execution then fails that field there, with its own error. */
function tryArgumentValues(...args: Parameters<typeof getArgumentValues>): ReturnType<typeof getArgumentValues> | null {
  try { return getArgumentValues(...args); } catch (e) { if (e instanceof GraphQLError) return null; throw e; }
}

/** Parse with a token cap, so a hostile document is refused before validation walks it. */
export const parseBounded = (query: string): DocumentNode => parse(query, { maxTokens: MAX_TOKENS });

const isConnection = (type: GraphQLCompositeType | undefined) => Boolean(type && isObjectType(type) && type.name.endsWith("Connection") && type.getFields().edges);

/**
 * The number of objects `nodes(ids:)` is asked for, at least 1, or null for every other field. It answers one for each id, so its ids size it as
 * `first` sizes a connection. `values` are the operation's variables as execution reads them.
 */
export function nodesAsked(schema: GraphQLSchema, parent: GraphQLCompositeType | undefined, node: FieldNode, values: VariableValues): number | null {
  const query = schema.getQueryType();
  if (!query || parent !== query || node.name.value !== "nodes") return null;
  const field = query.getFields().nodes;
  if (!field) return null;
  // No values: graphql could not read the operation's variables, so none of it runs. Its argument reader throws a plain error for them.
  if (!values) return 1;
  try {
    const { ids } = getArgumentValues(field, node, values);
    return Array.isArray(ids) ? Math.max(1, ids.length) : 1;
  } catch (e) {
    // Ids execution cannot read fail the field there, with its own error.
    if (e instanceof GraphQLError) return 1;
    throw e;
  }
}

// ---- budget ---------------------------------------------------------------------------------------------------------------------------------
// budgetOf walks the document once per schema, document and operation name (derived.ts) and keeps what it found as a plan: a selection set whose
// budget no variable can change is kept as that budget, and a set that a variable reaches (a connection sized by `first: $n`, `nodes(ids:)`) as
// its parts in document order. A request evaluates the plan with its variables in the order the walk added them, so every sum is the same
// floating-point sum the walk made (a cost past 2^53 rounds the same way) and the answer is what walking the whole document would give.

/** A field whose size or inner budget depends on the variables. */
type Sized = { own: number; inner: BudgetPlan; ids: { parent: GraphQLCompositeType; node: FieldNode } | null; first: readonly ArgumentNode[] | null; times: number };
/** A fragment whose budget depends on the variables. Spread many times, it is evaluated once per request, as the walk read it once. */
type Spread = { spread: BudgetPlan };
type BudgetPart = Budget | Sized | Spread | { alternatives: BudgetPlan[] };
type BudgetPlan = Budget | BudgetPart[];
type OperationBudget = { plan: BudgetPlan; mutationCost: number | null; operation: OperationDefinitionNode } | null;

/** The size `first` or `last` asks for (the larger), read from the request's own variables as sent; no variable, or not a number, is MAX_PAGE. */
function sizeOf(args: readonly ArgumentNode[] | undefined, variables: Vars): number {
  let size: number | null = null;
  for (const a of args ?? []) {
    if (a.name.value !== "first" && a.name.value !== "last") continue;
    const v = a.value;
    const n = v.kind === Kind.INT ? Number(v.value) : v.kind === Kind.VARIABLE ? variables[v.name.value] : null;
    if (typeof n === "number" && Number.isFinite(n)) size = Math.max(size ?? 0, n);
  }
  return Math.min(MAX_PAGE, Math.max(0, size ?? MAX_PAGE));
}
const readsVariables = (args: readonly ArgumentNode[] | undefined) => (args ?? []).some((a) => (a.name.value === "first" || a.name.value === "last") && a.value.kind === Kind.VARIABLE);
const isFixed = (plan: BudgetPlan): plan is Budget => !Array.isArray(plan);

function planBudget(schema: GraphQLSchema, document: DocumentNode, operationName: string | null): OperationBudget {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  const operations = document.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  const operation = operationName ? operations.find((o) => o.name?.value === operationName) : operations[0];
  if (!operation) return null;
  const memo = new Map<string, BudgetPlan>();
  const query = schema.getQueryType();

  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined, seen: ReadonlySet<string>): BudgetPlan => {
    const parts: BudgetPart[] = [];
    // One value has one concrete type. Sum its fragments together before choosing the largest type for this request.
    const byType = parent && isAbstractType(parent) ? new Map<string, BudgetPart[]>() : null;
    const addFragment = (type: GraphQLCompositeType | undefined, inner: BudgetPlan) => {
      const part = isFixed(inner) ? inner : { spread: inner };
      if (!byType || !type || !isObjectType(type)) {
        parts.push(part);
        return;
      }
      const group = byType.get(type.name);
      if (group) group.push(part);
      else byType.set(type.name, [part]);
    };
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const def = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        const named = def ? getNamedType(def.type) : undefined;
        const composite = named && isCompositeType(named) ? named : undefined;
        const inner = sel.selectionSet ? walk(sel.selectionSet, composite, seen) : { cost: 0, depth: 0, nodes: 0 };
        // `nodes(ids:)` is sized by its ids as execution reads them (nodesAsked), a connection by its first/last; both multiply what is under them.
        const ids = query && parent === query && sel.name.value === "nodes" && query.getFields().nodes ? { parent, node: sel } : null;
        const connection = !ids && composite !== undefined && isConnection(composite);
        const own = sel.selectionSet ? 1 : 0;
        if (ids || (connection && readsVariables(sel.arguments)) || !isFixed(inner)) {
          parts.push({ own, inner, ids, first: connection && readsVariables(sel.arguments) ? sel.arguments ?? [] : null, times: connection ? sizeOf(sel.arguments, {}) : 1 });
        } else {
          const times = connection ? sizeOf(sel.arguments, {}) : 1;
          parts.push({ cost: own + inner.cost * times, nodes: 1 + inner.nodes * times, depth: 1 + inner.depth });
        }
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
    if (byType?.size) {
      const alternatives = Array.from(byType.values(), sumPlan);
      parts.push(alternatives.every(isFixed) ? widest(alternatives) : { alternatives });
    }
    return sumPlan(parts);
  };

  const root = operation.operation === "query" ? query : operation.operation === "mutation" ? schema.getMutationType() : schema.getSubscriptionType();
  const plan = walk(operation.selectionSet, root ?? undefined, new Set());
  // Each mutation field costs 10 on Shopify, on top of what it selects.
  return { plan, mutationCost: operation.operation === "mutation" ? 10 * operation.selectionSet.selections.length : null, operation };
}

function sumPlan(parts: BudgetPart[]): BudgetPlan {
  if (!parts.every((part) => "cost" in part)) return parts;
  const total = { cost: 0, depth: 0, nodes: 0 };
  for (const part of parts) add(total, part);
  return total;
}

function widest(budgets: Budget[]): Budget {
  const result = { cost: 0, depth: 0, nodes: 0 };
  for (const budget of budgets) {
    result.cost = Math.max(result.cost, budget.cost);
    result.nodes = Math.max(result.nodes, budget.nodes);
    result.depth = Math.max(result.depth, budget.depth);
  }
  return result;
}

function add(total: Budget, p: Budget) {
  total.cost += p.cost;
  total.nodes += p.nodes;
  total.depth = Math.max(total.depth, p.depth);
}

/** What running the operation would cost, counting every alias, every fragment spread and every list at its requested size. */
export function budgetOf(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Vars): Budget {
  const planned = derived(schema, document, "budget", operationName, () => planBudget(schema, document, operationName));
  if (!planned) return { cost: 0, depth: 0, nodes: 0 };
  let values: VariableValues | undefined;
  let coerced = false;
  // The variables as execution reads them, for `nodes(ids:)` only; read at most once.
  const variableValues = () => {
    if (!coerced) { coerced = true; values = getVariableValues(schema, planned.operation.variableDefinitions ?? [], variables).variableValues; }
    return values;
  };
  const spreads = new Map<BudgetPlan, Budget>();
  const evaluate = (plan: BudgetPlan): Budget => {
    if (isFixed(plan)) return plan;
    const total: Budget = { cost: 0, depth: 0, nodes: 0 };
    for (const p of plan) {
      if ("cost" in p) add(total, p);
      else if ("alternatives" in p) add(total, widest(p.alternatives.map(evaluate)));
      else if ("spread" in p) {
        let inner = spreads.get(p.spread);
        if (!inner) spreads.set(p.spread, (inner = evaluate(p.spread)));
        add(total, inner);
      } else {
        const inner = evaluate(p.inner);
        const ids = p.ids ? nodesAsked(schema, p.ids.parent, p.ids.node, variableValues()) : null;
        const times = ids ?? (p.first ? sizeOf(p.first, variables) : p.times);
        total.cost += p.own * (ids ?? 1) + inner.cost * times;
        total.nodes += 1 + inner.nodes * times;
        total.depth = Math.max(total.depth, 1 + inner.depth);
      }
    }
    return total;
  };
  const b = { ...evaluate(planned.plan) };
  if (planned.mutationCost !== null) b.cost += planned.mutationCost;
  return b;
}

/** Shopify's `predictiveSearch(limit:)`: "The value can range from 1 to 10, and the default is 10." */
const MAX_PREDICTIVE_LIMIT = 10;

/**
 * The first Storefront or Customer Account argument over its size limit, as the error to send, or null: every `first` and `last`, of a connection or a plain
 * list (0 to 250, as the Admin API), every input array, however deep in an argument (250, Shopify's cap), and `predictiveSearch(limit:)` (1 to 10). Read from
 * the values execution would use (variables and their defaults applied), for the operation that runs, before any resolver does. The two public routes ask:
 * the catalogue code behind the resolvers pages as far as its callers need. No Shopify answer to any of these is recorded here: the messages follow the
 * Admin API's (src/admin-graphql/paging.ts, redeem-codes.ts).
 *
 * The fields that take arguments are found once per schema, document and operation name (derived.ts), in the order the walk reaches them, and a
 * field whose arguments hold no variable is checked then, once. A request checks only the fields its variables reach, and answers the first
 * error in that order, as the walk did. Then checkNodeIds evaluates root directives and counts `node` and `nodes` ids together.
 */
export function argumentLimitError(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Vars) {
  const planned = derived(schema, document, "arguments", operationName, () => planArguments(schema, document, operationName));
  // No field can break a limit whatever the variables: the answer is null, as the walk's was, whether or not they can be read.
  if (!planned || planned.quiet) return null;
  const { variableValues, errors } = getVariableValues(schema, planned.operation.variableDefinitions ?? [], variables);
  // Variables execution cannot read fail the whole operation there, with its own errors.
  if (errors) return null;
  // An array or input object is measured once, however many fields are given it.
  const measured = new Set<object>();
  for (const site of planned.sites) {
    // A kept error is copied, so no request can change what the next one is sent.
    if ("error" in site) return { message: site.error.message, extensions: Object.assign(Object.create(Object.getPrototypeOf(site.error.extensions)), site.error.extensions) };
    const found = site.settled ? null : checkArguments(schema, site, variableValues, measured);
    if (found) return found;
  }
  if (!planned.checkRoot) return null;
  try {
    checkNodeIds(schema, planned.operation, variableValues, planned.fragments);
  } catch (e) {
    if (e instanceof GraphQLError) return { message: e.message, extensions: e.extensions as Record<string, unknown> };
    throw e;
  }
  return null;
}

/** A field that takes arguments: `error` when its arguments, which hold no variable, break a limit; `settled` when they hold none and break none. */
type ArgumentSite = { parent: GraphQLCompositeType; field: GraphQLField<unknown, unknown>; node: FieldNode } & ({ settled: boolean } | { error: { message: string; extensions: Record<string, unknown> } });

const holdsVariable = (value: ValueNode): boolean =>
  value.kind === Kind.VARIABLE || (value.kind === Kind.LIST && value.values.some(holdsVariable)) || (value.kind === Kind.OBJECT && value.fields.some((f) => holdsVariable(f.value)));

function planArguments(schema: GraphQLSchema, document: DocumentNode, operationName: string | null) {
  const operation = getOperationAST(document, operationName);
  if (!operation) return null;
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  const query = schema.getQueryType();
  // A fragment's arguments are the same wherever it is spread, so each is read once.
  const read = new Set<string>();
  const sites: ArgumentSite[] = [];
  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined) => {
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const field = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        if (!parent || !field) continue;
        if (field.args.length) sites.push(settle(schema, { parent, field, node: sel, settled: false }));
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
  walk(operation.selectionSet, (operation.operation === "mutation" ? schema.getMutationType() : query) ?? undefined);
  const checkRoot = operation.operation === "query" && needsRootCheck(operation.selectionSet, fragments, new Set());
  return { operation, fragments, sites, checkRoot, quiet: !checkRoot && sites.every((site) => "settled" in site && site.settled) };
}

/** checkNodeIds also reads root directives, which can reject an explicit null even on a query without node lookups. */
function needsRootCheck(set: SelectionSetNode, fragments: Map<string, FragmentDefinitionNode>, spread: Set<string>): boolean {
  return set.selections.some((sel) => {
    if (sel.directives?.some((d) => d.name.value === "skip" || d.name.value === "include")) return true;
    if (sel.kind === Kind.FIELD) return sel.name.value === "node" || sel.name.value === "nodes";
    if (sel.kind === Kind.INLINE_FRAGMENT) return needsRootCheck(sel.selectionSet, fragments, spread);
    const def = fragments.get(sel.name.value);
    if (!def || spread.has(sel.name.value)) return false;
    spread.add(sel.name.value);
    return needsRootCheck(def.selectionSet, fragments, spread);
  });
}

/** A site whose arguments hold no variable, checked now: their values are the same for every request. Anything unexpected is left to each request. */
function settle(schema: GraphQLSchema, site: ArgumentSite): ArgumentSite {
  if ((site.node.arguments ?? []).some((a) => holdsVariable(a.value))) return site;
  try {
    const error = checkArguments(schema, site, getVariableValues(schema, [], {}).variableValues, new Set());
    return error ? { ...site, error } : { ...site, settled: true };
  } catch {
    return site;
  }
}

/** The error for the first limit this field's arguments break, or null. */
function checkArguments(schema: GraphQLSchema, site: Pick<ArgumentSite, "parent" | "field" | "node">, variableValues: VariableValues, measured: Set<object>) {
  const { parent, field, node } = site;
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
  try {
    const args = tryArgumentValues(field, node, variableValues);
    if (!args) return null;
    for (const arg of field.args) checkArrays(arg.name, arg.type, args[arg.name]);
    checkBound("first", args.first as number | null | undefined);
    checkBound("last", args.last as number | null | undefined);
    if (parent === schema.getQueryType() && field.name === "predictiveSearch") {
      const limit = args.limit as number | null | undefined;
      if (limit != null && (limit < 1 || limit > MAX_PREDICTIVE_LIMIT)) throw new GraphQLError(`Argument 'limit' must be between 1 and ${MAX_PREDICTIVE_LIMIT}.`, { extensions: { code: "BAD_USER_INPUT" } });
    }
  } catch (e) {
    if (e instanceof GraphQLError) return { message: e.message, extensions: e.extensions as Record<string, unknown> };
    throw e;
  }
  return null;
}

/**
 * Throws the input size error when the operation's `nodes` and `node` fields look up more than 250 ids in all. Each id is a lookup of its own, so aliases
 * share Shopify's 250 that one `nodes` takes. Root fields are collected as execution collects them: one response key runs once, and a field @skip or
 * @include leaves out does not run.
 */
function checkNodeIds(schema: GraphQLSchema, operation: NonNullable<ReturnType<typeof getOperationAST>>, values: VariableValues, fragments: Map<string, FragmentDefinitionNode>) {
  const query = schema.getQueryType();
  const mutation = schema.getMutationType();
  const job = schema.getType("Job");
  const root = operation.operation === "query" ? query : job && operation.operation === "mutation" ? mutation : null;
  if (!query || !root) return;
  const nodes = query.getFields().nodes, node = query.getFields().node;
  const runs = (sel: FieldNode | InlineFragmentNode | FragmentSpreadNode) =>
    getDirectiveValues(GraphQLSkipDirective, sel, values)?.if !== true && getDirectiveValues(GraphQLIncludeDirective, sel, values)?.if !== false;

  // Job.query can return to the root repeatedly. Count a merged selection once and reuse its total across aliases of the same fragments.
  const ids = new Map<SelectionSetNode, number>();
  const totals = new Map<string, number>();
  function count(parent: GraphQLObjectType, sets: SelectionSetNode[]): number {
    const key = sets.map(set => {
      if (!ids.has(set)) ids.set(set, ids.size);
      return ids.get(set);
    }).join(",");
    const prior = totals.get(key);
    if (prior !== undefined) return prior;
    const spread = new Set<string>();
    const keys = new Set<string>();
    const nested = new Map<string, { type: GraphQLObjectType; sets: SelectionSetNode[] }>();
    let total = 0;
    function collect(set: SelectionSetNode) {
      for (const sel of set.selections) {
        if (!runs(sel)) continue;
        if (sel.kind === Kind.INLINE_FRAGMENT) collect(sel.selectionSet);
        else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          const def = fragments.get(sel.name.value);
          if (def && !spread.has(sel.name.value)) { spread.add(sel.name.value); collect(def.selectionSet); }
        } else {
          const name = sel.name.value;
          const responseKey = sel.alias?.value ?? name;
          if (parent === query && (name === "node" || name === "nodes")) {
            if (keys.has(responseKey)) continue;
            keys.add(responseKey);
            if (node && name === "node") total++;
            else if (nodes && name === "nodes") {
              const valuesOfIds = tryArgumentValues(nodes, sel, values)?.ids;
              if (Array.isArray(valuesOfIds)) total += valuesOfIds.length;
            }
          } else if (job && sel.selectionSet) {
            const field = parent.getFields()[name];
            const type = field && getNamedType(field.type);
            if (!isObjectType(type) || (parent !== mutation && type !== job && type !== query)) continue;
            const child = nested.get(responseKey);
            if (child) child.sets.push(sel.selectionSet);
            else nested.set(responseKey, { type, sets: [sel.selectionSet] });
          }
        }
      }
    }
    for (const set of sets) collect(set);
    for (const child of nested.values()) total += count(child.type, child.sets);
    totals.set(key, total);
    return total;
  }
  checkInputSize("ids", count(root, [operation.selectionSet]));
}

/** The same limit for the Admin API, which has no other argument walk: the error to send, or null. */
export function nodeIdsError(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Vars) {
  const operation = getOperationAST(document, operationName);
  if (!operation) return null;
  const { variableValues, errors } = getVariableValues(schema, operation.variableDefinitions ?? [], variables);
  if (errors) return null;
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  try {
    checkNodeIds(schema, operation, variableValues, fragments);
  } catch (e) {
    if (e instanceof GraphQLError) return { message: e.message, extensions: e.extensions };
    throw e;
  }
  return null;
}

/** The first limit the operation breaks, as the error body to send, or null when it fits. `style` is the API's way of saying so. */
export function budgetError(b: Budget, style: "storefront" | "customer") {
  const max = MAX_COST[style];
  if (b.cost > max) {
    return style === "storefront"
      ? { message: "Complexity exceeded", extensions: { code: "MAX_COMPLEXITY_EXCEEDED", cost: b.cost, maxCost: max } }
      : { message: "Throttled", extensions: { code: "THROTTLED", documentation: "https://shopify.dev/api/usage/limits#rate-limits" } };
  }
  if (b.depth > MAX_DEPTH) return { message: `Query has depth of ${b.depth}, which exceeds max depth of ${MAX_DEPTH}`, extensions: { code: "MAX_DEPTH_EXCEEDED", depth: b.depth, maxDepth: MAX_DEPTH } };
  const maxNodes = style === "storefront" ? MAX_STOREFRONT_NODES : MAX_NODES;
  if (b.nodes > maxNodes) return { message: `Query requests ${b.nodes} nodes, which exceeds the maximum of ${maxNodes}`, extensions: { code: "MAX_NODES_EXCEEDED", nodes: b.nodes, maxNodes } };
  return null;
}

/** The UTF-8 length of `JSON.stringify(value)`, counted without building it. Counting stops once it passes `stop`, so the work is bounded by `stop`. */
export function jsonBytes(value: unknown, stop = Infinity): number {
  let n = 0;
  // What JSON.stringify writes for a value: what its toJSON returns (called with the key), a boxed primitive unwrapped.
  const resolve = (v: unknown, key: string): unknown => {
    if (v !== null && typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function") v = (v as { toJSON: (k: string) => unknown }).toJSON(key);
    return v instanceof Number || v instanceof String || v instanceof Boolean ? v.valueOf() : v;
  };
  const skipped = (v: unknown) => v === undefined || typeof v === "function" || typeof v === "symbol";
  const visit = (v: unknown) => {
    if (Array.isArray(v)) {
      n += 1 + Math.max(1, v.length);
      for (let i = 0; i < v.length && n <= stop; i++) {
        const item = resolve(v[i], String(i));
        if (skipped(item)) n += 4;
        else visit(item);
      }
    } else if (v !== null && typeof v === "object") {
      let fields = 0;
      for (const [k, x] of Object.entries(v)) {
        if (n > stop) break;
        const item = resolve(x, k);
        if (skipped(item)) continue;
        fields++;
        n += Buffer.byteLength(JSON.stringify(k)) + 1;
        visit(item);
      }
      n += 1 + Math.max(1, fields);
    } else {
      n += Buffer.byteLength(JSON.stringify(v));
    }
  };
  const top = resolve(value, "");
  if (!skipped(top)) visit(top);
  return n;
}

// What JSON.stringify does with a value: leaves it out of an object, writes it, or decides in code (toJSON, or a BigInt's TypeError).
const LEFT_OUT = 0;
const WRITTEN = 1;
const MAYBE = 2;

/**
 * Bounds on the UTF-8 length of `JSON.stringify(value)`, read without writing any of it: `low` at most that length and `high` at least it. A string
 * of n UTF-16 units writes n + 2 to 6n + 2 bytes (quotes; a lone surrogate or control character is a 6-byte escape), a number 1 to 25. A value whose
 * JSON depends on code (toJSON, a boxed primitive, a BigInt) counts 0 in `low` and makes `high` Infinity. Stops once `low` passes `stop`.
 */
export function jsonBounds(value: unknown, stop = Infinity): { low: number; high: number } {
  let low = 0;
  let high = 0;
  const visit = (v: unknown): number => {
    switch (typeof v) {
      case "string": low += v.length + 2; high += 6 * v.length + 2; return WRITTEN;
      case "number": low += 1; high += 25; return WRITTEN;
      case "boolean": low += 4; high += 5; return WRITTEN;
      case "undefined": case "function": case "symbol": return LEFT_OUT;
      case "object": break;
      default: high = Infinity; return MAYBE;
    }
    if (v === null) { low += 4; high += 4; return WRITTEN; }
    if (typeof (v as { toJSON?: unknown }).toJSON === "function" || v instanceof Number || v instanceof String || v instanceof Boolean) {
      high = Infinity;
      return MAYBE;
    }
    if (Array.isArray(v)) {
      low += 1 + Math.max(1, v.length);
      high += 1 + Math.max(1, v.length);
      // An item JSON leaves out is written as null.
      for (let i = 0; i < v.length && low <= stop; i++) if (visit(v[i]) === LEFT_OUT) { low += 4; high += 4; }
      return WRITTEN;
    }
    let written = 0;
    let maybe = 0;
    for (const key in v) {
      if (low > stop) break;
      if (!Object.hasOwn(v, key)) continue;
      const w = visit((v as Record<string, unknown>)[key]);
      if (w === LEFT_OUT) continue;
      // A value that may write nothing takes its key with it, so only a written one adds its key to `low`.
      if (w === WRITTEN) { low += key.length + 3; written++; } else maybe++;
      high += 6 * key.length + 3;
    }
    low += 1 + Math.max(1, written);
    high += 1 + Math.max(1, written + maybe);
    return WRITTEN;
  };
  if (visit(value) !== WRITTEN) high = Infinity;
  return { low, high };
}

/**
 * Whether the JSON of `value` is over `maxBytes` UTF-8 bytes, decided without writing it: by its bounds (jsonBounds) for nearly every answer, and by
 * the exact count (jsonBytes) only when they straddle the limit. An answer nested past the call stack counts as over (unreachable at MAX_DEPTH).
 */
export function jsonOverLimit(value: unknown, maxBytes: number): boolean {
  try {
    const { low, high } = jsonBounds(value, maxBytes);
    return low > maxBytes || (high > maxBytes && jsonBytes(value, maxBytes) > maxBytes);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return true;
  }
}

/**
 * The error to send instead of an answer whose JSON would be over MAX_RESPONSE_BYTES, or null when it fits. Never a cut-short answer. A mutation has
 * already run by then, so its refusal says so (`operationExecuted`) and how to retry without running it twice: with `idempotencyHeader` where the API
 * has one, otherwise by reading the result back first. The answer itself is written once, by the caller's `c.json`.
 */
export function responseSizeError(answer: unknown, document: DocumentNode, operationName: string | null, idempotencyHeader?: string) {
  if (!jsonOverLimit(answer, MAX_RESPONSE_BYTES)) return null;
  return refusal(`Response exceeds the maximum size of ${MAX_RESPONSE_BYTES} bytes`, `its response is over the maximum size of ${MAX_RESPONSE_BYTES} bytes`,
    { code: "MAX_RESPONSE_SIZE_EXCEEDED", maxResponseBytes: MAX_RESPONSE_BYTES }, document, operationName, idempotencyHeader);
}

/** An answer refused after the operation ran. A mutation has had its effect by then, so it says so and how to retry without running it twice. */
function refusal(message: string, reason: string, extensions: Record<string, unknown>, document: DocumentNode, operationName: string | null, idempotencyHeader?: string) {
  if (getOperationAST(document, operationName)?.operation !== "mutation") return { message, extensions };
  const retry = idempotencyHeader ? `do not repeat it without an ${idempotencyHeader} header, or it runs again` : "query its result before you repeat it, or it runs again";
  return {
    message: `The mutation ran, but ${reason} and was not sent. Ask for fewer or smaller fields, and ${retry}.`,
    extensions: { ...extensions, operationExecuted: true },
  };
}

type ListCount = { values: number; each: Map<string, number> };
const listCounts = new WeakMap<object, ListCount>();

/**
 * How many values one object of a list holds: itself, and every field selected on it, through fields that hold one object. A list under it counts
 * as one here and counts its own objects when it is returned. A fragment is read once, however many times it is spread.
 */
function valuesPerItem(info: GraphQLResolveInfo): number {
  const memo = new Map<string, number>();
  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined): number => {
    let n = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const type = parent && "getFields" in parent ? parent.getFields()[sel.name.value]?.type : undefined;
        n += 1;
        if (type && sel.selectionSet && !isListType(getNullableType(type))) n += walk(sel.selectionSet, getNamedType(type) as GraphQLCompositeType);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        n += walk(sel.selectionSet, sel.typeCondition ? (info.schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent);
      } else {
        const name = sel.name.value;
        let inner = memo.get(name);
        const def = info.fragments[name];
        if (inner === undefined && def) {
          memo.set(name, 0);
          memo.set(name, (inner = walk(def.selectionSet, info.schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined)));
        }
        n += inner ?? 0;
      }
    }
    return n;
  };
  const item = getNamedType(info.returnType) as GraphQLCompositeType;
  return info.fieldNodes.reduce((n, node) => n + (node.selectionSet ? walk(node.selectionSet, item) : 0), 1);
}

// graphql's introspection types are one set of objects for every schema in the process, so their lists are wrapped once and held to the limit of the schema
// that is running.
const introspectionLimits = new WeakMap<GraphQLSchema, number>();
const wrappedIntrospection = new WeakSet<object>();

function countList(field: GraphQLField<any, any>, limitOf: (info: GraphQLResolveInfo) => number | undefined, fallback: GraphQLFieldResolver<any, any>): void {
  const resolve = field.resolve ?? fallback;
  const over = (limit: number) => new GraphQLError(`Query returns more than the maximum of ${limit} values`, { extensions: { code: "MAX_NODES_EXCEEDED", maxNodes: limit } });
  const counted = (value: unknown, limit: number, context: object, info: GraphQLResolveInfo) => {
    if (!Array.isArray(value)) return value;
    let count = listCounts.get(context);
    if (!count) listCounts.set(context, (count = { values: 0, each: new Map() }));
    // Execution builds the array of field nodes anew for each parent, so the count is kept by where those nodes are written.
    const written = info.fieldNodes.map((n) => n.loc?.start).join();
    let each = count.each.get(written);
    if (each === undefined) count.each.set(written, (each = valuesPerItem(info)));
    count.values += value.length * each;
    if (count.values > limit) throw over(limit);
    return value;
  };
  field.resolve = (source, args, context, info) => {
    const limit = limitOf(info);
    // An execution with no context of its own, or of a schema no API serves, is not counted.
    if (limit === undefined || typeof context !== "object" || context === null) return resolve(source, args, context, info);
    // Past the limit nothing more is loaded.
    if ((listCounts.get(context)?.values ?? 0) > limit) throw over(limit);
    const value = resolve(source, args, context, info);
    return typeof (value as { then?: unknown } | null)?.then === "function"
      ? (value as PromiseLike<unknown>).then((v) => counted(v, limit, context, info))
      : counted(value, limit, context, info);
  };
}

/**
 * Makes every list of objects in `schema`, introspection's included, count what it returns against `limit`, per request (the context value). Past it each
 * further list fails, so the work stops there; `listValuesError` then refuses the whole answer. `fallback` is the resolver execution uses for a field that
 * has none.
 */
export function countListValues(schema: GraphQLSchema, limit: number, fallback: GraphQLFieldResolver<any, any> = defaultFieldResolver): void {
  introspectionLimits.set(schema, limit);
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type)) continue;
    const shared = type.name.startsWith("__");
    for (const field of Object.values(type.getFields())) {
      if (!isListType(getNullableType(field.type)) || !isCompositeType(getNamedType(field.type))) continue;
      if (!shared) countList(field, () => limit, fallback);
      else if (!wrappedIntrospection.has(field)) {
        wrappedIntrospection.add(field);
        countList(field, (info) => introspectionLimits.get(info.schema), defaultFieldResolver);
      }
    }
  }
}

/**
 * The most lookups one request runs at once, at each of two levels: its root query fields, and the ids of its `nodes(ids:)` fields. Without a bound
 * graphql starts every aliased root field together: 450 aliases of `product(id:)` queued 450 pool waits ahead of every other request. A root field holds its slot until its own promise
 * settles; what it waits for never needs a root slot, and a `nodes` id needs only a slot of the inner level, so no request waits on itself.
 */
export const MAX_LOOKUPS_AT_ONCE = 4;
type Slots = { free: number; waiting: (() => void)[] };
const slotsOf = { root: new WeakMap<object, Slots>(), inner: new WeakMap<object, Slots>() };

/** Runs `run` when one of the request's (the context value's) slots at `level` is free, first come first served. */
export async function inLookupSlot<T>(level: keyof typeof slotsOf, context: object, run: () => T | Promise<T>): Promise<T> {
  let slots = slotsOf[level].get(context);
  if (!slots) slotsOf[level].set(context, (slots = { free: MAX_LOOKUPS_AT_ONCE, waiting: [] }));
  if (slots.free > 0) slots.free--;
  else await new Promise<void>((resolve) => slots.waiting.push(resolve));
  try {
    return await run();
  } finally {
    const next = slots.waiting.shift();
    if (next) next();
    else slots.free++;
  }
}

/** Makes every root query field of `schema` take a root slot (inLookupSlot) for the request while it resolves. */
export function limitRootLookups(schema: GraphQLSchema, fallback: GraphQLFieldResolver<any, any> = defaultFieldResolver): void {
  for (const field of Object.values(schema.getQueryType()?.getFields() ?? {})) {
    const resolve = field.resolve ?? fallback;
    field.resolve = (source, args, context, info) =>
      typeof context === "object" && context !== null ? inLookupSlot("root", context, () => resolve(source, args, context, info)) : resolve(source, args, context, info);
  }
}

/**
 * The most product lists one Storefront request may read by a statement of their own (filtered, searched or from a cursor) or compute facets for. The
 * estimate cannot see them: aliases of `collections(first: 250) { products(filters:) }` ran 10,000 statements well within MAX_COST. 250 collections with
 * filtered products and their facets is 500. Ours: Shopify documents no such limit.
 */
export const MAX_FILTERED_LISTS = 500;
const listReads = new WeakMap<object, number>();

/** Counts `n` more such reads for the request (the context value), and throws once past the limit, so that no further one runs. */
export function countListReads(context: object, n: number) {
  const reads = (listReads.get(context) ?? 0) + n;
  listReads.set(context, reads);
  if (reads > MAX_FILTERED_LISTS) throw new GraphQLError(`Query reads more than the maximum of ${MAX_FILTERED_LISTS} filtered product lists`);
}

/** The error to send instead of the answer when its lists went over `limit` (countListValues), or null. */
export function listValuesError(context: object, limit: number, document: DocumentNode, operationName: string | null, idempotencyHeader?: string) {
  if ((listReads.get(context) ?? 0) > MAX_FILTERED_LISTS) {
    const reason = `reads more than the maximum of ${MAX_FILTERED_LISTS} filtered product lists`;
    return refusal(`Query ${reason}`, `it ${reason}`, { code: "MAX_COMPLEXITY_EXCEEDED" }, document, operationName, idempotencyHeader);
  }
  if ((listCounts.get(context)?.values ?? 0) <= limit) return null;
  return refusal(`Query returns more than the maximum of ${limit} values`, `its lists hold more than the maximum of ${limit} values`, { code: "MAX_NODES_EXCEEDED", maxNodes: limit }, document, operationName, idempotencyHeader);
}

/** The request body text, or null when it is over the cap (read while streaming, so an oversized body is never held whole). */
export const readBounded = (req: Request, max = MAX_BODY_BYTES) => readBoundedText(req, max);
