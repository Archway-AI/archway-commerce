import { and, eq, like, or } from "drizzle-orm";
import { assertKnownKeys, collectionInput, required, UserError, WriteError } from "../admin/input.ts";
import { slugify } from "../content/common.ts";
import { collections } from "../db/schema.ts";
import { requirePersonalDataCredential } from "../governance/actor-pii.ts";
import type { ActionName } from "../governance/actions.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { customerInput } from "../importer/input.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { collectionNode, customerNode, findCollectionByGid, findCustomerByGid, shopNode } from "./queries.ts";

const CUSTOMER_FIELDS = ["email", "firstName", "lastName", "locale", "note", "phone", "tags", "taxExempt", "taxExemptions"];
const CUSTOMER_FIELD_SET = new Set(CUSTOMER_FIELDS);
const COLLECTION_FIELDS = ["descriptionHtml", "handle", "image", "seo", "sortOrder", "title"];
const COLLECTION_FIELD_SET = new Set(COLLECTION_FIELDS);
const COLLECTION_SORT = new Map<string, string>([
  ["MANUAL", "manual"], ["BEST_SELLING", "best_selling"], ["ALPHA_ASC", "title"],
  ["PRICE_ASC", "price"], ["CREATED_DESC", "created"],
]);

async function uniqueCollectionHandle(ctx: AdminGraphqlCtx, title: string): Promise<string> {
  const base = slugify(title);
  const existing = await ctx.db.select({ handle: collections.handle }).from(collections).where(and(
    eq(collections.orgId, ctx.orgId),
    or(eq(collections.handle, base), like(collections.handle, `${base}-%`)),
  ));
  const taken = new Set(existing.map((r) => r.handle.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

async function updateParams(ctx: AdminGraphqlCtx, action: ActionName, target: { id: string; version: number }, body: Params): Promise<Params> {
  const prior = await findPriorGovRequest(ctx, action);
  return prior && prior.id === target.id && canonicalJson(prior.body as Params) === canonicalJson(body)
    ? prior
    : { id: target.id, expectedVersion: target.version, body };
}

function inputPaths(argument: string, errors: GenericUserError[]): GenericUserError[] {
  return errors.map((error) => ({ ...error, field: [argument, ...(error.field ?? [])] }));
}

async function writeCustomer(ctx: AdminGraphqlCtx, input: Record<string, unknown>, update: boolean) {
  const fail = (errors: GenericUserError[]) => ({ customer: null, userErrors: inputPaths("input", errors) });
  try {
    if (!update || input.email !== undefined || input.taxExemptions !== undefined) requirePersonalDataCredential(ctx.credential);
    assertKnownKeys(input, update ? [...CUSTOMER_FIELDS, "id"] : CUSTOMER_FIELDS);
    const { id } = input;
    const profile: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (CUSTOMER_FIELD_SET.has(key) && input[key] !== undefined) profile[key] = input[key];
    }
    const body = customerInput(profile);
    const action = update ? "cm.customer.update" : "cm.customer.create";
    let params: Params = { body };
    if (update) {
      const row = typeof id === "string" ? await findCustomerByGid(ctx, id) : null;
      if (!row || row.redactedAt) throw new UserError(404, "Customer not found", { field: "id" });
      params = await updateParams(ctx, action, row, body);
    } else {
      required(body.email, "email");
    }

    const result = await runGoverned(ctx, action, params);
    if (!result.ok) return fail(result.userErrors);
    const saved = shownBody(result.result) as { id: string };
    const row = await findCustomerByGid(ctx, adminGid("Customer", saved.id));
    ctx.memo.clear();
    return { customer: row ? customerNode(ctx, row) : null, userErrors: [] };
  } catch (error) {
    const errors = mapWriteError(error, []);
    if (!errors) throw error;
    return fail(errors);
  }
}

async function writeCollection(ctx: AdminGraphqlCtx, input: Record<string, unknown> | null | undefined, update: boolean) {
  const fail = (errors: GenericUserError[]) => ({ collection: null, userErrors: inputPaths("collection", errors) });
  try {
    if (!input) throw new UserError(400, "A collection input is required");
    assertKnownKeys(input, update ? [...COLLECTION_FIELDS, "id", "redirectNewHandle"] : COLLECTION_FIELDS);
    const { id, redirectNewHandle, sortOrder } = input;
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (key === "sortOrder") continue;
      if (COLLECTION_FIELD_SET.has(key) && input[key] !== undefined) body[key] = input[key];
    }
    if (body.handle === null) delete body.handle;
    if (redirectNewHandle != null && redirectNewHandle !== false) {
      throw new UserError(400, "Automatic redirects are not supported", { field: "redirectNewHandle", code: "UNKNOWN_FIELD" });
    }
    if (sortOrder != null) {
      const order = typeof sortOrder === "string" ? COLLECTION_SORT.get(sortOrder) : undefined;
      if (!order) throw new UserError(400, "This collection sort order is not supported", { field: "sortOrder" });
      body.sortOrder = order;
    }
    const parsed = collectionInput(body);
    const action = update ? "cm.collection.update" : "cm.collection.create";
    let params: Params = { body };
    if (update) {
      const row = typeof id === "string" ? await findCollectionByGid(ctx, id) : null;
      if (!row) throw new UserError(404, "Collection not found", { field: "id" });
      params = await updateParams(ctx, action, row, body);
    } else {
      const title = required(parsed.title, "title");
      if (!body.handle) {
        const prior = await findPriorGovRequest(ctx, action);
        const priorBody = prior?.body as Record<string, unknown> | undefined;
        if (priorBody && priorBody.title === title && typeof priorBody.handle === "string") {
          body.handle = priorBody.handle;
        } else {
          body.handle = await uniqueCollectionHandle(ctx, title);
        }
      }
    }

    const result = await runGoverned(ctx, action, params);
    if (!result.ok) return fail(result.userErrors);
    const saved = shownBody(result.result) as { id: string };
    const row = await findCollectionByGid(ctx, adminGid("Collection", saved.id));
    ctx.memo.clear();
    return { collection: row ? collectionNode(ctx, row) : null, userErrors: [] };
  } catch (error) {
    const field = error instanceof WriteError && error.message.startsWith("image.src ") ? ["image", "src"] : [];
    const errors = mapWriteError(error, field);
    if (!errors) throw error;
    return fail(errors);
  }
}

export const customerCollectionMutationResolvers = {
  async collectionDelete(_parent: unknown, { input }: { input: { id: string } }, ctx: AdminGraphqlCtx) {
    const action = "cm.collection.delete";
    const field = ["input", "id"];
    const shop = () => shopNode(ctx);
    try {
      const prior = await findPriorGovRequest(ctx, action);
      let params: Params;
      if (prior?.collectionId === input.id) {
        params = prior;
      } else {
        const row = await findCollectionByGid(ctx, input.id);
        if (!row) throw new UserError(404, "Collection not found", { field });
        params = { collectionId: input.id, id: row.id, expectedVersion: row.version };
      }
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { shop, deletedCollectionId: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { legacyId: number };
      return { shop, deletedCollectionId: adminGid("Collection", saved.legacyId), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { shop, deletedCollectionId: null, userErrors };
    }
  },
  customerCreate: (_parent: unknown, { input }: { input: Record<string, unknown> }, ctx: AdminGraphqlCtx) =>
    writeCustomer(ctx, input, false),
  customerUpdate: (_parent: unknown, { input }: { input: Record<string, unknown> }, ctx: AdminGraphqlCtx) =>
    writeCustomer(ctx, input, true),
  collectionCreate: (_parent: unknown, { collection }: { collection?: Record<string, unknown> | null }, ctx: AdminGraphqlCtx) =>
    writeCollection(ctx, collection, false),
  collectionUpdate: (_parent: unknown, { collection }: { collection?: Record<string, unknown> | null }, ctx: AdminGraphqlCtx) =>
    writeCollection(ctx, collection, true),
};
