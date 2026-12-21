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
import type { ArgumentNode, DocumentNode, FragmentDefinitionNode, GraphQLCompositeType, GraphQLSchema, OperationDefinitionNode, SelectionSetNode } from "graphql";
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

/** Static requested cost of an operation before any resolver runs. */
export function requestedCostOf(
  schema: GraphQLSchema,
  document: DocumentNode,
  operationName: string | null,
  variables: Vars,
): number {
  const op = getOperation(document, operationName);
  if (!op) return 0;
  const fragments = fragmentsOf(document);
  const memo = new Map<string, number>();
  const { variableValues } = getVariableValues(schema, op.variableDefinitions ?? [], variables);
  // A variable the caller leaves out stands for its declared default, as in execution.
  const given: Vars = {
    ...Object.fromEntries((op.variableDefinitions ?? []).flatMap((d) => (d.defaultValue?.kind === Kind.INT ? [[d.variable.name.value, Number(d.defaultValue.value)]] : []))),
    ...variables,
  };

  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined, seen: ReadonlySet<string>, isRootMutation = false): number => {
    let cost = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value.startsWith("__")) {
          cost += sel.selectionSet ? INTROSPECTION_COST[sel.name.value] ?? 1 : 0;
          continue;
        }
        const def = parent && "getFields" in parent ? parent.getFields()[sel.name.value] : undefined;
        const named = def ? getNamedType(def.type) : undefined;
        const composite = named && isCompositeType(named) ? named : undefined;
        if (!sel.selectionSet) {
          if (isRootMutation) cost += 10;
          continue;
        }
        if (composite && isConnection(composite)) {
          // Connection itself costs 2; child node/edge selection cost multiplies by requested page size.
          const itemCost = connectionChildCost(sel.selectionSet, composite, seen);
          cost += (isRootMutation ? 10 : 2) + requestedPageSize(sel.arguments, given) * itemCost;
        } else {
          // `nodes(ids:)` is one object for each id, each with what is selected on it.
          const ids = nodesAsked(schema, parent, sel, variableValues);
          cost += (ids ?? 1) * ((isRootMutation ? 10 : 1) + walk(sel.selectionSet, composite, seen));
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const type = sel.typeCondition ? (schema.getType(sel.typeCondition.name.value) as GraphQLCompositeType | undefined) : parent;
        cost += walk(sel.selectionSet, type, seen, isRootMutation);
      } else {
        cost += spreadCost(memo, isRootMutation ? "mutation" : "set", fragments, sel.name.value, seen, (def, next) =>
          walk(def.selectionSet, schema.getType(def.typeCondition.name.value) as GraphQLCompositeType | undefined, next, isRootMutation));
      }
    }
    return cost;
  };

  /** Cost of one item inside a connection (edges { node { ... } } and/or nodes { ... }). */
  const connectionChildCost = (set: SelectionSetNode, connType: GraphQLCompositeType, seen: ReadonlySet<string>): number => {
    let perItem = 0;
    const fields = "getFields" in connType ? connType.getFields() : {};
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value === "edges" && sel.selectionSet && fields.edges) {
          const edgeType = getNamedType(fields.edges.type);
          if (isCompositeType(edgeType)) perItem += edgeChildCost(sel.selectionSet, edgeType, seen);
        } else if (sel.name.value === "nodes" && sel.selectionSet && fields.nodes) {
          const nodeType = getNamedType(fields.nodes.type);
          if (isCompositeType(nodeType)) perItem += 1 + walk(sel.selectionSet, nodeType, seen);
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        perItem += connectionChildCost(sel.selectionSet, connType, seen);
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        perItem += spreadCost(memo, "connection", fragments, sel.name.value, seen, (def, next) => connectionChildCost(def.selectionSet, connType, next));
      }
    }
    return perItem;
  };

  const edgeChildCost = (set: SelectionSetNode, edgeType: GraphQLCompositeType, seen: ReadonlySet<string>): number => {
    let cost = 0;
    const fields = "getFields" in edgeType ? edgeType.getFields() : {};
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD && sel.name.value === "node" && sel.selectionSet && fields.node) {
        const nodeType = getNamedType(fields.node.type);
        if (isCompositeType(nodeType)) cost += 1 + walk(sel.selectionSet, nodeType, seen);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        cost += edgeChildCost(sel.selectionSet, edgeType, seen);
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        cost += spreadCost(memo, "edge", fragments, sel.name.value, seen, (def, next) => edgeChildCost(def.selectionSet, edgeType, next));
      }
    }
    return cost || 1;
  };

  const root = op.operation === "query" ? schema.getQueryType() : op.operation === "mutation" ? schema.getMutationType() : undefined;
  const total = walk(op.selectionSet, root ?? undefined, new Set(), op.operation === "mutation");
  return Math.max(1, total);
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
