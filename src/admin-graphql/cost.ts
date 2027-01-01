// Shopify Admin GraphQL cost model and leaky-bucket rate limiter.
// Produces Shopify's `extensions.cost` shape:
//   { requestedQueryCost, actualQueryCost, throttleStatus: { maximumAvailable, currentlyAvailable, restoreRate } }
// Simple cost rules matching Shopify Admin GraphQL docs:
//   - Scalar / enum field: 0
//   - Object / interface / union field: 1
//   - Connection field: 2 + requestedPageSize * childCost (actual cost uses actual returned items)
//   - Mutation root field: 10 + childCost
//   - Minimum cost for any valid operation: 1
import { Kind, getNamedType, getVariableValues, isCompositeType, isObjectType } from "graphql";
import type { ArgumentNode, DocumentNode, FieldNode, FragmentDefinitionNode, GraphQLCompositeType, GraphQLSchema, OperationDefinitionNode, SelectionSetNode } from "graphql";
import { derived } from "../http/derived.ts";
import { nodesAsked } from "../http/query-budget.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, ADMIN_MAX_PAGE_SIZE } from "./paging.ts";

export const ADMIN_MAX_SINGLE_QUERY_COST = 1000;
export const ADMIN_BUCKET_MAX = 2000;
export const ADMIN_RESTORE_RATE = 100; // points per second

export type ThrottleStatus = {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
};

export type CostExtension = {
  requestedQueryCost: number;
  actualQueryCost: number | null;
  throttleStatus: ThrottleStatus;
};

export type CostThrottleOptions = {
  maximumAvailable?: number;
  restoreRate?: number;
  maxSingleQueryCost?: number;
  maxKeys?: number;
  now?: () => number;
};

type Vars = Record<string, unknown>;

/**
 * A read of the schema answers from the whole schema, not from the database: one `__schema { types { name fields { name } } }` is about 1,500
 * objects and 65 KB, more than the single-query cap if each object were billed. So each `__schema` costs a tenth of that cap and each `__type`
 * a hundredth: one whole read for a tool fits, and aliased reads meet the cap and the bucket instead of costing 1 each.
 */
const INTROSPECTION_COST: Readonly<Record<string, number>> = { __schema: 100, __type: 10 };

const isConnection = (type: GraphQLCompositeType | undefined): boolean =>
  Boolean(type && isObjectType(type) && type.name.endsWith("Connection") && type.getFields().edges);

function getOperation(document: DocumentNode, operationName: string | null): OperationDefinitionNode | undefined {
  const ops = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  return operationName ? ops.find((o) => o.name?.value === operationName) : ops[0];
}

function fragmentsOf(document: DocumentNode): Map<string, FragmentDefinitionNode> {
  const map = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) map.set(def.name.value, def);
  }
  return map;
}

/**
 * What a fragment spread costs, worked out once per `key` and then repeated. Fragments that each spread the next one twice name 2^N spreads in a few
 * hundred bytes, so a walk that follows every spread blocks the process. `seen` stops a cycle, which validation has already refused.
 */
function spreadCost(
  memo: Map<string, number>, key: string, fragments: Map<string, FragmentDefinitionNode>, name: string, seen: ReadonlySet<string>,
  walkFragment: (def: FragmentDefinitionNode, seen: ReadonlySet<string>) => number,
): number {
  const def = fragments.get(name);
  if (!def || seen.has(name)) return 0;
  let cost = memo.get(`${key}:${name}`);
  if (cost === undefined) memo.set(`${key}:${name}`, (cost = walkFragment(def, new Set([...seen, name]))));
  return cost;
}

function requestedPageSize(args: readonly ArgumentNode[] | undefined, variables: Vars): number {
  let size: number | null = null;
  for (const a of args ?? []) {
    if (a.name.value !== "first" && a.name.value !== "last") continue;
    const v = a.value;
    const n = v.kind === Kind.INT ? Number(v.value) : v.kind === Kind.VARIABLE ? variables[v.name.value] : null;
    if (typeof n === "number" && Number.isFinite(n)) size = Math.max(size ?? 0, n);
  }
  return Math.min(ADMIN_MAX_PAGE_SIZE, Math.max(0, size ?? ADMIN_DEFAULT_PAGE_SIZE));
}

