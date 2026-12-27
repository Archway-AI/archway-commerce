// A definition's owner determines access, including when it is reached by a node ID.
import { and, count, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { GraphQLError, isEnumType, type GraphQLResolveInfo } from "graphql";
import { UserError } from "../admin/input.ts";
import { accessDenied, metafieldReadScopes, ordersCutoff } from "../apps/guard.ts";
import { actionNeeds, satisfies } from "../apps/scopes.ts";
import { metafieldDefinitionInput, metafieldValueBatches, normalizedDefinitionValue, OWNER_TABLES, OWNER_TYPES, restDeleteMetafieldInputs } from "../content/data.ts";
import { constraintCategoryId } from "../content/definition-constraints.ts";
import { STANDARD_METAFIELD_TEMPLATES, standardTemplate, standardTemplateByKey, type StandardMetafieldTemplate } from "../content/standard-metafields.ts";
import { definitionType, regexBudget, typedValidations } from "../content/validations.ts";
import { isReferenceType, METAFIELD_TYPES } from "../content/values.ts";
import { articles, blogs, customers, markets, metafieldDefinitions as definitions, metafields, orders, pages } from "../db/schema.ts";
import type { MetafieldOwnerType } from "../db/schema.ts";
import { gid } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { shopIdOf } from "../shop/domain.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import type { SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { checkInputSize, cursorKey, paginate, paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { findCollectionByGid, findCustomerByGid, findLocationByGid, findProductByGid, findVariantByGid } from "./queries.ts";
import { anyTextMatches, dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

type Definition = typeof definitions.$inferSelect;
type Identifier = { ownerType: MetafieldOwnerType; namespace?: string | null; key: string };
type Selector = { id?: string | null; identifier?: Identifier | null };
type DefinitionArgs = SearchPageArgs & Partial<Identifier> & {
  ownerType: MetafieldOwnerType;
  pinnedStatus?: string;
  constraintStatus?: "CONSTRAINED_AND_UNCONSTRAINED" | "CONSTRAINED_ONLY" | "UNCONSTRAINED_ONLY" | null;
  constraintSubtype?: { key: string; value: string } | null;
};
type TemplateArgs = PageArgs & Pick<DefinitionArgs, "constraintStatus" | "constraintSubtype"> & { excludeActivated?: boolean | null };
type ValueArgs = PageArgs & { validationStatus?: string };
type Resolver = (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown;

export const ownerNames: Record<MetafieldOwnerType, string> = {
  ARTICLE: "Article", BLOG: "Blog", PAGE: "Page", PRODUCT: "Product", PRODUCTVARIANT: "ProductVariant",
  COLLECTION: "Collection", CUSTOMER: "Customer", ORDER: "Order", LOCATION: "Location", SHOP: "Shop", MARKET: "Market",
};

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function definitionScopes(owner: MetafieldOwnerType, write = false) {
  if (owner === "SHOP" || owner === "LOCATION") return null;
  return write ? actionNeeds("cm.metafield_definition.update", { body: { ownerType: owner } }) : metafieldReadScopes(ownerNames[owner]);
}

function requireOwner(ctx: AdminGraphqlCtx, owner: MetafieldOwnerType, field: string, write = false) {
  if (!OWNER_TYPES.includes(owner)) {
    if (!write) invalid("Unsupported metafield owner type.");
    throw new UserError(400, "Unsupported metafield owner type", { field: "ownerType", code: "DISALLOWED_OWNER_TYPE" });
  }
  const app = ctx.credential.app;
  if (!app) return;
  const need = definitionScopes(owner, write);
  if (!need?.length) {
    throw new GraphQLError(`App access to ${owner} metafield definitions is unavailable.`, { extensions: { code: "ACCESS_DENIED" } });
  }
  if (!satisfies(app.scopes, need)) throw accessDenied(field, need);
}

function merchant(namespace?: string | null) {
  return !!namespace && !namespace.startsWith("$app") && !namespace.startsWith("app--");
}

function scope(ctx: AdminGraphqlCtx, ownerType?: MetafieldOwnerType) {
  return and(eq(definitions.orgId, ctx.orgId), isNull(definitions.appId),
    sql`${definitions.namespace} not like 'app--%' and ${definitions.namespace} not like '$app%'`,
    ownerType ? eq(definitions.ownerType, ownerType) : undefined)!;
}

async function lookup(ctx: AdminGraphqlCtx, { id, identifier }: Selector) {
  if (id != null && identifier != null) throw new UserError(400, "Use a single definition identifier", { field: "identifier" });
  let key: SQL;
  if (id != null) {
    const ref = parseTypedGid(id, "MetafieldDefinition");
    if (!ref) return null;
    key = ref.kind === "legacy" ? eq(definitions.legacyId, ref.legacyId) : eq(definitions.id, ref.id);
  } else if (identifier?.namespace && merchant(identifier.namespace)) {
    key = and(eq(definitions.ownerType, identifier.ownerType), eq(definitions.namespace, identifier.namespace), eq(definitions.key, identifier.key))!;
  } else {
    return null;
  }
  const [definition] = await ctx.db.select().from(definitions).where(and(scope(ctx), key));
  return definition ?? null;
}

function requirePrivateAccess(ctx: AdminGraphqlCtx, owner: MetafieldOwnerType) {
  if ((owner === "CUSTOMER" || owner === "ORDER") && !ctx.canReadPii) {
    throw new GraphQLError("Personal data access is required for private metafields.", { extensions: { code: "ACCESS_DENIED" } });
  }
}

function valueScope(ctx: AdminGraphqlCtx, definition: Definition) {
  requirePrivateAccess(ctx, definition.ownerType);
  const since = ordersCutoff(ctx.credential);
  const owner = definition.ownerType === "SHOP" ? null : OWNER_TABLES[definition.ownerType];
  const visible = owner && and(eq(owner.orgId, ctx.orgId), eq(owner.id, metafields.ownerId),
    owner === orders && since ? gte(orders.createdAt, since) : undefined,
    owner === customers ? isNull(customers.redactedAt) : undefined);
  return and(eq(metafields.orgId, ctx.orgId), eq(metafields.ownerType, definition.ownerType),
    eq(metafields.namespace, definition.namespace), eq(metafields.key, definition.key),
    owner ? sql`exists (select 1 from ${owner} where ${visible})` : eq(metafields.ownerId, ctx.orgId))!;
}

const readBudget = (ctx: AdminGraphqlCtx) => once(ctx, "metafield-validation-budget", async () => regexBudget());

async function validationFilter(ctx: AdminGraphqlCtx, row: Definition, scope: SQL, args: ValueArgs) {
  if (!args.validationStatus || args.validationStatus === "ANY") return scope;
  // Reuse the same classification across counts and pages. Never keep the actual value text in the memo.
  const ids = await once(ctx, `invalid-metafields:${row.id}`, async () => {
    const invalid: string[] = [];
    const budget = await readBudget(ctx);
    for await (const batch of metafieldValueBatches(ctx.db, scope)) {
      for (const field of batch) {
        if (field.type !== row.type || normalizedDefinitionValue(row, field.value, budget) === null) invalid.push(String(field.legacyId));
      }
    }
    return invalid;
  });
  const match = sql`${metafields.legacyId} = any(${sql.param(ids)}::bigint[])`;
  return and(scope, args.validationStatus === "INVALID" ? match : sql`not (${match})`)!;
}

const templateType = "StandardMetafieldDefinitionTemplate";

function templateNode(template: StandardMetafieldTemplate) {
  const type = definitionType(template.type);
  return {
    ...template, __typename: templateType, id: gid(templateType, template.id),
    type, validations: typedValidations(type, template.validations),
  };
}

export function resolveStandardTemplateNode(rawId: string) {
  const template = standardTemplate(rawId);
  return template ? templateNode(template) : null;
}

function definitionNode(ctx: AdminGraphqlCtx, row: Definition) {
  requireOwner(ctx, row.ownerType, "metafieldDefinition");
  const type = definitionType(row.type);
  return {
    __typename: "MetafieldDefinition", id: gid("MetafieldDefinition", row.legacyId),
    ownerType: row.ownerType, namespace: row.namespace, key: row.key, type,
    standardTemplate: () => row.standardTemplateId ? resolveStandardTemplateNode(row.standardTemplateId) : null,
    name: row.name, description: row.description, pinnedPosition: row.pinnedPosition, validations: typedValidations(type, row.validations),
    constraints: {
      key: row.categoryIds.length ? "category" : null,
      values: (args: PageArgs) => paginate(`MetafieldDefinitionConstraintValue:${row.id}`, row.categoryIds,
        id => id, args, id => ({ value: gid("TaxonomyCategory", id) })),
    },
    access: { admin: "MERCHANT_READ_WRITE", customerAccount: row.customerAccountAccess, storefront: row.storefrontAccess ? "PUBLIC_READ" : "NONE" },
    capabilities: {
      uniqueValues: { enabled: row.uniqueValues, eligible: row.ownerType !== "ORDER" },
      cartToOrderCopyable: { enabled: row.cartToOrderCopyable, eligible: row.ownerType === "ORDER" && !isReferenceType(row.type) },
    },
    metafields: async (args: ValueArgs) => {
      const base = valueScope(ctx, row);
      const filter = await validationFilter(ctx, row, base, args);
      return paginateInSql(ctx.db, metafields, "Metafield", base, filter, { columns: [metafields.legacyId] }, args, metafieldNode);
    },
    metafieldsCount: async (args: ValueArgs) => {
      const filter = await validationFilter(ctx, row, valueScope(ctx, row), args);
      const [result] = await ctx.db.select({ n: count() }).from(metafields).where(filter);
      return result.n;
    },
  };
}

export async function resolveMetafieldDefinition(parent: unknown, _args: unknown, ctx: AdminGraphqlCtx) {
  const field = parent as ReturnType<typeof metafieldNode>;
  if (field.orgId !== ctx.orgId || !merchant(field.namespace)) return null;
  const owner = OWNER_TYPES.find((owner) => owner === field.ownerType);
  if (!owner) return null;
  requireOwner(ctx, owner, "definition");
  const rows = await once(ctx, `merchant-definitions:${owner}`, async () => {
    const definitionsForOwner = await ctx.db.select().from(definitions).where(scope(ctx, owner));
    return new Map(definitionsForOwner.map((row) => [JSON.stringify([row.namespace, row.key]), row]));
  });
  const row = rows.get(JSON.stringify([field.namespace, field.key]));
  if (!row || row.type !== field.type || normalizedDefinitionValue(row, field.value, await readBudget(ctx)) === null) return null;
  return definitionNode(ctx, row);
}

export async function resolveMetafieldDefinitionNode(ctx: AdminGraphqlCtx, id: string) {
  const row = await lookup(ctx, { id });
  return row ? definitionNode(ctx, row) : null;
}

function filterCategory(subtype: DefinitionArgs["constraintSubtype"], ownerType?: MetafieldOwnerType) {
  if (!subtype) return;
  if ((ownerType && ownerType !== "PRODUCT") || subtype.key !== "category") invalid("Only product category constraints are supported.");
  const id = constraintCategoryId(subtype.value);
  if (!id) invalid("Give a TaxonomyCategory ID for constraintSubtype.value.");
  return id;
}

function constraintFilter({ ownerType, constraintStatus, constraintSubtype }: DefinitionArgs) {
  const categories = definitions.categoryIds;
  const unconstrained = sql`cardinality(${categories}) = 0`;
  const id = filterCategory(constraintSubtype, ownerType);
  const match = id ? sql`${id} = any(${categories})` : undefined;
  if (constraintStatus === "UNCONSTRAINED_ONLY") return unconstrained;
  if (constraintStatus === "CONSTRAINED_ONLY") return match ?? sql`cardinality(${categories}) > 0`;
  // A definition without constraints applies to every category.
  return match && or(unconstrained, match);
}

async function listTemplates(ctx: AdminGraphqlCtx, args: TemplateArgs) {
  const category = filterCategory(args.constraintSubtype);
  const app = ctx.credential.app;
  const owners = OWNER_TYPES.filter(owner => {
    if (!app) return true;
    const need = definitionScopes(owner);
    return need?.length && satisfies(app.scopes, need);
  });
  const filter = paramsDigest({
    orgId: ctx.orgId, category, status: args.constraintStatus ?? "CONSTRAINED_AND_UNCONSTRAINED",
    owners: args.excludeActivated ? owners : undefined, reverse: !!args.reverse,
  });
  const kind = `${templateType}:${filter}`;
  // Every general-purpose template applies without a category constraint.
  let templates = args.constraintStatus === "CONSTRAINED_ONLY" ? [] : STANDARD_METAFIELD_TEMPLATES;
  if (args.excludeActivated && templates.length && owners.length) {
    const rows = await ctx.db.selectDistinct({ id: definitions.standardTemplateId }).from(definitions)
      .where(and(scope(ctx), inArray(definitions.ownerType, owners), isNotNull(definitions.standardTemplateId)));
    const active = new Set(rows.map(row => row.id));
    // Keep the exclusive page boundaries even when a merchant activated them since the last page.
    if (args.after) active.delete(cursorKey(kind, args.after));
    if (args.before) active.delete(cursorKey(kind, args.before));
    templates = templates.filter(template => !active.has(template.id));
  }
  return paginate(kind, templates, template => template.id, args, templateNode);
}

function list(ctx: AdminGraphqlCtx, args: DefinitionArgs) {
  const d = definitions;
  requireOwner(ctx, args.ownerType, "metafieldDefinitions");
  const base = scope(ctx, args.ownerType);
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(d.legacyId, d.id, value, "MetafieldDefinition", op);
      case "created_at": return dateMatches(d.createdAt, op, value);
      case "key": return textMatches(d.key, value, prefix, true);
      case "namespace": return textMatches(d.namespace, value, prefix, true);
      case "owner_type": return textMatches(d.ownerType, value, prefix, true);
      case "type": return textMatches(d.type, value, prefix, true);
    }
  }, (value, prefix) => anyTextMatches([d.name, d.description, d.namespace, d.key], value, prefix));
  const filter = and(base, search, constraintFilter(args), args.key == null ? undefined : eq(d.key, args.key),
    args.namespace == null ? undefined : eq(d.namespace, args.namespace),
    args.pinnedStatus === "PINNED" ? isNotNull(d.pinnedPosition) : args.pinnedStatus === "UNPINNED" ? isNull(d.pinnedPosition) : undefined);
  const sort: PageSort = { columns: [d.legacyId] };
  switch (args.sortKey ?? "ID") {
    case "ID": break;
    case "NAME": sort.columns = [sql`lower(${d.name})`, d.legacyId]; break;
    case "CREATED_AT": sort.columns = [d.createdAt, d.legacyId]; break;
    case "PINNED_POSITION": sort.columns = [sql`coalesce(${d.pinnedPosition}, 2147483647)`, d.legacyId]; break;
    case "RELEVANCE": {
      if (!args.query?.trim()) invalid("Use a search query for relevance ranking.");
      const text = sql`concat_ws(' ', ${d.name}, ${d.namespace}, ${d.key}, ${d.description})`;
      sort.columns = [sql`-ts_rank_cd(to_tsvector('simple', ${text}), websearch_to_tsquery('simple', ${args.query}))`, d.legacyId];
      break;
    }
    default: invalid("Unknown metafield definition sort key.");
  }
  return paginateInSql(ctx.db, d, "MetafieldDefinition", base, filter, sort, args, (row) => definitionNode(ctx, row));
}

