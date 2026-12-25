// The query or mutation a bulk operation runs, checked before it is stored and turned into the pages the worker asks for.
//
// A bulk query (Shopify's rules): one operation, a query, with no variables; one top-level field, a connection; at most 5 connections in all and
// connections nested at most 2 deep. A nested connection is a field of its parent's node, so the worker can page it again through node(id:).
// An app's token is held to the scope guard's rule for every field (src/apps/guard.ts fieldNeed) at submission, with Shopify's ACCESS_DENIED words.
//
// The worker reads the root connection a page at a time: the same field with `first` and `after` set and `pageInfo` asked for. A parent's nested
// connections come with it, a page each; a child connection with more pages is read on through `node(id: <parent>)`.
import { Kind, OperationTypeNode, getNamedType, isInterfaceType, isObjectType, parse, validate } from "graphql";
import type {
  DocumentNode, FieldNode, FragmentDefinitionNode, GraphQLField, GraphQLNamedType, GraphQLSchema, OperationDefinitionNode, SelectionNode, SelectionSetNode,
} from "graphql";
import { accessDenied, fieldNeed } from "../apps/guard.ts";
import { satisfies } from "../apps/scopes.ts";

export const MAX_CONNECTIONS = 5;
export const MAX_NESTING = 2;
/** The alias the worker reads a parent's id under when the query did not ask for it. */
export const PARENT_ID = "bulkOperationParentId";

/** A nested connection: read with its parent, and paged on through node(id:). */
export type ChildConnection = { key: string; field: FieldNode; nodeSelections: readonly SelectionNode[] };
/** What the worker runs: the root connection, the selections of each of its nodes, and the connections nested in them. */
export type QueryPlan = {
  root: { key: string; field: FieldNode; nodeType: string; nodeSelections: readonly SelectionNode[] };
  children: readonly ChildConnection[];
  /** Whether the query asked for the parent's id; when not, the worker asks for it under PARENT_ID and leaves it out of the line. */
  selectsId: boolean;
};
export type Refusal = { message: string; code: string };
type Checked<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

const refuse = <T>(message: string, code = "INVALID"): Checked<T> => ({ ok: false, refusal: { message, code } });
const PAGING_ARGS = new Set(["first", "last", "after", "before"]);
const keyOf = (f: FieldNode) => f.alias?.value ?? f.name.value;
const isConnection = (t: GraphQLNamedType) => isObjectType(t) && t.name.endsWith("Connection") && Boolean(t.getFields().edges ?? t.getFields().nodes);
type Composite = { name: string; getFields(): Record<string, GraphQLField<unknown, unknown>> };
const fieldsOf = (t: GraphQLNamedType | null | undefined): Composite | null => (t && (isObjectType(t) || isInterfaceType(t)) ? t : null);

function hasProtoAlias(set: SelectionSetNode | undefined): boolean {
  for (const s of set?.selections ?? []) {
    if (s.kind === Kind.FIELD && s.alias?.value === "__proto__") return true;
    if ("selectionSet" in s && s.selectionSet && hasProtoAlias(s.selectionSet)) return true;
  }
  return false;
}

/** The single operation of `text`, its fragments spread in place. A syntax error or a second operation is a refusal. */
function operationOf(text: string): Checked<OperationDefinitionNode> & { document?: DocumentNode } {
  let document: DocumentNode;
  try {
    document = parse(text);
  } catch (error) {
    return refuse((error as Error).message);
  }
  const operations = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1) return refuse("A bulk operation must contain exactly one operation.");
  const fragments = new Map(document.definitions.filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION).map((f) => [f.name.value, f]));
  const inline = (set: SelectionSetNode, seen: ReadonlySet<string>): SelectionSetNode => ({
    ...set,
    selections: set.selections.map((s): SelectionNode => {
      if (s.kind === Kind.FRAGMENT_SPREAD) {
        const fragment = fragments.get(s.name.value);
        if (!fragment || seen.has(s.name.value)) return s;
        return { kind: Kind.INLINE_FRAGMENT, typeCondition: fragment.typeCondition, directives: s.directives, selectionSet: inline(fragment.selectionSet, new Set([...seen, s.name.value])) };
      }
      return s.selectionSet ? { ...s, selectionSet: inline(s.selectionSet, seen) } as SelectionNode : s;
    }),
  });
  const selectionSet = inline(operations[0].selectionSet, new Set());
  if (hasProtoAlias(selectionSet)) return refuse('Field alias "__proto__" is not allowed in bulk operations.');
  return { ok: true, value: { ...operations[0], selectionSet }, document };
}

/** The fields of a selection set, inline fragments opened. */
const fieldsIn = (set: SelectionSetNode | undefined): FieldNode[] =>
  (set?.selections ?? []).flatMap((s) => s.kind === Kind.FIELD ? [s] : s.kind === Kind.INLINE_FRAGMENT ? fieldsIn(s.selectionSet) : []);