const pageSizeReadsVariable = (args: readonly ArgumentNode[] | undefined): boolean =>
  (args ?? []).some((a) => (a.name.value === "first" || a.name.value === "last") && a.value.kind === Kind.VARIABLE);

type CostPart =
  | { kind: "conn"; base: number; args: readonly ArgumentNode[] | undefined; size: number | null; item: CostPlan }
  | { kind: "nodes"; base: number; parent: GraphQLCompositeType; node: FieldNode; inner: CostPlan }
  | { kind: "spread"; target: CostPlan };

type CostPlan = number | { fixed: number; parts: CostPart[] };
type PlannedCost = { op: OperationDefinitionNode; defaultVars: Vars; plan: CostPlan } | null;

function mergePlan(fixed: number, parts: CostPart[]): CostPlan {
  return parts.length === 0 ? fixed : { fixed, parts };
}

function addPlan(acc: { fixed: number; parts: CostPart[] }, plan: CostPlan, wrapSpread = false): void {
  if (typeof plan === "number") {
    acc.fixed += plan;
  } else if (wrapSpread) {
    acc.parts.push({ kind: "spread", target: plan });
  } else {
    acc.fixed += plan.fixed;
    acc.parts.push(...plan.parts);
  }
}

function planRequestedCost(schema: GraphQLSchema, document: DocumentNode, operationName: string | null): PlannedCost {
  const op = getOperation(document, operationName);
  if (!op) return null;
  const fragments = fragmentsOf(document);
  const memo = new Map<string, CostPlan>();
  const queryType = schema.getQueryType();
  const hasNodesField = Boolean(queryType?.getFields().nodes);
  const defaultVars: Vars = Object.fromEntries(
    (op.variableDefinitions ?? []).flatMap((d) => (d.defaultValue?.kind === Kind.INT ? [[d.variable.name.value, Number(d.defaultValue.value)]] : [])),
  );

  const spreadPlan = (
    key: string,
    name: string,
    seen: ReadonlySet<string>,
    build: (def: FragmentDefinitionNode, next: ReadonlySet<string>) => CostPlan,
  ): CostPlan => {
    const def = fragments.get(name);
    if (!def || seen.has(name)) return 0;
    const cacheKey = `${key}:${name}`;
    let planned = memo.get(cacheKey);
    if (planned === undefined) {
      planned = build(def, new Set([...seen, name]));
      memo.set(cacheKey, planned);
    }
    return planned;
  };

  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined, seen: ReadonlySet<string>, isRootMutation = false): CostPlan => {
    const acc = { fixed: 0, parts: [] as CostPart[] };
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value.startsWith("__")) {
          acc.fixed += sel.selectionSet ? INTROSPECTION_COST[sel.name.value] ?? 1 : 0;
          continue;
        }
        const def = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        const named = def ? getNamedType(def.type) : undefined;
        const composite = named && isCompositeType(named) ? named : undefined;
        if (!sel.selectionSet) {
          if (isRootMutation) acc.fixed += 10;
          continue;
        }
        if (composite && isConnection(composite)) {
          const base = isRootMutation ? 10 : 2;
          const item = connectionChildPlan(sel.selectionSet, composite, seen);
          const dynamicSize = pageSizeReadsVariable(sel.arguments);
          if (!dynamicSize && typeof item === "number") {
            acc.fixed += base + requestedPageSize(sel.arguments, {}) * item;
          } else {
            acc.parts.push({
              kind: "conn",
              base,
              args: dynamicSize ? sel.arguments : undefined,
              size: dynamicSize ? null : requestedPageSize(sel.arguments, {}),
              item,
            });
          }
        } else {
          const base = isRootMutation ? 10 : 1;
          const inner = walk(sel.selectionSet, composite, seen);
          if (hasNodesField && queryType && parent === queryType && sel.name.value === "nodes") {
            acc.parts.push({ kind: "nodes", base, parent, node: sel, inner });
          } else if (typeof inner === "number") {
            acc.fixed += base + inner;
          } else {
            acc.fixed += base + inner.fixed;
            acc.parts.push(...inner.parts);
          }
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const type = sel.typeCondition ? (schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent;
        addPlan(acc, walk(sel.selectionSet, type, seen, isRootMutation));
      } else {
        const inner = spreadPlan(isRootMutation ? "mutation" : "set", sel.name.value, seen, (def, next) =>
          walk(def.selectionSet, schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined, next, isRootMutation));
        addPlan(acc, inner, true);
      }
    }
    return mergePlan(acc.fixed, acc.parts);
  };

  const connectionChildPlan = (set: SelectionSetNode, connType: GraphQLCompositeType, seen: ReadonlySet<string>): CostPlan => {
    const acc = { fixed: 0, parts: [] as CostPart[] };
    const fields = "getFields" in connType ? connType.getFields() : {};
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value === "edges" && sel.selectionSet && fields.edges) {
          const edgeType = getNamedType(fields.edges.type);
          if (isCompositeType(edgeType)) addPlan(acc, edgeChildPlan(sel.selectionSet, edgeType, seen));
        } else if (sel.name.value === "nodes" && sel.selectionSet && fields.nodes) {
          const nodeType = getNamedType(fields.nodes.type);
          if (isCompositeType(nodeType)) {
            acc.fixed += 1;
            addPlan(acc, walk(sel.selectionSet, nodeType, seen));
          }
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        addPlan(acc, connectionChildPlan(sel.selectionSet, connType, seen));
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const inner = spreadPlan("connection", sel.name.value, seen, (def, next) => connectionChildPlan(def.selectionSet, connType, next));
        addPlan(acc, inner, true);
      }
    }
    return mergePlan(acc.fixed, acc.parts);
  };

  const edgeChildPlan = (set: SelectionSetNode, edgeType: GraphQLCompositeType, seen: ReadonlySet<string>): CostPlan => {
    const acc = { fixed: 0, parts: [] as CostPart[] };
    const fields = "getFields" in edgeType ? edgeType.getFields() : {};
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD && sel.name.value === "node" && sel.selectionSet && fields.node) {
        const nodeType = getNamedType(fields.node.type);
        if (isCompositeType(nodeType)) {
          acc.fixed += 1;
          addPlan(acc, walk(sel.selectionSet, nodeType, seen));
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        addPlan(acc, edgeChildPlan(sel.selectionSet, edgeType, seen));
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const inner = spreadPlan("edge", sel.name.value, seen, (def, next) => edgeChildPlan(def.selectionSet, edgeType, next));
        addPlan(acc, inner, true);
      }
    }
    if (acc.parts.length === 0) return acc.fixed || 1;
    return mergePlan(acc.fixed, acc.parts);
  };

  const root = op.operation === "query" ? queryType : op.operation === "mutation" ? schema.getMutationType() : undefined;
  return { op, defaultVars, plan: walk(op.selectionSet, root ?? undefined, new Set(), op.operation === "mutation") };
}