export const metafieldDefinitionQueryResolvers: Record<string, Resolver> = {
  metafieldDefinition: async (_parent, { identifier }: Selector, ctx) => {
    if (!identifier) invalid("Give a definition identifier.");
    requireOwner(ctx, identifier.ownerType, "metafieldDefinition");
    const row = await lookup(ctx, { identifier });
    return row ? definitionNode(ctx, row) : null;
  },
  metafieldDefinitions: (_parent, args, ctx) => list(ctx, args),
  standardMetafieldDefinitionTemplates: (_parent, args, ctx) => listTemplates(ctx, args),
  metafieldDefinitionTypes: () => METAFIELD_TYPES.map(definitionType),
};

const payloadFields = {
  create: "createdDefinition", update: "updatedDefinition", pin: "pinnedDefinition", unpin: "unpinnedDefinition", delete: "deletedDefinition",
} as const;
type Operation = keyof typeof payloadFields;
type EnableArgs = {
  ownerType: MetafieldOwnerType;
  id?: string | null;
  namespace?: string | null;
  key?: string | null;
  pin?: boolean | null;
  access?: Params | null;
  capabilities?: Params | null;
};
type WriteArgs = Selector & {
  definition?: Identifier & Params & {
    constraints?: { key: string; values: string[] } | null;
    constraintsUpdates?: {
      key?: string | null;
      values?: { create?: string | null; delete?: string | null }[] | null;
    } | null;
  };
  definitionId?: string | null;
  deleteAllAssociatedMetafields?: boolean;
};

