// Admin reads include drafts. Merchant definitions have no app owner column, so app-reserved
// types are never resolved by handle, type, global ID, or connection.
import { and, count, eq, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { jsonValue } from "../content/values.ts";
import { definitionType, typedValidations } from "../content/validations.ts";
import { UserError } from "../admin/input.ts";
import { checkFieldFilter, displayName, metaobjectFilterKind, readMetaobjects } from "../content/data.ts";
import type { MetaobjectDefinition, MetaobjectRow } from "../content/data.ts";
import { readMetaobjectDefinitionViews } from "../content/definition-reads.ts";
import { SECTION_DEFINITIONS } from "../content/sections/definitions.ts";
import { metaobjectDefinitions as definitions, metaobjects as entries } from "../db/schema.ts";
import type { FieldDefinition } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { emptyConnection, paginate, paginateInSql } from "./paging.ts";
import type { PageArgs, PageSort } from "./paging.ts";
import type { CompareOp } from "./search.ts";
import { anyTextMatches, dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

type Handle = { type: string; handle: string };
type Resolver = (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown;
const visible = (type: string) => !type.startsWith("$app:") && !type.startsWith("app--");

async function findDefinition(ctx: AdminGraphqlCtx, by: { type: string } | { id: string }) {
  const id = "id" in by ? parseTypedGid(by.id, "MetaobjectDefinition") : null;
  if ("id" in by && !id) return null;
  const condition = "type" in by ? eq(definitions.type, by.type)
    : id?.kind === "legacy" ? eq(definitions.legacyId, id.legacyId) : eq(definitions.id, id!.id);
  const [def] = await ctx.db.select().from(definitions).where(and(eq(definitions.orgId, ctx.orgId), condition));
  return def && visible(def.type) ? def : null;
}

async function findEntry(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "Metaobject");
  if (!id) return null;
  const [match] = await ctx.db.select({ row: entries, definition: definitions }).from(entries)
    .innerJoin(definitions, and(eq(entries.orgId, definitions.orgId), eq(entries.definitionId, definitions.id)))
    .where(and(eq(entries.orgId, ctx.orgId), id.kind === "legacy" ? eq(entries.legacyId, id.legacyId) : eq(entries.id, id.id)));
  return match && visible(match.definition.type) ? match : null;
}

function definitionNode(ctx: AdminGraphqlCtx, def: MetaobjectDefinition, entriesCount?: number) {
  return {
    __typename: "MetaobjectDefinition", id: gid("MetaobjectDefinition", def.legacyId),
    type: def.type, name: def.name, description: def.description, displayNameKey: def.displayNameKey,
    createdAt: iso(def.createdAt), updatedAt: iso(def.updatedAt),
    access: { storefront: def.storefrontAccess ? "PUBLIC_READ" : "NONE" },
    capabilities: { publishable: { enabled: def.publishable } },
    fieldDefinitions: def.fieldDefinitions.map(fieldDefinition),
    metaobjectsCount: entriesCount ?? (async () => {
      const [row] = await ctx.db.select({ n: count() }).from(entries).where(and(eq(entries.orgId, ctx.orgId), eq(entries.definitionId, def.id)));
      return row.n;
    }),
  };
}

function fieldDefinition(field: FieldDefinition) {
  const type = definitionType(field.type);
  const eligible = metaobjectFilterKind(field.type) !== null;
  const enabled = eligible && !!field.capabilities?.adminFilterable?.enabled;
  return {
    ...field, type, required: field.required ?? false, validations: typedValidations(type, field.validations),
    capabilities: { adminFilterable: { eligible, enabled } },
  };
}

function entryNode(def: MetaobjectDefinition, row: MetaobjectRow) {
  const fields = def.fieldDefinitions.map(field => {
    const { key, type } = field;
    const value = Object.hasOwn(row.fields, key) ? row.fields[key] : null;
    return { key, type, value, definition: () => fieldDefinition(field), jsonValue: () => jsonValue(type, value) };
  });
  return {
    __typename: "Metaobject", id: gid("Metaobject", row.legacyId), type: def.type, handle: row.handle,
    createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), displayName: displayName(def, row),
    capabilities: { publishable: def.publishable ? { status: row.status.toUpperCase() } : null },
    fields, field: ({ key }: { key: string }) => fields.find((field) => field.key === key) ?? null,
    values: () => Object.fromEntries(fields.filter((field) => field.value !== null).map((field) => [field.key, field.jsonValue()])),
  };
}

export async function referencedMetaobjects(ctx: AdminGraphqlCtx, legacyIds: string[]) {
  const rows = await readMetaobjects(ctx.db, ctx.orgId, { legacyIds, all: true });
  return rows.filter(({ definition }) => visible(definition.type)).map(({ definition, row }) => entryNode(definition, row));
}

export async function resolveMetaobjectNode(ctx: AdminGraphqlCtx, rawId: string) {
  const match = await findEntry(ctx, rawId);
  return match ? entryNode(match.definition, match.row) : null;
}

export async function resolveMetaobjectDefinitionNode(ctx: AdminGraphqlCtx, rawId: string) {
  const def = await findDefinition(ctx, { id: rawId });
  return def ? definitionNode(ctx, def) : null;
}

// Search identifiers are folded to lowercase. Never guess between two keys differing only in case.
function fieldMatches(def: MetaobjectDefinition, key: string, op: CompareOp, value: string, prefix: boolean) {
  const matches = def.fieldDefinitions.filter((f) => f.key.toLowerCase() === key);
  const field = matches[0];
  if (matches.length !== 1 || !field?.capabilities?.adminFilterable?.enabled) return undefined;
  const kind = metaobjectFilterKind(field.type);
  if (!kind) return undefined;
  const stored = sql`(${entries.fields} ->> ${field.key}::text)`;
  const exists = op === "=" && !prefix && value === "*";

  // Entries store list values as JSON strings. Cast inside CASE because PostgreSQL can
  // evaluate a predicate before limiting rows to this definition and its field types.
  if (kind === "list") {
    if (op !== "=") return undefined;
    const list = sql`case when ${stored} is json array and pg_input_is_valid(${stored}, 'jsonb') then ${stored}::jsonb end`;
    const match = exists ? sql`true` : textMatches(sql`item.value`, value, prefix, true);
    return sql`exists (select 1 from jsonb_array_elements_text(${list}) as item(value) where ${match})`;
  }
  if (exists) return sql`nullif(${stored}, '') is not null`;
  switch (kind) {
    case "text":
      return op === "=" ? textMatches(stored, value, prefix, true) : undefined;
    case "boolean":
      return op === "=" && !prefix && /^(true|false)$/i.test(value) ? sql`${stored} = ${value.toLowerCase()}` : undefined;
    case "number": {
      if (prefix || !/^-?\d+(?:\.\d+)?$/.test(value)) return undefined;
      // Comparing through JS Number would collapse distinct 18-digit integers.
      const number = sql`case when pg_input_is_valid(${stored}, 'numeric') then ${stored}::numeric end`;
      return sql`${number} ${sql.raw(op)} ${value}::numeric`;
    }
    case "date": case "date_time": {
      if (prefix || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return undefined;
      const day = value.slice(0, 10);
      const parsed = new Date(day);
      if (!Number.isFinite(parsed.getTime()) || !parsed.toISOString().startsWith(day)) return undefined;
      if (kind === "date") return value === day ? sql`${stored} ${sql.raw(op)} ${day}` : undefined;
      const instant = sql`case when ${stored} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' then ${stored} else ${stored} || 'Z' end`;
      const timestamp = sql`case when pg_input_is_valid(${instant}, 'timestamptz') then (${instant})::timestamptz end`;
      const utc = value === day || /(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : value + "Z";
      return dateMatches(timestamp, op, utc);
    }
    default: return undefined;
  }
}

async function listEntries(ctx: AdminGraphqlCtx, args: SearchPageArgs & { type: string }) {
  const def = await findDefinition(ctx, { type: args.type });
  if (!def) return emptyConnection();
  const name = def.displayNameKey ? sql`coalesce(${entries.fields} ->> ${def.displayNameKey}::text, ${entries.handle})` : entries.handle;
  const scope = and(eq(entries.orgId, ctx.orgId), eq(entries.definitionId, def.id))!;
  const filter = searchInSql(args.query, (field, op, value, prefix) => {
    if (field.startsWith("fields.")) return fieldMatches(def, field.slice("fields.".length), op, value, prefix);
    switch (field) {
      case "id": return idMatches(entries.legacyId, entries.id, value, "Metaobject", op);
      case "created_at": return dateMatches(entries.createdAt, op, value);
      case "updated_at": return dateMatches(entries.updatedAt, op, value);
      case "display_name": return textMatches(name, value, prefix);
      case "handle": return textMatches(entries.handle, value, prefix, true);
      default: return undefined;
    }
  }, (value, prefix) => anyTextMatches([name, entries.handle], value, prefix));
  const sort: PageSort = { columns: [entries.legacyId] };
  switch (args.sortKey ?? "id") {
    case "type": case "id": break;
    case "display_name": sort.columns = [name, entries.legacyId]; break;
    case "updated_at": sort.columns = [entries.updatedAt, entries.legacyId]; break;
    default: throw new GraphQLError("Unknown metaobject sort key", { extensions: { code: "BAD_USER_INPUT" } });
  }
  return paginateInSql(ctx.db, entries, "Metaobject", scope, and(scope, filter), sort, args, (row) => entryNode(def, row));
}

export const metaobjectQueryResolvers: Record<string, Resolver> = {
  metaobject: (_parent, { id }, ctx) => resolveMetaobjectNode(ctx, id),
  metaobjectByHandle: async (_parent, { handle }: { handle: Handle }, ctx) => {
    if (!visible(handle.type)) return null;
    const [item] = await readMetaobjects(ctx.db, ctx.orgId, { ...handle, all: true });
    return item ? entryNode(item.definition, item.row) : null;
  },
  metaobjects: (_parent, args, ctx) => listEntries(ctx, args),
  metaobjectDefinition: (_parent, { id }, ctx) => resolveMetaobjectDefinitionNode(ctx, id),
  metaobjectDefinitionByType: async (_parent, { type }, ctx) => {
    const def = await findDefinition(ctx, { type });
    return def ? definitionNode(ctx, def) : null;
  },
  metaobjectDefinitions: async (_parent, args: PageArgs, ctx) => {
    const list = await readMetaobjectDefinitionViews(ctx.db, ctx.orgId);
    return paginate("MetaobjectDefinition", list.filter((d) => visible(d.type)), (d) => String(d.legacyId), args, (d) => definitionNode(ctx, d, d.entriesCount));
  },
};

type EntryAction = "cm.metaobject.create" | "cm.metaobject.update" | "cm.metaobject.upsert" | "cm.metaobject.delete";
type DefinitionAction = "cm.metaobject_definition.create" | "cm.metaobject_definition.update" | "cm.metaobject_definition.delete";
type EntryInput = {
  type?: string; handle?: string | null; fields?: { key: string; value: string }[] | null;
  values?: unknown; capabilities?: { publishable?: { status: "ACTIVE" | "DRAFT" } | null } | null;
};
type FieldChange = { create?: FieldDefinition; update?: Omit<FieldDefinition, "type"> };
type DefinitionInput = {
  type?: string; name?: string; description?: string | null; displayNameKey?: string | null;
  access?: { storefront?: "PUBLIC_READ" | "NONE" }; capabilities?: { publishable?: { enabled: boolean } };
  fieldDefinitions?: (FieldDefinition | FieldChange)[] | null;
};
type MutationArgs = { id?: string; metaobject?: EntryInput | null; definition?: DefinitionInput; handle?: Handle; values?: unknown };

const allowedCodes = new Set([
  "INVALID", "TAKEN", "TOO_LONG", "TOO_SHORT", "BLANK", "INVALID_TYPE", "INVALID_VALUE", "DUPLICATE_FIELD_INPUT",
  "UNDEFINED_OBJECT_TYPE", "UNDEFINED_OBJECT_FIELD", "OBJECT_FIELD_TAKEN", "OBJECT_FIELD_REQUIRED", "RECORD_NOT_FOUND",
  "IMMUTABLE", "NOT_AUTHORIZED", "RESERVED_NAME", "ADMIN_ACCESS_INPUT_NOT_ALLOWED", "CAPABILITY_NOT_ENABLED",
  "INVALID_OPTION", "FIELD_TYPE_INVALID", "REFERENCE_EXISTS_ERROR", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

function requireWritable(type: string, field: string[]) {
  if (!visible(type) || type.startsWith("shopify--") || SECTION_DEFINITIONS.some((def) => def.type === type)) {
    throw new UserError(400, "This type is managed outside the merchant metaobject API", { field, code: "RESERVED_NAME" });
  }
}

function editFields(current: MetaobjectDefinition, changes: FieldChange[]) {
  const fields = new Map(current.fieldDefinitions.map((f) => [f.key, f]));
  const seen = new Set<string>();
  for (const [i, { create, update }] of changes.entries()) {
    const field = ["definition", "fieldDefinitions", String(i)];
    const value = create ?? update;
    if (!value || (create && update)) throw new UserError(400, "Specify one field operation", { field });
    if (seen.has(value.key)) throw new UserError(400, "Field occurs twice", { field, code: "DUPLICATE_FIELD_INPUT" });
    seen.add(value.key);
    const existing = fields.get(value.key);
    if (create) {
      if (existing) throw new UserError(400, "Field already exists", { field, code: "OBJECT_FIELD_TAKEN" });
      if (create.capabilities?.adminFilterable?.enabled) checkFieldFilter(create.type, [...field, "create"]);
      fields.set(value.key, create);
    } else {
      if (!existing) throw new UserError(400, "Field does not exist", { field, code: "UNDEFINED_OBJECT_FIELD" });
      if (update?.capabilities?.adminFilterable?.enabled) checkFieldFilter(existing.type, [...field, "update"]);
      const capabilities = update?.capabilities?.adminFilterable ? update.capabilities : existing.capabilities;
      fields.set(value.key, { ...existing, ...update, capabilities });
    }
  }
  return [...fields.values()];
}

const missing = (field: string) => new UserError(404, "Metaobject or definition not found", { field, code: "RECORD_NOT_FOUND" });

async function definitionParams(ctx: AdminGraphqlCtx, args: MutationArgs): Promise<Params> {
  const input = args.definition;
  const current = args.id !== undefined ? await findDefinition(ctx, { id: args.id }) : null;
  if (args.id !== undefined && !current) throw missing("id");
  const type = current?.type ?? input!.type!;
  requireWritable(type, current ? ["id"] : ["definition", "type"]);
  const target = current ? { id: current.id, expectedVersion: current.version } : {};
  if (!input) return target;
  const body: Params = { ...input };
  if (!current) {
    body.name = input.name ?? type;
    // A merchant must explicitly grant storefront access to the definition.
    body.access = { storefront: input.access?.storefront ?? "NONE" };
    body.capabilities = { publishable: { enabled: input.capabilities?.publishable?.enabled ?? false } };
  }
  if (input.fieldDefinitions == null) delete body.fieldDefinitions;
  else if (current) body.fieldDefinitions = editFields(current, input.fieldDefinitions as FieldChange[]);
  return { ...target, body };
}

async function entryParams(ctx: AdminGraphqlCtx, args: MutationArgs): Promise<Params> {
  const current = args.id !== undefined ? await findEntry(ctx, args.id) : null;
  if (args.id !== undefined && !current) throw missing("id");
  const input = args.metaobject;
  const type = current?.definition.type ?? args.handle?.type ?? input!.type!;
  requireWritable(type, current ? ["id"] : [args.handle ? "handle" : "metaobject", "type"]);
  const target = current ? { id: current.row.id, expectedVersion: current.row.version } : {};
  if (current && !input) return target;
  if (args.handle) {
    if ((input == null) === (args.values == null)) throw new UserError(400, "Specify either metaobject or values", { field: "metaobject" });
    if (input?.handle != null && input.handle !== args.handle.handle) {
      throw new UserError(400, "Use metaobjectUpdate to rename an entry", { field: ["metaobject", "handle"] });
    }
  }
  if (!current && !(await findDefinition(ctx, { type }))) {
    throw new UserError(400, "No such metaobject definition", { field: [args.handle ? "handle" : "metaobject", "type"], code: "UNDEFINED_OBJECT_TYPE" });
  }
  const body: Params = { type };
  const handle = args.handle?.handle ?? input?.handle;
  if (handle != null) body.handle = handle;
  if (input?.fields != null) body.fields = input.fields;
  if (input?.capabilities?.publishable) body.capabilities = input.capabilities;
  const values = args.values ?? input?.values;
  if (values != null) body.values = values;
  return { ...target, body };
}

function mutation(action: EntryAction | DefinitionAction): Resolver {
  const definition = action.startsWith("cm.metaobject_definition.");
  const deleting = action.endsWith(".delete");
  const field = definition ? "definition" : "metaobject";
  const resultKey = deleting ? "deletedId" : definition ? "metaobjectDefinition" : "metaobject";
  return async (_parent, args: MutationArgs, ctx) => {
    const errorField = deleting ? ["id"] : [field];
    try {
      // A retry must use the exact prepared version and field list, even after a successful delete.
      const digest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === digest ? prior : {
        graphqlDigest: digest,
        ...await (definition ? definitionParams(ctx, args) : entryParams(ctx, args)),
      };
      const ran = await runGoverned(ctx, action, params, { field: errorField, allowedCodes });
      if (!ran.ok) return { [resultKey]: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { id: string; legacyId: number };
      const kind = definition ? "MetaobjectDefinition" : "Metaobject";
      if (deleting) return { deletedId: gid(kind, saved.legacyId), userErrors: [] };
      const id = gid(kind, saved.id);
      const node = await (definition ? resolveMetaobjectDefinitionNode(ctx, id) : resolveMetaobjectNode(ctx, id));
      return { [resultKey]: node, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, errorField, allowedCodes);
      if (!userErrors) throw error;
      return { [resultKey]: null, userErrors };
    }
  };
}

export const metaobjectMutationResolvers = {
  metaobjectCreate: mutation("cm.metaobject.create"),
  metaobjectUpdate: mutation("cm.metaobject.update"),
  metaobjectUpsert: mutation("cm.metaobject.upsert"),
  metaobjectDelete: mutation("cm.metaobject.delete"),
  metaobjectDefinitionCreate: mutation("cm.metaobject_definition.create"),
  metaobjectDefinitionUpdate: mutation("cm.metaobject_definition.update"),
  metaobjectDefinitionDelete: mutation("cm.metaobject_definition.delete"),
};