/** Static requested cost of an operation before any resolver runs. */
export function requestedCostOf(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName: string | null,
  variables: Vars,
): number {
  const planned = derived(schema, document, "admin-requested-cost", operationName, () => planRequestedCost(schema, document, operationName));
  if (!planned) return 0;
  if (typeof planned.plan === "number") return Math.max(1, planned.plan);

  const given: Vars = { ...planned.defaultVars, ...variables };
  let coercedVars: ReturnType<typeof getVariableValues>["variableValues"] | undefined;
  let didCoerce = false;
  const getVars = () => {
    if (!didCoerce) {
      didCoerce = true;
      coercedVars = getVariableValues(schema, planned.op.variableDefinitions ?? [], variables).variableValues;
    }
    return coercedVars;
  };
  const spreadMemo = new Map<CostPlan, number>();
  const evalPlan = (plan: CostPlan): number => {
    if (typeof plan === "number") return plan;
    let total = plan.fixed;
    for (const part of plan.parts) {
      if (part.kind === "conn") {
        const size = part.size ?? requestedPageSize(part.args, given);
        total += part.base + size * evalPlan(part.item);
      } else if (part.kind === "nodes") {
        const ids = nodesAsked(schema, part.parent, part.node, getVars()) ?? 1;
        total += ids * (part.base + evalPlan(part.inner));
      } else {
        let cached = spreadMemo.get(part.target);
        if (cached === undefined) spreadMemo.set(part.target, (cached = evalPlan(part.target)));
        total += cached;
      }
    }
    return total;
  };
  return Math.max(1, evalPlan(planned.plan));
}