function authorizeWrite(ctx: AdminGraphqlCtx, ownerType: MetafieldOwnerType, name: string, deletingValues: boolean) {
  requireOwner(ctx, ownerType, name, true);
  if (!deletingValues) return;
  requirePrivateAccess(ctx, ownerType);
  if (ownerType === "ORDER" && ordersCutoff(ctx.credential)) throw accessDenied(name, ["read_all_orders"]);
}

function activationBody({ ownerType, id, namespace, key, pin, access, capabilities }: EnableArgs) {
  let template: StandardMetafieldTemplate | undefined;
  if (id != null) {
    if (namespace != null || key != null) {
      throw new UserError(400, "Give either a template ID or a namespace and key", { field: "id", code: "INVALID_INPUT_COMBINATION" });
    }
    const parsed = parseAdminGid(id);
    if (parsed?.type === templateType && !parsed.query.size) template = standardTemplate(parsed.id);
  } else {
    if (namespace == null || key == null) {
      const field = namespace != null ? "key" : key != null ? "namespace" : "id";
      throw new UserError(400, "Give a template ID or both namespace and key", { field, code: "INVALID_INPUT_COMBINATION" });
    }
    template = standardTemplateByKey(namespace, key);
  }
  if (!template) throw new UserError(404, "Standard template not found", { field: id != null ? "id" : "key", code: "TEMPLATE_NOT_FOUND" });
  const body: Params = { ownerType, standardTemplateId: template.id };
  if (pin != null) body.pin = pin;
  if (access != null) body.access = access;
  if (capabilities != null) body.capabilities = capabilities;
  metafieldDefinitionInput(body);
  return body;
}