/** Walks every field with its parent type: the first field an app's scopes do not open, and how many connections there are and how deep they nest. */
function survey(schema: GraphQLSchema, op: OperationDefinitionNode, root: Composite, scopes: ReadonlySet<string> | undefined) {
  let connections = 0;
  let depth = 0;
  let denied: Refusal | null = null;
  const walk = (set: SelectionSetNode | undefined, parent: Composite, level: number) => {
    for (const s of set?.selections ?? []) {
      if (s.kind === Kind.INLINE_FRAGMENT) {
        walk(s.selectionSet, fieldsOf(s.typeCondition ? schema.getType(s.typeCondition.name.value) : null) ?? parent, level);
        continue;
      }
      if (s.kind !== Kind.FIELD) continue;
      if (s.alias?.value === "__proto__") {
        if (!denied) denied = { message: 'Field alias "__proto__" is not allowed in bulk operations.', code: "INVALID" };
        continue;
      }
      if (s.name.value.startsWith("__")) continue;
      const def = parent.getFields()[s.name.value];
      if (!def) continue;
      const need = fieldNeed(parent.name, def);
      if (scopes && need.length && !satisfies(scopes, need) && !denied) denied = { message: accessDenied(s.name.value, need).message, code: "INVALID" };
      const named = getNamedType(def.type);
      const conn = isConnection(named);
      if (conn) { connections++; depth = Math.max(depth, level + 1); }
      const next = fieldsOf(named);
      if (next) walk(s.selectionSet, next, level + (conn ? 1 : 0));
    }
  };
  walk(op.selectionSet, root, 0);
  return { connections, depth, denied: denied as Refusal | null };
}

/** A connection's node selections, from `edges { node { … } }` and `nodes { … }` alike, and the type of its nodes. */
function nodesOf(field: FieldNode, connType: Composite): { selections: SelectionNode[]; type: Composite } | null {
  const edgeType = fieldsOf(getNamedType(connType.getFields().edges?.type ?? connType.getFields().nodes.type));
  const nodeType = fieldsOf(connType.getFields().nodes ? getNamedType(connType.getFields().nodes.type) : getNamedType(edgeType!.getFields().node.type));
  if (!nodeType) return null;
  const selections: SelectionNode[] = [];
  for (const f of fieldsIn(field.selectionSet)) {
    if (f.name.value === "nodes") selections.push(...(f.selectionSet?.selections ?? []));
    if (f.name.value === "edges") for (const n of fieldsIn(f.selectionSet)) if (n.name.value === "node") selections.push(...(n.selectionSet?.selections ?? []));
  }
  return selections.length ? { selections, type: nodeType } : null;
}

/** Checks a bulk query and plans how the worker reads it. `scopes` is an app's grant (none for a staff or agent key, which governance decides for). */
export function planBulkQuery(schema: GraphQLSchema, text: string, scopes?: ReadonlySet<string>): Checked<QueryPlan> {
  const parsed = operationOf(text);
  if (!parsed.ok) return parsed;
  const op = parsed.value;
  if (op.operation === "mutation") return refuse("Bulk queries cannot contain mutations. Use bulkOperationRunMutation to run a mutation in bulk.");
  if (op.operation !== "query") return refuse(`Bulk queries cannot contain ${op.operation}s.`);
  const invalid = validate(schema, parsed.document!);
  if (invalid.length) return refuse(invalid[0].message);
  if (op.variableDefinitions?.length) return refuse("Bulk queries cannot take variables.");
  const queryRoot = schema.getQueryType()!;
  const top = fieldsIn(op.selectionSet).filter((f) => !f.name.value.startsWith("__"));
  if (top.length !== 1) return refuse("Bulk queries must contain only one top-level field.");
  const rootDef = queryRoot.getFields()[top[0].name.value];
  const rootType = getNamedType(rootDef.type);
  if (!isConnection(rootType)) return refuse("Bulk queries must contain at least one connection, as their top-level field.");
  const { connections, depth, denied } = survey(schema, op, queryRoot, scopes);
  if (denied) return { ok: false, refusal: denied };
  if (connections > MAX_CONNECTIONS) return refuse(`Bulk queries cannot contain more than ${MAX_CONNECTIONS} connections.`);
  if (depth > MAX_NESTING) return refuse(`Bulk queries cannot contain connections with a nesting depth greater than ${MAX_NESTING}.`);
  const root = nodesOf(top[0], fieldsOf(rootType)!);
  if (!root) return refuse("A bulk query's connection must select edges { node { … } } or nodes { … }.");

  const children: ChildConnection[] = [];
  const own: SelectionNode[] = [];
  for (const s of root.selections) {
    const def = s.kind === Kind.FIELD ? root.type.getFields()[s.name.value] : undefined;
    if (s.kind === Kind.FIELD && def && isConnection(getNamedType(def.type))) {
      const nodes = nodesOf(s, fieldsOf(getNamedType(def.type))!);
      if (!nodes) return refuse(`The ${s.name.value} connection must select edges { node { … } } or nodes { … }.`);
      children.push({ key: keyOf(s), field: s, nodeSelections: nodes.selections });
    } else own.push(s);
  }
  // A connection nested anywhere but on the parent's node itself (inside another object, or a fragment) cannot be paged on from its parent's id.
  if (children.length !== connections - 1) return refuse("A nested connection must be a field of its parent's node.");
  if (children.length && !root.type.getFields().id) return refuse(`${root.type.name} has no id to nest connections under.`);
  if (new Set(children.map((c) => c.key)).size !== children.length) return refuse("Each nested connection needs its own name (use an alias).");
  const selectsId = fieldsIn({ kind: Kind.SELECTION_SET, selections: own }).some((f) => f.name.value === "id" && !f.alias);
  return { ok: true, value: { root: { key: keyOf(top[0]), field: top[0], nodeType: root.type.name, nodeSelections: own }, children, selectsId } };
}