/** Actual cost derived from the executed GraphQL `data` tree, always bounded by `requestedCost`. */
export function actualCostOf(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName: string | null,
  data: Record<string, unknown> | null | undefined,
  requestedCost: number,
): number {
  const op = getOperation(document, operationName);
  if (!op || !data) return Math.min(requestedCost, requestedCost > 0 ? 1 : 0);
  const fragments = fragmentsOf(document);
  // A spread costs the same each time it meets the same object of the answer, so each is counted once per object.
  const memos = new WeakMap<object, Map<string, number>>();
  const memoOf = (value: object): Map<string, number> => {
    let memo = memos.get(value);
    if (!memo) memos.set(value, (memo = new Map()));
    return memo;
  };

  const walkValue = (value: unknown, set: SelectionSetNode, parent: GraphQLCompositeType | undefined, seen: ReadonlySet<string>, isRootMutation = false): number => {
    if (value == null || typeof value !== "object") return 0;
    if (Array.isArray(value)) {
      let sum = 0;
      for (const item of value) sum += 1 + walkValue(item, set, parent, seen);
      return sum;
    }
    const obj = value as Record<string, unknown>;
    let cost = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const responseKey = sel.alias?.value ?? sel.name.value;
        const fieldVal = obj[responseKey];
        if (!sel.selectionSet) {
          if (isRootMutation) cost += 10;
          continue;
        }
        if (fieldVal == null) {
          if (isRootMutation) cost += 10;
          continue;
        }
        if (sel.name.value.startsWith("__")) { cost += INTROSPECTION_COST[sel.name.value] ?? 1; continue; }
        const def = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        const named = def ? getNamedType(def.type) : undefined;
        const composite = named && isCompositeType(named) ? named : undefined;
        if (composite && isConnection(composite)) {
          cost += (isRootMutation ? 10 : 2) + walkConnection(fieldVal as Record<string, unknown>, sel.selectionSet, composite, seen);
        } else if (Array.isArray(fieldVal)) {
          cost += (isRootMutation ? 10 : 0) + walkValue(fieldVal, sel.selectionSet, composite, seen);
        } else {
          cost += (isRootMutation ? 10 : 1) + walkValue(fieldVal, sel.selectionSet, composite, seen);
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const type = sel.typeCondition ? (schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent;
        cost += walkValue(obj, sel.selectionSet, type, seen, isRootMutation);
      } else {
        cost += spreadCost(memoOf(obj), isRootMutation ? "mutation" : "set", fragments, sel.name.value, seen, (def, next) =>
          walkValue(obj, def.selectionSet, schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined, next, isRootMutation));
      }
    }
    return cost;
  };

  const walkEdge = (edge: Record<string, unknown>, set: SelectionSetNode, edgeType: GraphQLCompositeType, seen: ReadonlySet<string>): number => {
    const fields = "getFields" in edgeType ? edgeType.getFields() : {};
    let cost = 0;
    let sawNode = false;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD && sel.name.value === "node" && sel.selectionSet && fields.node) {
        sawNode = true;
        const nodeType = getNamedType(fields.node.type);
        const nodeKey = sel.alias?.value ?? "node";
        cost += 1 + walkValue(edge[nodeKey], sel.selectionSet, isCompositeType(nodeType) ? nodeType : undefined, seen);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const inner = walkEdge(edge, sel.selectionSet, edgeType, seen);
        if (inner > 0) { sawNode = true; cost += inner; }
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const inner = spreadCost(memoOf(edge), "edge", fragments, sel.name.value, seen, (def, next) => walkEdge(edge, def.selectionSet, edgeType, next));
        if (inner > 0) { sawNode = true; cost += inner; }
      }
    }
    return sawNode ? cost : 1;
  };

  const walkConnection = (conn: Record<string, unknown>, set: SelectionSetNode, connType: GraphQLCompositeType, seen: ReadonlySet<string>): number => {
    let cost = 0;
    const fields = "getFields" in connType ? connType.getFields() : {};
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (!sel.selectionSet) continue;
        const responseKey = sel.alias?.value ?? sel.name.value;
        const val = conn[responseKey];
        if (sel.name.value === "edges" && Array.isArray(val) && fields.edges) {
          const edgeType = getNamedType(fields.edges.type);
          for (const edge of val) {
            if (edge && typeof edge === "object" && isCompositeType(edgeType)) {
              cost += walkEdge(edge as Record<string, unknown>, sel.selectionSet, edgeType, seen);
            } else {
              cost += 1;
            }
          }
        } else if (sel.name.value === "nodes" && Array.isArray(val) && fields.nodes) {
          const nodeType = getNamedType(fields.nodes.type);
          for (const node of val) {
            cost += 1 + walkValue(node, sel.selectionSet, isCompositeType(nodeType) ? nodeType : undefined, seen);
          }
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        cost += walkConnection(conn, sel.selectionSet, connType, seen);
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        cost += spreadCost(memoOf(conn), "connection", fragments, sel.name.value, seen, (def, next) => walkConnection(conn, def.selectionSet, connType, next));
      }
    }
    return cost;
  };

  const root = op.operation === "query" ? schema.getQueryType() : op.operation === "mutation" ? schema.getMutationType() : undefined;
  const actual = walkValue(data, op.selectionSet, root ?? undefined, new Set(), op.operation === "mutation");
  return Math.min(requestedCost, Math.max(requestedCost > 0 ? 1 : 0, actual));
}