async function plan(ctx: AdminGraphqlCtx, operation: Operation, args: WriteArgs | EnableArgs, name: string): Promise<Params> {
  if ("ownerType" in args) {
    requireOwner(ctx, args.ownerType, name, true);
    return { body: activationBody(args) };
  }
  const input = args.definition;
  if (input) {
    requireOwner(ctx, input.ownerType, name, true);
    if (!merchant(input.namespace)) {
      throw new UserError(400, "Give an explicit merchant namespace", { field: "definition.namespace", code: "RESERVED_NAMESPACE_KEY" });
    }
    const values = input.constraints?.values ?? input.constraintsUpdates?.values;
    if (values) checkInputSize("values", values.length);
    metafieldDefinitionInput(input);
  }
  if (operation === "create") {
    // Do not publish private data by default. A merchant can select PUBLIC_READ explicitly.
    return { body: { ...input, access: { storefront: "NONE", ...(input?.access as Params) } } };
  }
  const identifier = input ?? args.identifier;
  if (identifier) requireOwner(ctx, identifier.ownerType, name, true);
  const id = args.id ?? args.definitionId;
  const row = await lookup(ctx, { identifier, id });
  if (!row) throw new UserError(404, "Metafield definition not found", { field: id ? (operation === "delete" ? "id" : "definitionId") : input ? "definition" : "identifier" });
  const deleteValues = operation === "delete" && args.deleteAllAssociatedMetafields === true;
  authorizeWrite(ctx, row.ownerType, name, deleteValues);
  return {
    id: row.id, expectedVersion: row.version,
    body: { ...input, ownerType: row.ownerType, namespace: row.namespace, key: row.key },
    ...(operation === "delete" ? { deleteValues } : {}),
  };
}