/** Checks a bulk mutation: one mutation with one top-level field, never another bulk operation; an app's token needs that mutation's scopes. */
export function checkBulkMutation(schema: GraphQLSchema, text: string, scopes?: ReadonlySet<string>): Checked<DocumentNode> {
  const parsed = operationOf(text);
  if (!parsed.ok) return refuse(parsed.refusal.message, "INVALID_MUTATION");
  if (parsed.value.operation !== "mutation") return refuse("A bulk mutation must be a mutation operation.", "INVALID_MUTATION");
  const invalid = validate(schema, parsed.document!);
  if (invalid.length) return refuse(invalid[0].message, "INVALID_MUTATION");
  const top = fieldsIn(parsed.value.selectionSet).filter((f) => !f.name.value.startsWith("__"));
  if (top.length !== 1) return refuse("A bulk mutation must contain exactly one top-level mutation field.", "INVALID_MUTATION");
  if (/^(bulkOperation|stagedUploads)/.test(top[0].name.value)) return refuse(`${top[0].name.value} cannot run in bulk.`, "INVALID_MUTATION");
  const { denied } = survey(schema, parsed.value, schema.getMutationType()!, scopes);
  if (denied) return refuse(denied.message, "INVALID_MUTATION");
  return { ok: true, value: parsed.document! };
}

// ---- the documents the worker runs ----------------------------------------------------------------------------------------------------------

const name = (value: string) => ({ kind: Kind.NAME, value }) as const;
const plainField = (field: string, selections?: SelectionNode[], alias?: string): FieldNode => ({
  kind: Kind.FIELD, name: name(field), ...(alias ? { alias: name(alias) } : {}), ...(selections ? { selectionSet: { kind: Kind.SELECTION_SET, selections } } : {}),
});
const PAGE_INFO = plainField("pageInfo", [plainField("hasNextPage"), plainField("endCursor")]);

/** A connection field asking for one page: its own arguments but the paging ones, then `first` and `after`; edges { node } and pageInfo. */
function paged(field: FieldNode, nodeSelections: readonly SelectionNode[], size: number, after: string | null): FieldNode {
  return {
    ...field,
    arguments: [
      ...(field.arguments ?? []).filter((a) => !PAGING_ARGS.has(a.name.value)),
      { kind: Kind.ARGUMENT, name: name("first"), value: { kind: Kind.INT, value: String(size) } },
      ...(after === null ? [] : [{ kind: Kind.ARGUMENT, name: name("after"), value: { kind: Kind.STRING, value: after } } as const]),
    ],
    selectionSet: { kind: Kind.SELECTION_SET, selections: [plainField("edges", [plainField("node", [...nodeSelections])]), PAGE_INFO] },
  };
}

const queryOf = (selections: SelectionNode[]): DocumentNode => ({
  kind: Kind.DOCUMENT,
  definitions: [{ kind: Kind.OPERATION_DEFINITION, operation: OperationTypeNode.QUERY, selectionSet: { kind: Kind.SELECTION_SET, selections } }],
});

/** One page of the root connection, each node with the first page of each nested connection. */
export function rootPage(plan: QueryPlan, size: number, after: string | null): DocumentNode {
  const nodeSelections = [
    ...plan.root.nodeSelections,
    ...(plan.children.length && !plan.selectsId ? [plainField("id", undefined, PARENT_ID)] : []),
    ...plan.children.map((c) => paged(c.field, c.nodeSelections, size, null)),
  ];
  return queryOf([paged(plan.root.field, nodeSelections, size, after)]);
}

/** The next page of one parent's nested connection. */
export function childPage(plan: QueryPlan, child: ChildConnection, parentId: string, size: number, after: string): DocumentNode {
  const inline: SelectionNode = { kind: Kind.INLINE_FRAGMENT, typeCondition: { kind: Kind.NAMED_TYPE, name: name(plan.root.nodeType) }, selectionSet: { kind: Kind.SELECTION_SET, selections: [paged(child.field, child.nodeSelections, size, after)] } };
  return queryOf([{ ...plainField("node", [inline]), arguments: [{ kind: Kind.ARGUMENT, name: name("id"), value: { kind: Kind.STRING, value: parentId } }] }]);
}