type Bucket = { available: number; updatedAt: number };

/** Per-caller leaky-bucket throttle with Shopify Admin GraphQL cost semantics. */
export class CostThrottle {
  readonly maximumAvailable: number;
  readonly restoreRate: number;
  readonly maxSingleQueryCost: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(opts: CostThrottleOptions = {}) {
    this.maximumAvailable = opts.maximumAvailable ?? ADMIN_BUCKET_MAX;
    this.restoreRate = opts.restoreRate ?? ADMIN_RESTORE_RATE;
    this.maxSingleQueryCost = opts.maxSingleQueryCost ?? ADMIN_MAX_SINGLE_QUERY_COST;
    this.#maxKeys = opts.maxKeys ?? 1000;
    this.#now = opts.now ?? Date.now;
  }

  #refill(key: string): Bucket {
    const now = this.#now();
    const existing = this.#buckets.get(key);
    if (!existing) {
      const fresh: Bucket = { available: this.maximumAvailable, updatedAt: now };
      this.#touch(key, fresh);
      return fresh;
    }
    const elapsedSec = Math.max(0, (now - existing.updatedAt) / 1000);
    const available = Math.min(this.maximumAvailable, existing.available + elapsedSec * this.restoreRate);
    const updated: Bucket = { available, updatedAt: now };
    this.#touch(key, updated);
    return updated;
  }

  #touch(key: string, bucket: Bucket): void {
    this.#buckets.delete(key);
    this.#buckets.set(key, bucket);
    while (this.#buckets.size > this.#maxKeys) {
      this.#buckets.delete(this.#buckets.keys().next().value!);
    }
  }

  #status(available: number): ThrottleStatus {
    return {
      maximumAvailable: this.maximumAvailable,
      currentlyAvailable: Math.floor(available),
      restoreRate: this.restoreRate,
    };
  }

  /** Checks single-query cap and bucket availability; reserves `requestedCost` if allowed. */
  tryConsume(key: string, requestedCost: number):
    | { ok: true }
    | { ok: false; code: "MAX_COST_EXCEEDED" | "THROTTLED"; message: string; cost: CostExtension } {
    const bucket = this.#refill(key);
    if (requestedCost > this.maxSingleQueryCost) {
      return {
        ok: false,
        code: "MAX_COST_EXCEEDED",
        message: `Query cost is ${requestedCost}, which exceeds the single query max cost limit (${this.maxSingleQueryCost}).`,
        cost: { requestedQueryCost: requestedCost, actualQueryCost: null, throttleStatus: this.#status(bucket.available) },
      };
    }
    if (requestedCost > bucket.available) {
      return {
        ok: false,
        code: "THROTTLED",
        message: "Throttled",
        cost: { requestedQueryCost: requestedCost, actualQueryCost: null, throttleStatus: this.#status(bucket.available) },
      };
    }
    bucket.available = Math.max(0, bucket.available - requestedCost);
    this.#touch(key, bucket);
    return { ok: true };
  }

  /** Refunds the unused portion (`requestedCost - actualCost`) after execution and returns Shopify's `extensions.cost`. */
  finish(key: string, requestedCost: number, actualCost: number): CostExtension {
    const bucket = this.#refill(key);
    const refund = Math.max(0, requestedCost - actualCost);
    bucket.available = Math.min(this.maximumAvailable, bucket.available + refund);
    this.#touch(key, bucket);
    return {
      requestedQueryCost: requestedCost,
      actualQueryCost: actualCost,
      throttleStatus: this.#status(bucket.available),
    };
  }
}