function definitionWrite(operation: Operation) {
  const action = `cm.metafield_definition.${operation}` as const;
  const result = payloadFields[operation];
  return async (_parent: unknown, args: WriteArgs | EnableArgs, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => {
    const name = info.fieldName;
    const errors = info.schema.getType(`${name[0].toUpperCase()}${name.slice(1)}UserErrorCode`);
    if (!isEnumType(errors)) throw new Error(`Missing user error enum for ${name}`);
    const allowedCodes = new Set(errors.getValues().map((v) => v.name));
    const fallbackCode = allowedCodes.has("INVALID") ? "INVALID" : "INTERNAL_ERROR";
    const activating = "ownerType" in args;
    const field = activating ? [args.id != null ? "id" : "key"]
      : [args.definition ? "definition" : args.identifier ? "identifier" : operation === "delete" ? "id" : "definitionId"];
    function failure(userErrors: GenericUserError[]) {
      if (!activating) return { [result]: null, userErrors };
      // Activation has top-level arguments. Shared creation errors refer to definition.* and the resolved key.
      return { createdDefinition: null, userErrors: userErrors.map(error => {
        const path = error.field?.[0] === "definition" ? error.field.slice(1) : error.field;
        const selector = !path?.length || path[0] === "standardTemplateId" || (path[0] === "key" && args.id != null);
        return { ...error, field: selector ? field : path };
      }) };
    }
    try {
      const digest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === digest ? prior : { graphqlDigest: digest, ...await plan(ctx, operation, args, name) };
      const body = params.body as { ownerType: MetafieldOwnerType; access?: Params | null };
      authorizeWrite(ctx, body.ownerType, name, params.deleteValues === true);
      const accountAccess = body.access?.customerAccount;
      if (accountAccess === "READ" || accountAccess === "READ_WRITE") requirePrivateAccess(ctx, body.ownerType);
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode });
      if (!ran.ok) return failure(ran.userErrors);
      const saved = shownBody(ran.result) as { id: string; legacyId: number };
      if (operation === "delete") {
        return { deletedDefinition: body, deletedDefinitionId: gid("MetafieldDefinition", saved.legacyId), userErrors: [] };
      }
      const node = await resolveMetafieldDefinitionNode(ctx, gid("MetafieldDefinition", saved.id));
      return { [result]: node, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, allowedCodes, fallbackCode);
      if (!userErrors) throw error;
      return failure(userErrors);
    }
  };
}

type ValueIdentifier = { ownerId: string; namespace: string; key: string };

export async function simpleMetafieldOwner(ctx: AdminGraphqlCtx, kind: "Page" | "Blog" | "Article" | "Market", id: string) {
  const key = parseTypedGid(id, kind);
  if (!key) return null;
  const table = { Page: pages, Blog: blogs, Article: articles, Market: markets }[kind];
  const [row] = await ctx.db.select({ id: table.id }).from(table).where(and(eq(table.orgId, ctx.orgId),
    key.kind === "uuid" ? eq(table.id, key.id) : eq(table.legacyId, key.legacyId)));
  return row;
}

async function ownerId(ctx: AdminGraphqlCtx, kind: string, id: string) {
  switch (kind) {
    case "Page": case "Article": case "Blog": case "Market": return (await simpleMetafieldOwner(ctx, kind, id))?.id;
    case "Product": return (await findProductByGid(ctx, id))?.id;
    case "ProductVariant": return (await findVariantByGid(ctx, id))?.id;
    case "Collection": return (await findCollectionByGid(ctx, id))?.id;
    case "Location": return (await findLocationByGid(ctx, id))?.id;
    case "Shop": return parseAdminGid(id)?.id === String(shopIdOf(ctx.orgId)) ? ctx.orgId : null;
    case "Customer": {
      const row = await findCustomerByGid(ctx, id);
      return row && !row.redactedAt ? row.id : null;
    }
  }
}

async function deletionPlan(ctx: AdminGraphqlCtx, inputs: ValueIdentifier[]) {
  if (!inputs.length || inputs.length > 25) throw new UserError(400, "Provide 1 to 25 metafields", { field: "metafields" });
  const batch = [];
  for (const [i, input] of inputs.entries()) {
    const field = ["metafields", String(i)];
    if (!merchant(input.namespace)) throw new UserError(400, "Give a merchant namespace", { field: [...field, "namespace"] });
    const kind = parseAdminGid(input.ownerId)?.type;
    const ownerType = OWNER_TYPES.find((owner) => ownerNames[owner] === kind);
    if (!kind || !ownerType || ownerType === "ORDER") throw new UserError(400, "Unsupported metafield owner", { field: [...field, "ownerId"] });
    authorizeWrite(ctx, ownerType, "metafieldsDelete", true);
    const id = await ownerId(ctx, kind, input.ownerId);
    if (!id) throw new UserError(404, "Metafield owner not found", { field: [...field, "ownerId"] });
    const [app] = await ctx.db.select({ id: definitions.id }).from(definitions).where(and(eq(definitions.orgId, ctx.orgId),
      eq(definitions.ownerType, ownerType), eq(definitions.key, input.key), eq(definitions.namespace, input.namespace), isNotNull(definitions.appId)));
    if (app) throw new UserError(400, "The app manages this metafield", { field });
    batch.push({ ownerType, ownerId: id, key: input.key, namespace: input.namespace });
  }
  const body = { metafields: batch };
  restDeleteMetafieldInputs(body);
  return body;
}

async function deleteValues(_parent: unknown, args: { metafields: ValueIdentifier[] }, ctx: AdminGraphqlCtx) {
  const field = ["metafields"];
  try {
    const body = await deletionPlan(ctx, args.metafields);
    const ran = await runGoverned(ctx, "cm.metafield.delete", { body, graphqlDigest: paramsDigest(args) }, { field });
    if (!ran.ok) return { deletedMetafields: null, userErrors: ran.userErrors };
    const deleted = [...(shownBody(ran.result) as { deleted: typeof body.metafields }).deleted];
    // Preserve the input positions. A repeated key cannot claim a second deletion.
    const deletedMetafields = body.metafields.map((key, i) => {
      const at = deleted.findIndex((d) => d.ownerId === key.ownerId && d.ownerType === key.ownerType && d.namespace === key.namespace && d.key === key.key);
      if (at < 0) return null;
      deleted.splice(at, 1);
      return args.metafields[i];
    });
    return { deletedMetafields, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field);
    if (!userErrors) throw error;
    return { deletedMetafields: null, userErrors };
  }
}

export const metafieldDefinitionMutationResolvers = {
  metafieldDefinitionCreate: definitionWrite("create"),
  standardMetafieldDefinitionEnable: definitionWrite("create"),
  metafieldDefinitionUpdate: definitionWrite("update"),
  metafieldDefinitionPin: definitionWrite("pin"),
  metafieldDefinitionUnpin: definitionWrite("unpin"),
  metafieldDefinitionDelete: definitionWrite("delete"),
  metafieldsDelete: deleteValues,
};
