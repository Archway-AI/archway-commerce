// Governed mutation resolvers for the Shopify Admin GraphQL API.
// Every mutation delegates to an EXISTING governed action (no second write path).
// Pending approvals return Shopify-shaped userErrors with code PENDING_APPROVAL plus extensions.governance and x-governance-request.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { userError, variantInput, WriteError } from "../admin/input.ts";
import { optionEditSnapshot } from "../admin/option-edits.ts";
import { productMediaRows } from "../admin/variant-batches.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { actionNeedsAll, satisfies } from "../apps/scopes.ts";
import { NOT_CONTRACT_OWNER, NOT_GROUP_OWNER, ownsSellingPlanGroup, ownsSubscriptionTarget } from "../subscriptions/ownership.ts";
import { categoryIdOf } from "../catalog/taxonomy.ts";
import { pgError } from "../checkout/db-errors.ts";
import { definitionKey, governedMetafieldParams, readMetafieldDefinitions } from "../content/data.ts";
import { normalizeValue } from "../content/values.ts";
import { canonicalJson, paramsDigest } from "../governance/canonical.ts";
import {
  collections, customers, fulfillmentOrders, govRequests,
  locations, metafields, orders, products, urlRedirects, variants,
} from "../db/schema.ts";
import { iso } from "../format.ts";
import type { ActionName } from "../governance/actions.ts";
import { actorFor, idempotencyKeyOf } from "../governance/http.ts";
import { priorByKey } from "../governance/ledger.ts";
import { GovernanceError } from "../governance/port.ts";
import type { Params } from "../governance/port.ts";
import { governed, shownBody } from "../governance/run.ts";
import type { ExecResult, Governed } from "../governance/run.ts";
import { customsCodes } from "./inventory-properties.ts";
import { activationInput, inventoryItemInput, ADJUST_REASONS, QUANTITY_NAMES } from "../inventory/input.ts";
import { manualAmount } from "../orders/manual-payment.ts";
import { RefundError, checkRefund, parseStoredRefundParams, refuseReplacementCard, suggestRefund, unrefundedShipping } from "../orders/refund.ts";
import type { RefundLineItemInput } from "../orders/refund.ts";
import { defaultLocationId, lineStates } from "../orders/state.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseAdminGid, parseMoneyToMinor, parseTypedGid, slugifyHandle, weightToGrams } from "./gids.ts";
import {
  customerNode, findCollectionByGid, findCustomerByGid, findInventoryItemByGid, findLocationByGid,
  findOrderByGid, findProductByGid, inventoryItemNode, inventoryLevelNode, loadFulfillmentNode, loadShopRow, locationNode,
  findRefundNode, MEDIA_TYPENAME, orderNode, productNode, shopNode, variantNode,
} from "./queries.ts";
import { minorAsNumber, sumMinor } from "../money/money.ts";

export type GenericUserError = { field: string[] | null; message: string; code: string };

const VARIANT_BULK_CODES = new Set([
  "INVALID_INPUT", "PRODUCT_DOES_NOT_EXIST", "PRODUCT_VARIANT_ID_MISSING", "PRODUCT_VARIANT_DOES_NOT_EXIST",
  "MUST_BE_FOR_THIS_PRODUCT", "NEGATIVE_PRICE_VALUE", "BLANK", "TOO_LONG", "INVALID_VALUE",
  "NO_INVENTORY_QUANTITIES_ON_VARIANTS_UPDATE", "BLANK_BARCODE_VALUE", "TOO_MANY_BARCODES", "INVALID_BARCODE_TYPE",
  "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

const INVENTORY_SET_CODES = new Set([
  "INVALID_INVENTORY_ITEM", "INVALID_LOCATION", "INVALID_QUANTITY_NEGATIVE", "INVALID_REASON",
  "INVALID_REFERENCE_DOCUMENT", "INVALID_QUANTITY_TOO_HIGH", "INVALID_QUANTITY_TOO_LOW",
  "CHANGE_FROM_QUANTITY_STALE", "INVALID_NAME", "NO_DUPLICATE_INVENTORY_ITEM_ID_GROUP_ID_PAIR",
  "NON_MUTABLE_INVENTORY_ITEM", "PENDING_APPROVAL", "GOVERNANCE_DENIED", "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
]);

function clampCode(code: string, allowed: ReadonlySet<string>, fallback: string): string {
  return allowed.has(code) ? code : fallback;
}

export function mapWriteError(error: unknown, defaultField: string[] | null, allowed?: ReadonlySet<string>, fallback = "INVALID"): GenericUserError[] | null {
  if (error instanceof GovernanceError) {
    if (error.code === "idempotency_conflict" && allowed?.has("IDEMPOTENCY_KEY_PARAMETER_MISMATCH")) {
      return [{ field: defaultField, message: error.message, code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH" }];
    }
    const code = error.code === "bad_approval_header" || error.code === "bad_idempotency_key"
      ? (allowed ? clampCode("INVALID_INPUT", allowed, fallback) : "INVALID")
      : (allowed ? clampCode("GOVERNANCE_DENIED", allowed, fallback) : "GOVERNANCE_DENIED");
    return [{ field: defaultField, message: error.message, code }];
  }
  if (error instanceof WriteError) {
    if (error.userErrors?.length) {
      return error.userErrors.map((e) => ({
        field: e.field ?? defaultField,
        message: e.message,
        code: allowed ? clampCode(e.code, allowed, fallback) : e.code,
      }));
    }
    const rawCode = error.status === 404 ? "NOT_FOUND" : error.status === 409 ? "CONFLICT" : "INVALID";
    return [{ field: defaultField, message: error.message, code: allowed ? clampCode(rawCode, allowed, fallback) : rawCode }];
  }
  if (error instanceof RefundError) {
    const rawCode = error.outcomeUnknown ? "OUTCOME_UNKNOWN" : error.status === 404 ? "NOT_FOUND" : error.status === 409 ? "CONFLICT" : error.status === 403 ? "ACCESS_DENIED" : "INVALID";
    return [{ field: defaultField, message: error.message, code: allowed ? clampCode(rawCode, allowed, fallback) : rawCode }];
  }
  const pg = pgError(error);
  if (pg?.code === "23505") {
    const msg = "A record with that handle or unique value already exists";
    return [{ field: defaultField, message: msg, code: allowed ? clampCode("CONFLICT", allowed, fallback) : "CONFLICT" }];
  }
  if (pg?.code === "23503" || pg?.code === "23001") {
    const msg = pg.constraint?.includes("category") ? "category is not a known taxonomy category" : "Other records still refer to this one";
    const rawCode = pg.constraint?.includes("category") ? "INVALID" : "CONFLICT";
    return [{ field: defaultField, message: msg, code: allowed ? clampCode(rawCode, allowed, fallback) : rawCode }];
  }
  if (pg?.code === "23514") {
    return [{ field: defaultField, message: "The database refused the change", code: allowed ? clampCode("CONFLICT", allowed, fallback) : "CONFLICT" }];
  }
  return null;
}

function requestKey(ctx: AdminGraphqlCtx, suffix?: string): string | undefined {
  if (ctx.directiveKey !== undefined) return ctx.directiveKey;
  if (ctx.hono.req.header("idempotency-key") === undefined) return undefined;
  const key = idempotencyKeyOf(ctx.hono);
  return suffix ? `${key}:${suffix}` : key;
}

/** Looks up a prior governed request for this caller and Idempotency-Key so retries do not drift on mutable version/handle/delta snapshots. */
export async function findPriorGovRequest(ctx: AdminGraphqlCtx, action: ActionName, keySuffix?: string): Promise<Params | null> {
  let key: string | undefined;
  try {
    key = requestKey(ctx, keySuffix);
    if (key === undefined) return null;
  } catch {
    return null;
  }
  const [row] = await ctx.db.select({ params: govRequests.params }).from(govRequests).where(and(
    eq(govRequests.orgId, ctx.orgId),
    eq(govRequests.requesterId, ctx.credential.actor.id),
    eq(govRequests.action, action),
    eq(govRequests.idempotencyKey, key),
  ));
  return (row?.params as Params | undefined) ?? null;
}

/** Runs one governed action through the single existing governance runtime. */
export async function runGoverned(
  ctx: AdminGraphqlCtx,
  action: ActionName,
  params: Params,
  opts: { field?: string[] | null; keySuffix?: string; allowedCodes?: ReadonlySet<string>; fallbackCode?: string } = {},
): Promise<{ ok: true; request: Governed["request"]; result: ExecResult } | { ok: false; userErrors: GenericUserError[] }> {
  const defaultField = opts.field ?? [];
  const fallback = opts.fallbackCode ?? "INVALID";
  // An app runs a governed action only with a scope that covers it (src/apps/scopes.ts actionNeedsAll: every group it names); the GraphQL field guard checked the mutation.
  const app = ctx.credential.app;
  if (app) {
    const needs = actionNeedsAll(action, params);
    const need = needs === null ? null : needs.find((group) => !satisfies(app.scopes, group));
    if (need !== undefined) {
      const what = need === null ? "An app may not run it." : `Required access: ${need.map((h) => `\`${h}\``).join(" or ")}.`;
      // ACCESS_DENIED is in no mutation error enum: a caller that lists its codes gets one of them.
      return { ok: false, userErrors: [{ field: defaultField, message: `Access denied for ${action}. ${what}`, code: opts.allowedCodes ? clampCode("ACCESS_DENIED", opts.allowedCodes, fallback) : "ACCESS_DENIED" }] };
    }
    // An app changes only its own contracts and drafts: refused before governance stores a request or hands one to Base. The action checks again under its lock.
    if (action.startsWith("cm.subscription.") && !(await ownsSubscriptionTarget(ctx.db, ctx.orgId, app.appId, params))) {
      return { ok: false, userErrors: [{ field: defaultField, message: NOT_CONTRACT_OWNER, code: opts.allowedCodes ? clampCode("INVALID", opts.allowedCodes, fallback) : "INVALID" }] };
    }
    // And only its own selling plan groups (never the shop's or another app's), refused the same way.
    if (action.startsWith("cm.selling_plan_group.") && !(await ownsSellingPlanGroup(ctx.db, ctx.orgId, app.appId, params))) {
      return { ok: false, userErrors: [{ field: defaultField, message: NOT_GROUP_OWNER, code: opts.allowedCodes ? clampCode("INVALID", opts.allowedCodes, fallback) : "INVALID" }] };
    }
  }
  try {
    const actor = { ...actorFor(ctx.runtime, ctx.hono), orgId: ctx.orgId };
    const idempotencyKey = requestKey(ctx, opts.keySuffix) ?? randomUUIDv7();
    const out = await governed(ctx.runtime, { action, params, actor, idempotencyKey });
    ctx.hono.header("x-governance-request", out.request.id);

    if (out.kind === "executed") {
      return { ok: true, request: out.request, result: out.result };
    }
    if (out.kind === "pending" || out.kind === "handed_to_base") {
      const code = "PENDING_APPROVAL";
      const approvals = `/admin/v1/orgs/${out.request.orgId}/approvals/${out.request.id}`;
      const reason = out.kind === "handed_to_base"
        ? "this action moves money, which Base runs; the request is with Base"
        : out.request.reason;
      ctx.governanceEvents.push({
        action,
        requestId: out.request.id,
        status: out.kind === "handed_to_base" ? "handed_to_base" : "pending_approval",
        code,
        level: out.request.level,
        reason,
        approvals,
      });
      return {
        ok: false,
        userErrors: [{
          field: defaultField,
          message: `PENDING_APPROVAL: ${reason} (requestId: ${out.request.id})`,
          code: opts.allowedCodes ? clampCode(code, opts.allowedCodes, fallback) : code,
        }],
      };
    }
    const statusMsg = out.kind === "running"
      ? "this request is already being run by another call"
      : (out.request.outcome && "ok" in out.request.outcome && !out.request.outcome.ok ? out.request.outcome.error : `the request is ${out.request.status}`);
    const code = opts.allowedCodes ? clampCode("GOVERNANCE_DENIED", opts.allowedCodes, fallback) : "GOVERNANCE_DENIED";
    return { ok: false, userErrors: [{ field: defaultField, message: statusMsg, code }] };
  } catch (error) {
    const mapped = mapWriteError(error, defaultField, opts.allowedCodes, fallback);
    if (mapped) return { ok: false, userErrors: mapped };
    throw error;
  }
}

async function uniqueProductHandle(ctx: AdminGraphqlCtx, title: string): Promise<string> {
  const base = slugifyHandle(title);
  const existing = await ctx.db.select({ handle: products.handle }).from(products).where(eq(products.orgId, ctx.orgId));
  const taken = new Set(existing.map((r) => r.handle.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function mapProductBody(input: Record<string, unknown>): { body: Record<string, unknown>; error?: GenericUserError } {
  const body: Record<string, unknown> = {};
  if (input.title !== undefined && input.title !== null) body.title = input.title;
  if (input.handle !== undefined && input.handle !== null && String(input.handle).trim() !== "") body.handle = String(input.handle).trim().toLowerCase();
  if (input.descriptionHtml !== undefined && input.descriptionHtml !== null) body.descriptionHtml = input.descriptionHtml;
  if (input.vendor !== undefined && input.vendor !== null) body.vendor = input.vendor;
  if (input.productType !== undefined && input.productType !== null) body.productType = input.productType;
  if (input.tags !== undefined && input.tags !== null) body.tags = input.tags;
  if (input.seo !== undefined && input.seo !== null) body.seo = input.seo;
  if (input.status !== undefined && input.status !== null) {
    const st = String(input.status).toLowerCase();
    if (st !== "active" && st !== "draft" && st !== "archived") {
      return { body, error: { field: ["product", "status"], message: `Status '${input.status}' is not supported; use ACTIVE, DRAFT, or ARCHIVED`, code: "INVALID" } };
    }
    body.status = st;
  }
  if (input.category !== undefined) {
    if (input.category === null) body.categoryId = null;
    else {
      const raw = String(input.category);
      const parsed = parseAdminGid(raw);
      body.categoryId = parsed?.type === "TaxonomyCategory" ? parsed.id : categoryIdOf(raw);
    }
  }
  return { body };
}

/** CreateMediaInput as cm.product_media.set takes it. An image is the default kind, so it is sent without one. */
const mediaBody = (m: { originalSource: string; alt?: string | null; mediaContentType: string }) => ({
  originalSource: m.originalSource, ...(m.alt != null ? { alt: m.alt } : {}), ...(m.mediaContentType === "IMAGE" ? {} : { kind: m.mediaContentType.toLowerCase() }),
});

const PRODUCT_CREATE_UNSUPPORTED = [
  "giftCard", "requiresSellingPlan", "templateSuffix", "giftCardTemplateSuffix", "combinedListingRole", "claimOwnership",
] as const;

const PRODUCT_UPDATE_UNSUPPORTED = [
  "requiresSellingPlan", "templateSuffix", "giftCardTemplateSuffix", "deleteConflictingConstrainedMetafields",
] as const;

const UNSUPPORTED_VARIANT_BULK_FIELDS = [
  "optionValues", "metafields", "inventoryQuantities", "quantityAdjustments",
  "taxCode", "mediaSrc", "unitPriceMeasurement", "showUnitPrice", "requiresComponents", "published",
] as const;

function isNonDefaultValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(isNonDefaultValue);
  return true;
}

function unsupportedProductErrors(
  mutationName: "productCreate" | "productUpdate",
  input: Record<string, unknown>,
  keys: readonly string[],
): GenericUserError[] {
  const out: GenericUserError[] = [];
  for (const key of keys) {
    if (isNonDefaultValue(input[key])) {
      out.push({
        field: ["product", key],
        message: `${mutationName} does not support ${key}`,
        code: "INVALID",
      });
    }
  }
  return out;
}

type OptionCreateArg = {
  name?: string | null;
  position?: number | null;
  values?: { name?: string | null; linkedMetafieldValue?: string | null }[] | null;
  linkedMetafield?: unknown;
};

type NormalizedProductOption = { name: string; position?: number; values: { name: string }[] };

function prepareProductOptions(raw: unknown): { options: NormalizedProductOption[]; errors: GenericUserError[] } {
  if (raw === undefined || raw === null) return { options: [], errors: [] };
  if (!Array.isArray(raw)) {
    return { options: [], errors: [{ field: ["product", "productOptions"], message: "productOptions must be a list", code: "INVALID" }] };
  }
  if (raw.length === 0) return { options: [], errors: [] };
  const list = raw as OptionCreateArg[];
  const errors: GenericUserError[] = [];
  if (list.length > 3) {
    errors.push({ field: ["product", "productOptions"], message: "A product may have at most three options.", code: "OPTIONS_OVER_LIMIT" });
  }
  const hasPos = list.some((o) => o.position != null);
  const missingPos = list.some((o) => o.position == null);
  if (hasPos && missingPos) {
    errors.push({ field: ["product", "productOptions"], message: "Supply positions for all new options or omit them all.", code: "OPTION_POSITION_MISSING" });
  }
  const seenNames = new Set<string>();
  const seenPositions = new Set<number>();
  const normalized: NormalizedProductOption[] = [];

  for (const [i, opt] of list.entries()) {
    const base = ["product", "productOptions", String(i)];
    if (opt.linkedMetafield != null) {
      errors.push({ field: [...base, "linkedMetafield"], message: "Linked metafield options are not supported", code: "INVALID" });
    }
    const name = typeof opt.name === "string" ? opt.name.trim() : "";
    if (!name) {
      errors.push({ field: [...base, "name"], message: "Option name is required.", code: "INVALID_NAME" });
    } else if (name.length > 255) {
      errors.push({ field: [...base, "name"], message: "Option names may be at most 255 characters.", code: "OPTION_NAME_TOO_LONG" });
    } else {
      const lower = name.toLowerCase();
      if (seenNames.has(lower)) {
        errors.push({ field: [...base, "name"], message: "Option already exists.", code: "OPTION_ALREADY_EXISTS" });
      }
      seenNames.add(lower);
    }

    if (opt.position != null) {
      if (!Number.isSafeInteger(opt.position) || opt.position < 1 || opt.position > list.length || seenPositions.has(opt.position)) {
        errors.push({ field: [...base, "position"], message: "Use distinct sequential option positions starting at 1.", code: "POSITION_OUT_OF_BOUNDS" });
      } else {
        seenPositions.add(opt.position);
      }
    }

    const rawValues = opt.values ?? [];
    if (!rawValues.length) {
      errors.push({ field: [...base, "values"], message: "Supply values for this option.", code: "OPTION_VALUES_MISSING" });
      continue;
    }
    if (rawValues.length > 2048) {
      errors.push({ field: [...base, "values"], message: "Too many option values.", code: "OPTION_VALUES_OVER_LIMIT" });
      continue;
    }
    const seenVals = new Set<string>();
    const values: { name: string }[] = [];
    for (const [j, val] of rawValues.entries()) {
      const vBase = [...base, "values", String(j)];
      if (val.linkedMetafieldValue != null) {
        errors.push({ field: [...vBase, "linkedMetafieldValue"], message: "Linked metafield option values are not supported", code: "INVALID" });
      }
      const vName = typeof val.name === "string" ? val.name.trim() : "";
      if (!vName) {
        errors.push({ field: [...vBase, "name"], message: "Option value name is required.", code: "INVALID_NAME" });
      } else if (vName.length > 255) {
        errors.push({ field: [...vBase, "name"], message: "Option value names may be at most 255 characters.", code: "OPTION_VALUE_NAME_TOO_LONG" });
      } else {
        const lower = vName.toLowerCase();
        if (seenVals.has(lower)) {
          errors.push({ field: [...vBase, "name"], message: "Option values must be distinct.", code: "DUPLICATED_OPTION_VALUE" });
        }
        seenVals.add(lower);
        values.push({ name: vName });
      }
    }
    normalized.push({ name, ...(opt.position != null ? { position: opt.position } : {}), values });
  }
  return { options: errors.length ? [] : normalized, errors };
}

type ProductMetafieldInput = {
  id?: string | null;
  namespace?: string | null;
  key?: string | null;
  value?: string | null;
  type?: string | null;
};

type PreparedProductMetafield = {
  ownerType: "PRODUCT";
  namespace: string;
  key: string;
  value: string;
  type?: string;
};

const PLACEHOLDER_OWNER_ID = "00000000-0000-0000-0000-000000000000";

function prefixProductField(errors: GenericUserError[], replaceRoot?: [string, string]): GenericUserError[] {
  return errors.map((e) => {
    if (!e.field?.length) return e;
    const mapped = replaceRoot && e.field[0] === replaceRoot[0] ? [replaceRoot[1], ...e.field.slice(1)] : e.field;
    return { ...e, field: mapped[0] === "product" ? mapped : ["product", ...mapped] };
  });
}

async function prepareProductMetafields(
  ctx: AdminGraphqlCtx,
  raw: unknown,
  productId: string | null,
): Promise<{ entries: PreparedProductMetafield[]; errors: GenericUserError[] }> {
  if (raw === undefined || raw === null) return { entries: [], errors: [] };
  if (!Array.isArray(raw)) {
    return { entries: [], errors: [{ field: ["product", "metafields"], message: "metafields must be a list", code: "INVALID" }] };
  }
  if (raw.length === 0) return { entries: [], errors: [] };
  if (raw.length > 25) {
    return { entries: [], errors: [{ field: ["product", "metafields"], message: "Provide at most 25 metafields", code: "INVALID" }] };
  }
  const inputs = raw as ProductMetafieldInput[];
  const errors: GenericUserError[] = [];
  const entries: PreparedProductMetafield[] = [];
  const seen = new Set<string>();

  const legacyIds: bigint[] = [];
  const uuids: string[] = [];
  const parsedIds = new Map<number, ReturnType<typeof parseTypedGid>>();
  if (productId) {
    for (const [i, item] of inputs.entries()) {
      if (item.id == null) continue;
      const parsed = parseTypedGid(item.id, "Metafield");
      parsedIds.set(i, parsed);
      if (parsed?.kind === "legacy") legacyIds.push(parsed.legacyId);
      else if (parsed?.kind === "uuid") uuids.push(parsed.id);
    }
  }
  const existingByLegacy = new Map<bigint, typeof metafields.$inferSelect>();
  const existingByUuid = new Map<string, typeof metafields.$inferSelect>();
  if (productId && (legacyIds.length || uuids.length)) {
    const conds = [
      legacyIds.length ? inArray(metafields.legacyId, legacyIds) : undefined,
      uuids.length ? inArray(metafields.id, uuids) : undefined,
    ].filter((c): c is NonNullable<typeof c> => Boolean(c));
    const existingRows = await ctx.db.select().from(metafields).where(and(
      eq(metafields.orgId, ctx.orgId),
      eq(metafields.ownerType, "PRODUCT"),
      eq(metafields.ownerId, productId),
      conds.length === 1 ? conds[0] : or(...conds),
    ));
    for (const row of existingRows) {
      existingByLegacy.set(row.legacyId, row);
      existingByUuid.set(row.id, row);
    }
  }

  for (const [i, item] of inputs.entries()) {
    const base = ["product", "metafields", String(i)];
    let namespace = item.namespace ?? undefined;
    let key = item.key ?? undefined;
    let type = item.type ?? undefined;

    if (item.id != null) {
      if (!productId) {
        errors.push({ field: [...base, "id"], message: "Metafield id cannot be specified when creating a product", code: "INVALID" });
        continue;
      }
      const parsed = parsedIds.get(i);
      if (!parsed) {
        errors.push({ field: [...base, "id"], message: "Invalid metafield id", code: "INVALID" });
        continue;
      }
      const existing = parsed.kind === "legacy" ? existingByLegacy.get(parsed.legacyId) : existingByUuid.get(parsed.id);
      if (!existing) {
        errors.push({ field: [...base, "id"], message: "Metafield not found on this product", code: "NOT_FOUND" });
        continue;
      }
      if (namespace !== undefined && namespace !== existing.namespace) {
        errors.push({ field: [...base, "namespace"], message: "Metafield namespace cannot be changed", code: "INVALID" });
        continue;
      }
      if (key !== undefined && key !== existing.key) {
        errors.push({ field: [...base, "key"], message: "Metafield key cannot be changed", code: "INVALID" });
        continue;
      }
      namespace = existing.namespace;
      key = existing.key;
      if (type === undefined) type = existing.type;
    }

    const trimmedNamespace = namespace?.trim();
    if (!trimmedNamespace) {
      errors.push({ field: [...base, "namespace"], message: "An explicit namespace is required", code: "BLANK" });
      continue;
    }
    const trimmedKey = key?.trim();
    if (!trimmedKey) {
      errors.push({ field: [...base, "key"], message: "Metafield key is required", code: "BLANK" });
      continue;
    }
    if (item.value == null) {
      errors.push({ field: [...base, "value"], message: "Metafield value is required", code: "BLANK" });
      continue;
    }
    const dedupe = `${trimmedNamespace}|${trimmedKey}`;
    if (seen.has(dedupe)) {
      errors.push({ field: base, message: "The same metafield appears twice", code: "INVALID" });
      continue;
    }
    seen.add(dedupe);
    entries.push({ ownerType: "PRODUCT", namespace: trimmedNamespace, key: trimmedKey, value: item.value, ...(type !== undefined ? { type } : {}) });
  }

  if (errors.length) return { entries: [], errors };

  try {
    governedMetafieldParams(ctx.orgId, {
      metafields: entries.map((e) => ({ ...e, ownerId: productId ?? PLACEHOLDER_OWNER_ID })),
    });
  } catch (error) {
    const mapped = mapWriteError(error, ["product", "metafields"]);
    if (!mapped) throw error;
    return { entries: [], errors: prefixProductField(mapped) };
  }

  const defs = await readMetafieldDefinitions(ctx.db, ctx.orgId, entries);
  for (const [i, entry] of entries.entries()) {
    const base = ["product", "metafields", String(i)];
    const def = defs.get(definitionKey(entry.ownerType, entry.namespace, entry.key));
    const effectiveType = def?.type ?? entry.type;
    if (!effectiveType) {
      errors.push({ field: [...base, "type"], message: `type is required when no definition exists for ${entry.namespace}.${entry.key}`, code: "BLANK" });
      continue;
    }
    if (def && entry.type && entry.type !== def.type) {
      errors.push({ field: [...base, "type"], message: `type must be ${def.type} (the definition's type)`, code: "INVALID_TYPE" });
      continue;
    }
    try {
      normalizeValue(effectiveType, entry.value);
    } catch (error) {
      const mapped = mapWriteError(error, [...base, "value"]);
      if (!mapped) throw error;
      errors.push(...mapped.map((err) => ({ ...err, field: [...base, "value"] })));
    }
  }
  return { entries: errors.length ? [] : entries, errors };
}

function findProductMediaByGid(rows: Awaited<ReturnType<typeof productMediaRows>>, gid: string) {
  const parsed = parseAdminGid(gid);
  if (!parsed) return null;
  const key = parseTypedGid(gid, parsed.type);
  if (!key) return null;
  const row = rows.find((item) => (key.kind === "legacy" ? item.legacyId === key.legacyId : item.id === key.id));
  return row && MEDIA_TYPENAME[row.kind] === parsed.type ? row : null;
}

function mergeTags(current: readonly string[], incoming: readonly string[], mode: "add" | "remove"): string[] {
  const cleaned = incoming.map((t) => t.trim()).filter(Boolean);
  if (mode === "remove") {
    const gone = new Set(cleaned.map((t) => t.toLowerCase()));
    return current.filter((t) => !gone.has(t.toLowerCase()));
  }
  const seen = new Set(current.map((t) => t.toLowerCase()));
  const out = [...current];
  for (const tag of cleaned) {
    const k = tag.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(tag);
    }
  }
  return out;
}

async function syncProductCollections(
  ctx: AdminGraphqlCtx,
  productId: string,
  rawIds: unknown,
  add: boolean,
  errors: GenericUserError[],
): Promise<void> {
  const gids = Array.isArray(rawIds) ? rawIds as string[] : [];
  const fieldName = add ? "collectionsToJoin" : "collectionsToLeave";
  const prefix = add ? "join" : "leave";
  const seen = new Set<string>();
  for (const [i, colGid] of gids.entries()) {
    const col = await findCollectionByGid(ctx, colGid);
    if (!col) {
      errors.push({ field: ["product", fieldName, String(i)], message: `Collection ${colGid} not found`, code: "NOT_FOUND" });
      continue;
    }
    if (seen.has(col.id)) continue;
    seen.add(col.id);
    const keySuffix = `${prefix}:${i}`;
    const prior = await findPriorGovRequest(ctx, "cm.collection.update", keySuffix);
    const replay = prior && prior.id === col.id && prior.productId === productId && prior.add === add;
    const params: Params = replay ? prior : { id: col.id, productId, expectedVersion: col.version, add };
    const cRes = await runGoverned(ctx, "cm.collection.update", params, {
      field: ["product", fieldName, String(i)],
      keySuffix,
    });
    if (!cRes.ok) errors.push(...cRes.userErrors);
    else ctx.memo.clear();
  }
}

// ---- Mutation resolvers ---------------------------------------------------------------------

type StockLocation = { locationId: string; ledgerDocumentUri?: string | null; changeFromQuantity?: number | null };
type InventoryDeltaInput = {
  name: string; reason: string; referenceDocumentUri?: string | null;
  changes: (StockLocation & { inventoryItemId: string; delta: number })[];
};
type InventoryMoveInput = {
  reason: string; referenceDocumentUri: string;
  changes: { inventoryItemId: string; quantity: number; from: StockLocation & { name: string }; to: StockLocation & { name: string } }[];
};

async function changeStock(ctx: AdminGraphqlCtx, input: InventoryDeltaInput | InventoryMoveInput) {
  const moving = !("name" in input);
  const fallbackCode = moving ? "MOVE_QUANTITIES_FAILED" : "ADJUST_QUANTITIES_FAILED";
  const fail = (path: string[], code: string, message: string) => ({
    inventoryAdjustmentGroup: null, userErrors: [{ field: ["input", ...path], code, message }],
  });
  const { changes, reason, referenceDocumentUri } = input;
  if (!changes.length || changes.length > 250) return fail(["changes"], fallbackCode, "Supply between 1 and 250 changes.");
  if (!(ADJUST_REASONS as readonly string[]).includes(reason)) return fail(["reason"], "INVALID_REASON", "Invalid inventory reason.");
  if ("name" in input && !(QUANTITY_NAMES as readonly string[]).includes(input.name)) {
    return fail(["name"], "INVALID_QUANTITY_NAME", "Invalid inventory quantity name.");
  }

  const variantsById = new Map<string, typeof variants.$inferSelect>();
  const locsById = new Map<string, typeof locations.$inferSelect>();
  const entries = [];
  for (const [i, change] of changes.entries()) {
    const path = ["changes", String(i)];
    const missingBalance = (...side: string[]) =>
      fail([...path, ...side, "changeFromQuantity"], fallbackCode, "Supply the current quantity or explicit null.");
    if ("from" in change) {
      if (change.from.changeFromQuantity === undefined) return missingBalance("from");
      if (change.to.changeFromQuantity === undefined) return missingBalance("to");
    } else if (change.changeFromQuantity === undefined) {
      return missingBalance();
    }
    const item = await findInventoryItemByGid(ctx, change.inventoryItemId);
    if (!item) return fail([...path, "inventoryItemId"], "INVALID_INVENTORY_ITEM", "Inventory item not found.");
    variantsById.set(item.id, item);
    const source = "from" in change ? change.from : change;
    const loc = await findLocationByGid(ctx, source.locationId);
    if (!loc?.active) {
      if ("from" in change) path.push("from");
      return fail([...path, "locationId"], "INVALID_LOCATION", "Location not found or inactive.");
    }
    locsById.set(loc.id, loc);
    const position = (end: StockLocation) => ({
      locationId: loc.id, inventoryItemId: item.id, changeFromQuantity: end.changeFromQuantity ?? null,
      ...(end.ledgerDocumentUri != null ? { ledgerDocumentUri: end.ledgerDocumentUri } : {}),
    });
    if ("delta" in change) {
      entries.push({ ...position(change), delta: change.delta });
      continue;
    }
    const destination = await findLocationByGid(ctx, change.to.locationId);
    if (!destination?.active) return fail([...path, "to", "locationId"], "INVALID_LOCATION", "Destination location not found or inactive.");
    if (destination.id !== loc.id) return fail([...path, "to", "locationId"], "DIFFERENT_LOCATIONS", "Use a transfer to move stock between locations.");
    if (change.quantity <= 0) return fail([...path, "quantity"], "INVALID_QUANTITY_NEGATIVE", "Move a positive quantity.");
    entries.push({
      quantity: change.quantity,
      from: { ...position(change.from), name: change.from.name },
      to: { ...position(change.to), name: change.to.name },
    });
  }

  const body = { reason, ...(referenceDocumentUri != null ? { referenceDocumentUri } : {}), changes: entries };
  const allowedCodes = new Set([
    "INVALID_REASON", "INVALID_LOCATION", "INVALID_INVENTORY_ITEM", "INVALID_QUANTITY_NAME", "INVALID_QUANTITY_TOO_HIGH",
    "INVALID_REFERENCE_DOCUMENT", "CHANGE_FROM_QUANTITY_STALE", "NON_MUTABLE_INVENTORY_ITEM",
    "PENDING_APPROVAL", "GOVERNANCE_DENIED", "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
    ...(moving ? ["DIFFERENT_LOCATIONS", "SAME_QUANTITY_NAME", "INVALID_QUANTITY_NEGATIVE"] : ["INVALID_QUANTITY_TOO_LOW"]),
  ]);
  const ran = await runGoverned(ctx, moving ? "cm.inventory.move" : "cm.inventory.adjust",
    "name" in input ? { inventoryDelta: true, body: { ...body, name: input.name } } : { body },
    { field: ["input", "changes"], allowedCodes, fallbackCode });
  return inventoryResult(ctx, ran, variantsById, locsById);
}

function inventoryResult(
  ctx: AdminGraphqlCtx, ran: Awaited<ReturnType<typeof runGoverned>>,
  variantsById: Map<string, typeof variants.$inferSelect>, locsById: Map<string, typeof locations.$inferSelect>,
) {
  if (!ran.ok) return { inventoryAdjustmentGroup: null, userErrors: ran.userErrors };

  const resultBody = shownBody(ran.result) as {
    inventoryAdjustmentGroup: {
      reason: string;
      referenceDocumentUri: string | null;
      changes: { name: string; delta: number; inventoryItemId: string; locationId: string; quantityAfterChange: number; ledgerDocumentUri: string | null }[];
    } | null;
  };
  const group = resultBody.inventoryAdjustmentGroup;
  if (!group) return { inventoryAdjustmentGroup: null, userErrors: [] };
  ctx.memo.clear();

  return {
    inventoryAdjustmentGroup: {
      __typename: "InventoryAdjustmentGroup",
      id: adminGid("InventoryAdjustmentGroup", ran.request.id),
      createdAt: iso(ran.request.createdAt),
      reason: group.reason,
      referenceDocumentUri: group.referenceDocumentUri,
      changes: (filter?: { inventoryItemIds?: string[] | null; locationIds?: string[] | null; quantityNames?: string[] | null }) =>
        group.changes
          .filter((ch) => {
            if (filter?.quantityNames?.length && !filter.quantityNames.includes(ch.name)) return false;
            const v = variantsById.get(ch.inventoryItemId);
            if (filter?.inventoryItemIds?.length && (!v || !filter.inventoryItemIds.includes(adminGid("InventoryItem", v.legacyId)))) return false;
            const l = locsById.get(ch.locationId);
            if (filter?.locationIds?.length && (!l || !filter.locationIds.includes(adminGid("Location", l.id)))) return false;
            return true;
          })
          .map((ch) => ({
            delta: ch.delta,
            name: ch.name,
            quantityAfterChange: ch.quantityAfterChange,
            ledgerDocumentUri: ch.ledgerDocumentUri,
            item: variantsById.get(ch.inventoryItemId) ? inventoryItemNode(ctx, variantsById.get(ch.inventoryItemId)!) : null,
            location: locsById.get(ch.locationId) ? locationNode(ctx, locsById.get(ch.locationId)!) : null,
          })),
    },
    userErrors: [],
  };
}

type ManualPayment = {
  id: string;
  amount?: { amount: string; currencyCode: string } | null;
  processedAt?: string | null;
  paymentMethodName?: string | null;
};

const manualPaymentCodes = new Set(["INVALID", "GOVERNANCE_DENIED", "PENDING_APPROVAL"]);

// Both operations settle the same pending balance. No card is charged or captured by this action.
async function recordManualPayment(ctx: AdminGraphqlCtx, input: ManualPayment, markPaid: boolean) {
  const field = markPaid ? ["input", "id"] : ["id"];
  const invalid = (name: string, code: string, message: string) => ({ order: null, userErrors: [{ field: [name], code, message }] });
  const order = await findOrderByGid(ctx, input.id);
  if (!order) return { order: null, userErrors: [{ field, code: "ORDER_NOT_FOUND", message: "Order not found" }] };
  if (input.processedAt != null) return invalid("processedAt", "PROCESSED_AT_INVALID", "Manual payments are recorded at settlement time");
  if (input.paymentMethodName != null && input.paymentMethodName !== "manual") {
    return invalid("paymentMethodName", "GATEWAY_NOT_FOUND", "Only the manual payment method is available");
  }
  try {
    const prior = await findPriorGovRequest(ctx, "cm.order.mark_as_paid");
    const amount = prior?.id === order.id && typeof prior.amountMinor === "string"
      ? BigInt(prior.amountMinor) : await manualAmount(ctx.db, order);
    if (input.amount) {
      if (input.amount.currencyCode !== order.currency) return invalid("amount", "CURRENCY_MISMATCH", "Use the order currency");
      const asked = parseMoneyToMinor(input.amount.amount, order.currency);
      if (asked === null || asked <= 0n) return invalid("amount", "AMOUNT_NOT_POSITIVE", "Use a positive amount in the order currency");
      if (asked > amount) return invalid("amount", "AMOUNT_EXCEEDS_BALANCE", "Amount exceeds the unpaid balance");
      if (asked < amount) return invalid("amount", "INVALID", "Partial manual payments are unavailable");
    }
    const ran = await runGoverned(ctx, "cm.order.mark_as_paid", { id: order.id, amountMinor: amount.toString() }, {
      field, allowedCodes: manualPaymentCodes,
    });
    if (!ran.ok) return { order: null, userErrors: ran.userErrors.map(e => e.field?.[0] === "id" ? { ...e, field } : e) };
    ctx.memo.clear();
    const fresh = await findOrderByGid(ctx, input.id);
    return { order: fresh && orderNode(ctx, fresh), userErrors: [] };
  } catch (error) {
    const errors = mapWriteError(error, field, manualPaymentCodes);
    if (!errors) throw error;
    return { order: null, userErrors: errors.map(e => ({ ...e, field })) };
  }
}

async function changeOrderStatus(ctx: AdminGraphqlCtx, id: string, action: "cm.order.close" | "cm.order.open") {
  const order = await findOrderByGid(ctx, id);
  if (!order) return { order: null, userErrors: [{ field: ["input", "id"], message: "Order not found", code: "NOT_FOUND" }] };
  const ran = await runGoverned(ctx, action, { idOrNumber: order.id }, { field: ["input"] });
  if (!ran.ok) return { order: null, userErrors: ran.userErrors };
  ctx.memo.clear();
  const fresh = await findOrderByGid(ctx, id);
  return { order: fresh ? orderNode(ctx, fresh) : null, userErrors: [] };
}

function inventoryPatch(input: Record<string, unknown>, currency: string): Params {
  const patch: Params = customsCodes(input, ["input"]);
  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case "tracked": patch.inventoryTracked = value; break;
      case "sku": case "requiresShipping": patch[key] = value; break;
      case "countryCodeOfOrigin": patch.countryOfOrigin = value; break;
      case "provinceCodeOfOrigin": patch.provinceOfOrigin = value; break;
      case "harmonizedSystemCode": case "countryHarmonizedSystemCodes": break;
      case "measurement": {
        const weight = (value as { weight?: { value: number; unit: string } | null } | null)?.weight;
        if (weight === undefined) throw userError(400, ["input", key], "Specify a weight or clear it with weight: null", "INVALID");
        patch.weightGrams = weight === null ? null : weightToGrams(weight.value, weight.unit);
        break;
      }
      case "cost": {
        const cost = parseMoneyToMinor(value, currency);
        if (value !== null && (cost === null || cost < 0n || cost > BigInt(Number.MAX_SAFE_INTEGER))) {
          throw userError(400, ["input", key], "Cost must be a nonnegative amount in the shop currency", "INVALID");
        }
        patch.costMinor = cost === null ? null : minorAsNumber(cost);
        break;
      }
      default: throw userError(400, ["input", key], "This inventory property is unsupported", "INVALID");
    }
  }
  return patch;
}

export const mutationResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  productCreate: async (_p, args: { product?: Record<string, unknown> | null; media?: { originalSource: string; alt?: string | null; mediaContentType: string }[] | null }, ctx) => {
    const shop = await shopNode(ctx);
    const input = args.product ?? {};
    const unsupported = unsupportedProductErrors("productCreate", input, PRODUCT_CREATE_UNSUPPORTED);
    if (unsupported.length) return { product: null, shop, userErrors: unsupported };

    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) {
      return { product: null, shop, userErrors: [{ field: ["product", "title"], message: "Title can't be blank", code: "BLANK" }] };
    }
    const { body, error } = mapProductBody(input);
    if (error) return { product: null, shop, userErrors: [error] };

    const { options: normalizedOptions, errors: optionErrors } = prepareProductOptions(input.productOptions);
    if (optionErrors.length) return { product: null, shop, userErrors: optionErrors };

    const { entries: preparedMetafields, errors: metafieldErrors } = await prepareProductMetafields(ctx, input.metafields, null);
    if (metafieldErrors.length) return { product: null, shop, userErrors: metafieldErrors };

    body.title = title;
    // Always seed the standalone default variant (Shopify always creates a default variant on productCreate;
    // when productOptions is provided, cm.product_options.edit replaces its synthetic Title option and binds
    // the initial variant to each option's first value).
    body.variants = [{ priceMinor: 0 }];
    const prior = await findPriorGovRequest(ctx, "cm.product.create");
    const priorBody = prior?.body as Record<string, unknown> | undefined;
    if (!body.handle) {
      if (priorBody && priorBody.title === title && typeof priorBody.handle === "string") body.handle = priorBody.handle;
      else body.handle = await uniqueProductHandle(ctx, title);
    }

    const ran = await runGoverned(ctx, "cm.product.create", { body }, { field: ["product"] });
    if (!ran.ok) return { product: null, shop, userErrors: ran.userErrors };
    const created = shownBody(ran.result) as { id: string; version?: number };
    const errors: GenericUserError[] = [];

    if (normalizedOptions.length > 0) {
      const optBody: Params = { operation: "create", options: normalizedOptions };
      const priorOpt = await findPriorGovRequest(ctx, "cm.product_options.edit", "options");
      const replayOpt = priorOpt && priorOpt.productId === created.id && canonicalJson((priorOpt.body ?? {}) as Params) === canonicalJson(optBody);
      try {
        let optParams: Params;
        if (replayOpt) {
          optParams = priorOpt;
        } else {
          const [prodRow] = await ctx.db.select({ version: products.version }).from(products)
            .where(and(eq(products.orgId, ctx.orgId), eq(products.id, created.id)));
          const snapshot = await optionEditSnapshot(ctx.db, ctx.orgId, created.id, optBody);
          optParams = { productId: created.id, expectedVersion: prodRow?.version ?? created.version ?? 1, snapshot, body: optBody };
        }
        const optRes = await runGoverned(ctx, "cm.product_options.edit", optParams, {
          field: ["product", "productOptions"],
          keySuffix: "options",
        });
        if (!optRes.ok) errors.push(...prefixProductField(optRes.userErrors, ["options", "productOptions"]));
      } catch (err) {
        const mapped = mapWriteError(err, ["product", "productOptions"]);
        if (!mapped) throw err;
        errors.push(...prefixProductField(mapped, ["options", "productOptions"]));
      }
    }

    if (args.media?.length) {
      const mRes = await runGoverned(ctx, "cm.product_media.set", {
        id: created.id,
        body: { media: args.media.map(mediaBody) },
      }, { field: ["media"], keySuffix: "media" });
      if (!mRes.ok) errors.push(...mRes.userErrors);
    }

    await syncProductCollections(ctx, created.id, input.collectionsToJoin, true, errors);

    if (preparedMetafields.length > 0) {
      const { body: mfBody } = governedMetafieldParams(ctx.orgId, {
        metafields: preparedMetafields.map((entry) => ({ ...entry, ownerId: created.id })),
      });
      const mfRes = await runGoverned(ctx, "cm.metafield.set", { body: mfBody }, {
        field: ["product", "metafields"],
        keySuffix: "metafields",
      });
      if (!mfRes.ok) errors.push(...prefixProductField(mfRes.userErrors));
    }

    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), eq(products.id, created.id)));
    return { product: fresh ? productNode(ctx, fresh) : null, shop, userErrors: errors };
  },

  productUpdate: async (
    _p,
    args: {
      product?: Record<string, unknown> | null;
      identifier?: { id?: string | null; handle?: string | null } | null;
      media?: { originalSource: string; alt?: string | null; mediaContentType: string }[] | null;
    },
    ctx,
  ) => {
    const input = args.product ?? {};
    const targetId = (typeof input.id === "string" ? input.id : null) ?? args.identifier?.id ?? null;
    let current = targetId ? await findProductByGid(ctx, targetId) : null;
    if (!current && args.identifier?.handle) {
      const [byHandle] = await ctx.db.select().from(products)
        .where(and(eq(products.orgId, ctx.orgId), eq(products.handle, args.identifier.handle.trim().toLowerCase())));
      current = byHandle ?? null;
    }
    if (!current) {
      return { product: null, userErrors: [{ field: ["product", "id"], message: "Product does not exist", code: "NOT_FOUND" }] };
    }

    const unsupported = unsupportedProductErrors("productUpdate", input, PRODUCT_UPDATE_UNSUPPORTED);
    if (unsupported.length) return { product: null, userErrors: unsupported };

    const { body, error } = mapProductBody(input);
    if (error) return { product: null, userErrors: [error] };

    const { entries: preparedMetafields, errors: metafieldErrors } = await prepareProductMetafields(ctx, input.metafields, current.id);
    if (metafieldErrors.length) return { product: null, userErrors: metafieldErrors };

    const oldHandle = current.handle;
    const errors: GenericUserError[] = [];

    if (Object.keys(body).length > 0) {
      const prior = await findPriorGovRequest(ctx, "cm.product.update");
      const replay = prior && prior.id === current.id && canonicalJson((prior.body ?? {}) as Params) === canonicalJson(body as Params);
      const params: Params = replay ? prior : { id: current.id, expectedVersion: current.version, body };
      const ran = await runGoverned(ctx, "cm.product.update", params, { field: ["product"] });
      if (!ran.ok) return { product: null, userErrors: ran.userErrors };
    }

    if (input.redirectNewHandle === true) {
      const priorRedir = await findPriorGovRequest(ctx, "cm.redirect.create", "redirect");
      const newHandle = typeof body.handle === "string" ? body.handle : oldHandle;
      if (priorRedir) {
        const rRes = await runGoverned(ctx, "cm.redirect.create", priorRedir, {
          field: ["product", "redirectNewHandle"],
          keySuffix: "redirect",
        });
        if (!rRes.ok && !rRes.userErrors.every((e) => e.code === "CONFLICT")) {
          errors.push(...rRes.userErrors);
        }
      } else if (newHandle.toLowerCase() !== oldHandle.toLowerCase()) {
        const oldPath = `/products/${oldHandle}`;
        const newPath = `/products/${newHandle}`;
        const [existingRedirect] = await ctx.db.select({ id: urlRedirects.id })
          .from(urlRedirects)
          .where(and(eq(urlRedirects.orgId, ctx.orgId), sql`lower(${urlRedirects.path}) = lower(${oldPath})`))
          .limit(1);
        if (!existingRedirect) {
          const rRes = await runGoverned(ctx, "cm.redirect.create", { body: { path: oldPath, target: newPath } }, {
            field: ["product", "redirectNewHandle"],
            keySuffix: "redirect",
          });
          if (!rRes.ok && !rRes.userErrors.every((e) => e.code === "CONFLICT")) {
            errors.push(...rRes.userErrors);
          }
        }
      }
    }

    if (args.media?.length) {
      const mRes = await runGoverned(ctx, "cm.product_media.set", {
        id: current.id,
        body: { media: args.media.map(mediaBody) },
      }, { field: ["media"], keySuffix: "media" });
      if (!mRes.ok) errors.push(...mRes.userErrors);
    }

    await syncProductCollections(ctx, current.id, input.collectionsToJoin, true, errors);
    await syncProductCollections(ctx, current.id, input.collectionsToLeave, false, errors);

    if (preparedMetafields.length > 0) {
      const { body: mfBody } = governedMetafieldParams(ctx.orgId, {
        metafields: preparedMetafields.map((entry) => ({ ...entry, ownerId: current.id })),
      });
      const mfRes = await runGoverned(ctx, "cm.metafield.set", { body: mfBody }, {
        field: ["product", "metafields"],
        keySuffix: "metafields",
      });
      if (!mfRes.ok) errors.push(...prefixProductField(mfRes.userErrors));
    }

    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), eq(products.id, current.id)));
    return { product: fresh ? productNode(ctx, fresh) : null, userErrors: errors };
  },

  productVariantsBulkUpdate: async (
    _p,
    args: {
      productId: string;
      variants: Record<string, unknown>[];
      media?: unknown[] | null;
      allowPartialUpdates?: boolean | null;
    },
    ctx,
  ) => {
    const product = await findProductByGid(ctx, args.productId);
    if (!product) {
      return {
        product: null,
        productVariants: null,
        userErrors: [{ field: ["productId"], message: "Product does not exist", code: "PRODUCT_DOES_NOT_EXIST" }],
      };
    }

    if (args.media?.length) {
      return {
        product: productNode(ctx, product),
        productVariants: null,
        userErrors: [{ field: ["media"], message: "Upload product media separately", code: "INVALID_INPUT" }],
      };
    }

    const currency = (await loadShopRow(ctx))?.currency.trim() ?? "USD";
    const allOrgVariants = await ctx.db.select().from(variants).where(eq(variants.orgId, ctx.orgId));
    const byLegacy = new Map(allOrgVariants.map((v) => [v.legacyId, v]));
    const byUuid = new Map(allOrgVariants.map((v) => [v.id, v]));
    const mediaRows = (args.variants ?? []).some((item) => item.mediaId != null)
      ? await productMediaRows(ctx.db, ctx.orgId, product.id)
      : [];

    type Planned = { index: number; row: typeof variants.$inferSelect; action: "cm.price.set" | "cm.variant.update"; params: Params; field: string[] };
    const planned: Planned[] = [];
    const errors: GenericUserError[] = [];
    const seenVariantIds = new Set<string>();

    for (const [i, item] of (args.variants ?? []).entries()) {
      const baseField = ["variants", String(i)];
      if (typeof item.id !== "string" || !item.id.trim()) {
        errors.push({ field: [...baseField, "id"], message: "Variant id is required", code: "PRODUCT_VARIANT_ID_MISSING" });
        continue;
      }
      const parsed = parseTypedGid(item.id, "ProductVariant");
      const row = !parsed ? undefined : parsed.kind === "legacy" ? byLegacy.get(parsed.legacyId) : byUuid.get(parsed.id);
      if (!row) {
        errors.push({ field: [...baseField, "id"], message: "Product variant does not exist", code: "PRODUCT_VARIANT_DOES_NOT_EXIST" });
        continue;
      }
      if (row.productId !== product.id) {
        errors.push({ field: [...baseField, "id"], message: "Variant does not belong to the given product", code: "MUST_BE_FOR_THIS_PRODUCT" });
        continue;
      }
      if (seenVariantIds.has(row.id)) {
        errors.push({ field: [...baseField, "id"], message: "Duplicate variant id in variants list", code: "INVALID_INPUT" });
        continue;
      }
      seenVariantIds.add(row.id);

      const body: Record<string, unknown> = {};
      let bad = false;

      for (const key of UNSUPPORTED_VARIANT_BULK_FIELDS) {
        const present = key === "published" ? item[key] !== undefined && item[key] !== null : isNonDefaultValue(item[key]);
        if (present) {
          errors.push({
            field: [...baseField, key],
            message: `productVariantsBulkUpdate does not support ${key}`,
            code: key === "inventoryQuantities" ? "NO_INVENTORY_QUANTITIES_ON_VARIANTS_UPDATE" : "INVALID_INPUT",
          });
          bad = true;
        }
      }

      const variantCurrency = row.currency.trim() || currency;
      if (item.price !== undefined && item.price !== null) {
        const minor = parseMoneyToMinor(item.price, variantCurrency);
        if (minor === null || minor > BigInt(Number.MAX_SAFE_INTEGER)) { errors.push({ field: [...baseField, "price"], message: "Price must be a valid decimal money amount", code: "INVALID_VALUE" }); bad = true; }
        else if (minor < 0n) { errors.push({ field: [...baseField, "price"], message: "Price cannot be negative", code: "NEGATIVE_PRICE_VALUE" }); bad = true; }
        else body.priceMinor = minorAsNumber(minor);
      }
      if (item.compareAtPrice !== undefined) {
        if (item.compareAtPrice === null) body.compareAtMinor = null;
        else {
          const minor = parseMoneyToMinor(item.compareAtPrice, variantCurrency);
          if (minor === null || minor > BigInt(Number.MAX_SAFE_INTEGER)) { errors.push({ field: [...baseField, "compareAtPrice"], message: "Compare-at price must be a valid decimal money amount", code: "INVALID_VALUE" }); bad = true; }
          else if (minor < 0n) { errors.push({ field: [...baseField, "compareAtPrice"], message: "Compare-at price cannot be negative", code: "NEGATIVE_PRICE_VALUE" }); bad = true; }
          else body.compareAtMinor = minorAsNumber(minor);
        }
      }
      if (item.taxable !== undefined && item.taxable !== null) body.taxable = item.taxable;
      if (item.inventoryPolicy !== undefined && item.inventoryPolicy !== null) body.inventoryPolicy = String(item.inventoryPolicy).toLowerCase();

      if (item.mediaId !== undefined) {
        if (item.mediaId === null) {
          body.mediaId = null;
        } else {
          const asset = typeof item.mediaId === "string" ? findProductMediaByGid(mediaRows, item.mediaId) : null;
          if (!asset) {
            errors.push({ field: [...baseField, "mediaId"], message: "Media must belong to this product", code: "MUST_BE_FOR_THIS_PRODUCT" });
            bad = true;
          } else {
            body.mediaId = asset.id;
          }
        }
      }

      if (item.barcodes !== undefined && item.barcodes !== null) {
        if (!Array.isArray(item.barcodes)) {
          errors.push({ field: [...baseField, "barcodes"], message: "barcodes must be a list", code: "INVALID_INPUT" });
          bad = true;
        } else if (item.barcodes.length === 0) {
          body.barcode = null;
        } else if (item.barcodes.length > 1) {
          errors.push({ field: [...baseField, "barcodes"], message: "Only one barcode is supported per variant", code: "TOO_MANY_BARCODES" });
          bad = true;
        } else {
          const first = item.barcodes[0] as { value?: unknown; type?: unknown };
          if (first?.type != null) {
            errors.push({ field: [...baseField, "barcodes", "0", "type"], message: "Typed barcodes are not supported; omit type", code: "INVALID_BARCODE_TYPE" });
            bad = true;
          } else if (typeof first?.value !== "string" || !first.value.trim()) {
            errors.push({ field: [...baseField, "barcodes", "0", "value"], message: "Barcode cannot be blank", code: "BLANK_BARCODE_VALUE" });
            bad = true;
          } else {
            body.barcode = first.value;
          }
        }
      }

      if (item.inventoryItem && typeof item.inventoryItem === "object") {
        const inv = item.inventoryItem as Record<string, unknown>;
        const invField = [...baseField, "inventoryItem"];
        if (inv.sku !== undefined) body.sku = inv.sku;
        if (inv.tracked !== undefined && inv.tracked !== null) body.inventoryTracked = inv.tracked;
        if (inv.requiresShipping !== undefined && inv.requiresShipping !== null) body.requiresShipping = inv.requiresShipping;
        if (inv.cost !== undefined) {
          if (inv.cost === null) {
            body.costMinor = null;
          } else {
            const cost = parseMoneyToMinor(inv.cost, variantCurrency);
            if (cost === null || cost > BigInt(Number.MAX_SAFE_INTEGER)) {
              errors.push({ field: [...invField, "cost"], message: "Cost must be a nonnegative amount in the shop currency", code: "INVALID_VALUE" });
              bad = true;
            } else if (cost < 0n) {
              errors.push({ field: [...invField, "cost"], message: "Cost cannot be negative", code: "NEGATIVE_PRICE_VALUE" });
              bad = true;
            } else {
              body.costMinor = minorAsNumber(cost);
            }
          }
        }
        if (inv.countryCodeOfOrigin !== undefined) body.countryOfOrigin = inv.countryCodeOfOrigin;
        if (inv.provinceCodeOfOrigin !== undefined) body.provinceOfOrigin = inv.provinceCodeOfOrigin;
        if (inv.harmonizedSystemCode !== undefined || inv.countryHarmonizedSystemCodes !== undefined) {
          try {
            Object.assign(body, customsCodes(inv, invField));
          } catch (err) {
            const mapped = mapWriteError(err, invField, VARIANT_BULK_CODES, "INVALID_INPUT");
            if (!mapped) throw err;
            errors.push(...mapped);
            bad = true;
          }
        }
        if (inv.measurement !== undefined && inv.measurement !== null) {
          const meas = inv.measurement as { weight?: { value?: unknown; unit?: unknown } | null; shippingPackageId?: unknown };
          if (meas.shippingPackageId !== undefined && meas.shippingPackageId !== null) {
            errors.push({
              field: [...invField, "measurement", "shippingPackageId"],
              message: "shippingPackageId is not supported on productVariantsBulkUpdate",
              code: "INVALID_INPUT",
            });
            bad = true;
          } else if (meas.weight === null) {
            body.weightGrams = null;
          } else if (meas.weight !== undefined) {
            if (typeof meas.weight.value !== "number" || !Number.isFinite(meas.weight.value)) {
              errors.push({ field: [...invField, "measurement", "weight"], message: "Weight must be a finite number", code: "INVALID_VALUE" });
              bad = true;
            } else if (meas.weight.value < 0) {
              errors.push({ field: [...invField, "measurement", "weight"], message: "Weight cannot be negative", code: "INVALID_VALUE" });
              bad = true;
            } else if (typeof meas.weight.unit === "string") {
              body.weightGrams = weightToGrams(meas.weight.value, meas.weight.unit);
            } else {
              errors.push({ field: [...invField, "measurement", "weight", "unit"], message: "Weight unit is required", code: "INVALID_VALUE" });
              bad = true;
            }
          } else {
            errors.push({ field: [...invField, "measurement"], message: "Specify a weight or clear it with weight: null", code: "INVALID_INPUT" });
            bad = true;
          }
        }
      }

      if (!bad) {
        try {
          variantInput(body, { prefix: baseField.join(".") });
        } catch (err) {
          const mapped = mapWriteError(err, baseField, VARIANT_BULK_CODES, "INVALID_INPUT");
          if (!mapped) throw err;
          errors.push(...mapped);
          bad = true;
        }
      }
      if (bad) continue;

      const keySuffix = `v${i}`;
      const priorPrice = await findPriorGovRequest(ctx, "cm.price.set", keySuffix);
      const priorVar = !priorPrice ? await findPriorGovRequest(ctx, "cm.variant.update", keySuffix) : null;
      if (priorPrice && priorPrice.id === row.id && canonicalJson((priorPrice.body ?? {}) as Params) === canonicalJson(body as Params)) {
        planned.push({ index: i, row, action: "cm.price.set", params: priorPrice, field: [...baseField, "price"] });
      } else if (priorVar && priorVar.id === row.id && canonicalJson((priorVar.body ?? {}) as Params) === canonicalJson(body as Params)) {
        planned.push({ index: i, row, action: "cm.variant.update", params: priorVar, field: baseField });
      } else {
        const priceChanged = body.priceMinor !== undefined && BigInt(body.priceMinor as number) !== row.priceMinor;
        if (priceChanged) {
          planned.push({
            index: i,
            row,
            action: "cm.price.set",
            params: { id: row.id, expectedVersion: row.version, body, fromMinor: Number(row.priceMinor), toMinor: body.priceMinor as number },
            field: [...baseField, "price"],
          });
        } else {
          planned.push({
            index: i,
            row,
            action: "cm.variant.update",
            params: { id: row.id, expectedVersion: row.version, body },
            field: baseField,
          });
        }
      }
    }

    if (errors.length && !args.allowPartialUpdates) {
      return { product: productNode(ctx, product), productVariants: null, userErrors: errors };
    }

    const updatedIds: string[] = [];
    for (const step of planned) {
      const ran = await runGoverned(ctx, step.action, step.params, {
        field: step.field,
        keySuffix: `v${step.index}`,
        allowedCodes: VARIANT_BULK_CODES,
        fallbackCode: "INVALID_INPUT",
      });
      if (!ran.ok) errors.push(...ran.userErrors);
      else updatedIds.push(step.row.id);
    }

    ctx.memo.clear();
    const [freshProduct] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), eq(products.id, product.id)));
    const freshVariants = updatedIds.length
      ? await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, updatedIds)))
      : [];
    const byId = new Map(freshVariants.map((v) => [v.id, v]));
    const ordered = updatedIds.map((id) => byId.get(id)).filter((v): v is NonNullable<typeof v> => Boolean(v));

    return {
      product: freshProduct ? productNode(ctx, freshProduct) : null,
      productVariants: freshProduct ? ordered.map((v) => variantNode(ctx, v, freshProduct)) : [],
      userErrors: errors,
    };
  },

  inventoryActivate: async (_p, args: { inventoryItemId: string; locationId: string; available?: number | null; onHand?: number | null }, ctx) => {
    try {
      if (args.available != null && args.onHand != null && args.available !== args.onHand) {
        throw userError(400, ["available"], "Available and on hand must agree at a new location", "INVALID");
      }
      const item = await findInventoryItemByGid(ctx, args.inventoryItemId);
      if (!item) throw userError(404, ["inventoryItemId"], "Inventory item not found", "NOT_FOUND");
      const location = await findLocationByGid(ctx, args.locationId);
      if (!location) throw userError(404, ["locationId"], "Location not found", "NOT_FOUND");
      const body = activationInput({ inventoryItemId: item.id, locationId: location.id, quantity: args.onHand ?? args.available ?? 0 });
      const ran = await runGoverned(ctx, "cm.inventory.activate", { body, graphqlDigest: paramsDigest(args) }, { field: ["locationId"] });
      if (!ran.ok) return { userErrors: ran.userErrors };
      ctx.memo.clear();
      const { inventoryLevel } = shownBody(ran.result) as { inventoryLevel: Parameters<typeof inventoryLevelNode>[1] };
      return { inventoryLevel: inventoryLevelNode(ctx, inventoryLevel, item, location), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, ["locationId"]);
      if (!userErrors) throw error;
      return { userErrors };
    }
  },
  inventoryItemUpdate: async (_p, { id, input }: { id: string; input: Record<string, unknown> }, ctx) => {
    try {
      const item = await findInventoryItemByGid(ctx, id);
      if (!item) throw userError(404, ["id"], "Inventory item not found", "NOT_FOUND");
      const body = inventoryPatch(input, item.currency.trim());
      inventoryItemInput(body);
      const graphqlDigest = paramsDigest({ id, input });
      const prior = await findPriorGovRequest(ctx, "cm.inventory.item_update");
      const params = prior?.graphqlDigest === graphqlDigest ? prior : { id: item.id, expectedVersion: item.version, body, graphqlDigest };
      const ran = await runGoverned(ctx, "cm.inventory.item_update", params, { field: ["input"] });
      if (!ran.ok) return { userErrors: ran.userErrors };
      ctx.memo.clear();
      const updated = await findInventoryItemByGid(ctx, id);
      return { inventoryItem: updated ? inventoryItemNode(ctx, updated) : null, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, ["input"]);
      if (!userErrors) throw error;
      return { userErrors };
    }
  },
  inventoryAdjustQuantities: (_p, { input }: { input: InventoryDeltaInput }, ctx) => changeStock(ctx, input),
  inventoryMoveQuantities: (_p, { input }: { input: InventoryMoveInput }, ctx) => changeStock(ctx, input),
  inventorySetQuantities: async (
    _p,
    { input }: {
      input: {
        reason: string;
        name: string;
        referenceDocumentUri?: string | null;
        quantities: { inventoryItemId: string; locationId: string; quantity: number; changeFromQuantity?: number | null }[];
      };
    },
    ctx,
  ) => {
    const errors: GenericUserError[] = [];
    const name = input.name.trim().toLowerCase();
    const reason = input.reason.trim().toLowerCase();

    if (!(QUANTITY_NAMES as readonly string[]).includes(name)) {
      errors.push({ field: ["input", "name"], message: `name must be one of ${QUANTITY_NAMES.join(", ")}`, code: "INVALID_NAME" });
    }
    if (!(ADJUST_REASONS as readonly string[]).includes(reason)) {
      errors.push({ field: ["input", "reason"], message: `reason must be one of ${ADJUST_REASONS.join(", ")}`, code: "INVALID_REASON" });
    }
    if (!input.quantities.length || input.quantities.length > 250) {
      errors.push({ field: ["input", "quantities"], message: "Supply between 1 and 250 quantities.", code: "INVALID_INVENTORY_ITEM" });
    }
    if (errors.length) return { inventoryAdjustmentGroup: null, userErrors: errors };

    // Older requests stored deltas. Replay those using their original parameters.
    const priorInv = await findPriorGovRequest(ctx, "cm.inventory.adjust");
    const priorInvBody = priorInv?.body as { reason?: string; name?: string; changes?: { inventoryItemId: string; locationId: string }[] } | undefined;
    const quantities: typeof input.quantities = [];

    const seen = new Set<string>();
    const variantsById = new Map<string, typeof variants.$inferSelect>();
    const locsById = new Map<string, typeof locations.$inferSelect>();

    for (const [i, q] of input.quantities.entries()) {
      const base = ["input", "quantities", String(i)];
      if (q.changeFromQuantity === undefined) {
        errors.push({ field: [...base, "changeFromQuantity"], message: "Supply the current quantity or explicit null.", code: "COMPARE_QUANTITY_REQUIRED" });
        continue;
      }
      if (q.quantity < 0) {
        errors.push({ field: [...base, "quantity"], message: "Quantity cannot be negative", code: "INVALID_QUANTITY_NEGATIVE" });
        continue;
      }
      const variant = await findInventoryItemByGid(ctx, q.inventoryItemId);
      if (!variant) {
        errors.push({ field: [...base, "inventoryItemId"], message: "Inventory item not found", code: "INVALID_INVENTORY_ITEM" });
        continue;
      }
      const loc = await findLocationByGid(ctx, q.locationId);
      if (!loc || !loc.active) {
        errors.push({ field: [...base, "locationId"], message: "Location not found or inactive", code: "INVALID_LOCATION" });
        continue;
      }
      const pairKey = `${variant.id}|${loc.id}`;
      if (seen.has(pairKey)) {
        errors.push({ field: base, message: "Duplicate inventory item and location pair", code: "NO_DUPLICATE_INVENTORY_ITEM_ID_GROUP_ID_PAIR" });
        continue;
      }
      seen.add(pairKey);
      variantsById.set(variant.id, variant);
      locsById.set(loc.id, loc);
      quantities.push({ inventoryItemId: variant.id, locationId: loc.id, quantity: q.quantity, changeFromQuantity: q.changeFromQuantity ?? null });
    }
    if (errors.length) return { inventoryAdjustmentGroup: null, userErrors: errors };

    const priorMatches = Boolean(
      priorInvBody && !priorInv?.inventoryDelta
      && priorInvBody.reason === reason
      && priorInvBody.name === name
      && Array.isArray(priorInvBody.changes)
      && priorInvBody.changes.every((c) => seen.has(`${c.inventoryItemId}|${c.locationId}`)),
    );

    const adjustParams: Params = priorMatches && priorInv ? priorInv : {
      setQuantities: { reason, name, ...(input.referenceDocumentUri ? { referenceDocumentUri: input.referenceDocumentUri } : {}), quantities },
    };

    const ran = await runGoverned(ctx, "cm.inventory.adjust", adjustParams, {
      field: ["input"],
      allowedCodes: INVENTORY_SET_CODES,
      fallbackCode: "INVALID_INVENTORY_ITEM",
    });
    return inventoryResult(ctx, ran, variantsById, locsById);
  },

  tagsAdd: (_p, args: { id: string; tags: string[] }, ctx) => mutateTags(ctx, args.id, args.tags, "add"),
  tagsRemove: (_p, args: { id: string; tags: string[] }, ctx) => mutateTags(ctx, args.id, args.tags, "remove"),

  orderMarkAsPaid: (_p, { input }: { input: { id: string } }, ctx) => recordManualPayment(ctx, input, true),
  orderCreateManualPayment: (_p, args: ManualPayment, ctx) => recordManualPayment(ctx, args, false),
  orderClose: (_p, { input }: { input: { id: string } }, ctx) => changeOrderStatus(ctx, input.id, "cm.order.close"),
  orderOpen: (_p, { input }: { input: { id: string } }, ctx) => changeOrderStatus(ctx, input.id, "cm.order.open"),

  orderUpdate: async (_p, { input }: { input: { id: string; note?: string | null; tags?: string[] | null; shippingAddress?: Record<string, unknown> | null } & Record<string, unknown> }, ctx) => {
    const order = await findOrderByGid(ctx, input.id);
    if (!order) {
      return { order: null, userErrors: [{ field: ["input", "id"], message: "Order not found", code: "NOT_FOUND" }] };
    }
    const unsupported = Object.keys(input).filter((key) => !["id", "note", "tags", "shippingAddress"].includes(key) && input[key] != null);
    if (unsupported.length) {
      return { order: null, userErrors: unsupported.map((key) => ({
        field: ["input", key], message: `orderUpdate does not support ${key}.`, code: "INVALID",
      })) };
    }
    const body: Record<string, unknown> = {};
    if (input.note !== undefined) body.note = input.note;
    if (input.tags !== undefined && input.tags !== null) body.tags = input.tags;
    // A null is passed on, so the action refuses it: an order's shipping address cannot be removed.
    if (input.shippingAddress !== undefined) body.shippingAddress = input.shippingAddress;
    if (!Object.keys(body).length) {
      return { order: null, userErrors: [{ field: ["input"], message: "orderUpdate requires note, tags or shippingAddress", code: "INVALID" }] };
    }

    const prior = await findPriorGovRequest(ctx, "cm.order.update");
    const replay = prior && prior.idOrNumber === order.id && canonicalJson((prior.body ?? {}) as Params) === canonicalJson(body as Params);
    const params: Params = replay ? prior : { idOrNumber: order.id, expectedVersion: order.version, body };
    const ran = await runGoverned(ctx, "cm.order.update", params, { field: ["input"] });
    if (!ran.ok) return { order: null, userErrors: ran.userErrors };

    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, order.id)));
    return { order: fresh ? orderNode(ctx, fresh) : null, userErrors: [] };
  },

  refundCreate: async (
    _p,
    { input }: {
      input: {
        orderId: string;
        note?: string | null;
        currency?: string | null;
        notify?: boolean | null;
        processedAt?: string | null;
        discrepancyReason?: string | null;
        refundMethods?: unknown[] | null;
        refundDuties?: unknown[] | null;
        allowOverRefunding?: boolean | null;
        shipping?: { amount?: unknown; fullRefund?: boolean | null } | null;
        refundLineItems?: { lineItemId: string; quantity: number; restockType?: string | null; locationId?: string | null }[] | null;
        transactions?: { amount: unknown; gateway: string; kind: string; orderId: string; parentId?: string | null }[] | null;
      };
    },
    ctx,
  ) => {
    const order = await findOrderByGid(ctx, input.orderId);
    if (!order) {
      return { order: null, refund: null, userErrors: [{ field: ["input", "orderId"], message: "Order not found", code: "NOT_FOUND" }] };
    }
    const currency = order.currency.trim();
    if (input.currency != null && input.currency !== currency) {
      return { order: null, refund: null, userErrors: [{ field: ["input", "currency"], message: "Refund currency must match the order", code: "INVALID" }] };
    }
    const unsupported = (["processedAt", "discrepancyReason", "refundMethods", "refundDuties", "allowOverRefunding"] as const)
      .find((key) => Array.isArray(input[key]) ? input[key].length > 0 : input[key] != null && input[key] !== false);
    if (unsupported) {
      return { order: null, refund: null, userErrors: [{ field: ["input", unsupported], message: "Unsupported refund option", code: "INVALID" }] };
    }
    const transactions = [];
    const lineItems: RefundLineItemInput[] = [];
    let amountMinor = 0n;

    const statesById = input.refundLineItems?.length
      ? new Map((await lineStates(ctx.db, ctx.orgId, order.id)).map((s) => [s.line.id, s]))
      : new Map<string, Awaited<ReturnType<typeof lineStates>>[number]>();

    if (input.refundLineItems?.length) {
      for (const [i, rl] of input.refundLineItems.entries()) {
        const parsed = parseTypedGid(rl.lineItemId, "LineItem");
        const state = parsed && parsed.kind === "uuid" ? statesById.get(parsed.id) : undefined;
        if (!state) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "refundLineItems", String(i), "lineItemId"], message: "Line item not found on this order", code: "NOT_FOUND" }] };
        }
        if (!Number.isSafeInteger(rl.quantity) || rl.quantity < 1 || rl.quantity > state.ordered) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "refundLineItems", String(i), "quantity"], message: `Quantity must be between 1 and ${state.ordered}`, code: "INVALID" }] };
        }
        const restockType = rl.restockType ?? "NO_RESTOCK";
        if (restockType !== "CANCEL" && restockType !== "RETURN" && restockType !== "NO_RESTOCK") {
          return { order: null, refund: null, userErrors: [{ field: ["input", "refundLineItems", String(i), "restockType"], message: "Unsupported restock type", code: "INVALID" }] };
        }
        const location = rl.locationId == null ? null : await findLocationByGid(ctx, rl.locationId);
        if (rl.locationId != null && !location) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "refundLineItems", String(i), "locationId"], message: "Location not found", code: "NOT_FOUND" }] };
        }
        lineItems.push({ lineItemId: state.line.id, quantity: rl.quantity, restockType, locationId: location?.id ?? null });
      }
    }

    // A replay is looked up first: a key that already made a request is a replay, from anyone of the shop (the refund it made may have used the order
    // up): see src/orders/api.ts. A retry resolves shipping.fullRefund to the first call's figure. The refund below is not checked again for it;
    // governance compares the parameters.
    let prior: Awaited<ReturnType<typeof priorByKey>>;
    try {
      const key = requestKey(ctx);
      if (key !== undefined) prior = await priorByKey(ctx.db, ctx.orgId, key);
    } catch (error) {
      const mapped = mapWriteError(error, ["input"]);
      if (mapped) return { order: null, refund: null, userErrors: mapped };
      throw error;
    }

    // The shipping part is its own figure: the refund checks it against the shipping left, and the lines against the rest (refund.ts checkRefund).
    let shippingMinor: bigint | null = null;
    if (input.shipping) {
      if (input.shipping.amount != null) {
        const minor = parseMoneyToMinor(input.shipping.amount, currency);
        if (minor === null || minor < 0n) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "shipping", "amount"], message: "Shipping refund amount is invalid", code: "INVALID" }] };
        }
        shippingMinor = minor;
      } else if (input.shipping.fullRefund) {
        // A replay answers the first call's figure, whatever the shipping left has become since (another refund may have been paid or failed in
        // between, so the left can be more or less than it was). Only a first call reads the shipping left.
        // A prior request that named no shipping figure is not counted by unrefundedShipping, so it need not be left out of it by id.
        const named = prior?.params.shippingMinor;
        const first = typeof named === "number" && Number.isSafeInteger(named) ? BigInt(named) : null;
        shippingMinor = first ?? await unrefundedShipping(ctx.db, order);
      }
    }

    if (input.transactions?.length) {
      for (const [i, tx] of input.transactions.entries()) {
        if (tx.kind !== "REFUND") {
          return { order: null, refund: null, userErrors: [{ field: ["input", "transactions", String(i), "kind"], message: "Only REFUND transactions are allowed", code: "INVALID" }] };
        }
        const minor = parseMoneyToMinor(tx.amount, currency);
        if (minor === null || minor <= 0n) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "transactions", String(i), "amount"], message: "Refund transaction amount must be positive", code: "INVALID" }] };
        }
        if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { order: null, refund: null, userErrors: [{ field: ["input", "transactions", String(i), "amount"], message: "Refund transaction amount is too large", code: "INVALID" }] };
        }
        transactions.push({
          orderId: tx.orderId, gateway: tx.gateway, kind: tx.kind, amountMinor: minorAsNumber(minor),
          ...(tx.parentId == null ? {} : { parentId: tx.parentId }),
        });
        amountMinor = sumMinor([amountMinor, minor]);
      }
    } else if (typeof prior?.params.amountMinor === "number") {
      // A replay asks for the first call's amount: the planner reads a state the first call changed.
      amountMinor = BigInt(prior.params.amountMinor);
    } else {
      // The REST planner's figure for the same lines and shipping (orders/refund.ts suggestRefund): their prices less discounts, their tax and the
      // shipping's tax. One calculation for both surfaces.
      // Shipping named beyond what is left: checkRefund below refuses it, with the figure left.
      if (shippingMinor !== null && shippingMinor > await unrefundedShipping(ctx.db, order)) amountMinor = shippingMinor;
      else try {
        const { suggestedRefund } = await suggestRefund(ctx.db, ctx.orgId, order.id, {
          refundLineItems: lineItems,
          ...(shippingMinor !== null ? { shipping: { amountMinor: minorAsNumber(shippingMinor) } } : {}),
        });
        amountMinor = BigInt(suggestedRefund.amountMinor);
      } catch (error) {
        const mapped = mapWriteError(error, ["input"]);
        if (mapped) return { order: null, refund: null, userErrors: mapped };
        throw error;
      }
    }
    if (shippingMinor !== null && shippingMinor > amountMinor) {
      return { order: null, refund: null, userErrors: [{ field: ["input", "shipping", "amount"], message: "Shipping refund amount is more than the refund", code: "INVALID" }] };
    }

    if (amountMinor <= 0n || amountMinor > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { order: null, refund: null, userErrors: [{ field: ["input"], message: "Refund amount must be greater than zero", code: "INVALID" }] };
    }

    const reason = input.note?.trim() || "Refund via Admin GraphQL";
    const params: Params = {
      idOrNumber: order.id,
      amountMinor: minorAsNumber(amountMinor),
      reason,
      ...(lineItems.length ? { lineItems } : {}),
      ...(transactions.length ? { transactions } : {}),
      ...(input.notify == null ? {} : { notify: input.notify }),
      ...(shippingMinor !== null ? { shippingMinor: minorAsNumber(shippingMinor) } : {}),
      // Preserve the original shipping choice even when two requests resolve to the same amount.
      // A receipt written before this field existed must still reproduce its original parameters.
      ...(!prior || prior.params.graphqlDigest !== undefined ? { graphqlDigest: paramsDigest(input) } : {}),
      // Where the request came by: the executor refuses a refund that would make a replacement gift card here, because this answer has no place for its code (refuseReplacementCard).
      surface: "graphql",
    };

    // Match src/orders/api.ts: validate refundable balance before creating a governance request (except on idempotency replay).
    try {
      if (!prior) {
        const asked = parseStoredRefundParams(params);
        await refuseReplacementCard(ctx.db, ctx.orgId, asked, ctx.canReadPii, true);
        await checkRefund(ctx.db, ctx.orgId, asked);
      }
    } catch (error) {
      if (error instanceof RefundError && error.userErrors?.length) {
        return { order: null, refund: null, userErrors: error.userErrors.map((e) => ({ ...e, field: ["input", ...(e.field ?? [])] })) };
      }
      const mapped = mapWriteError(error, ["input"]);
      if (mapped) return { order: null, refund: null, userErrors: mapped };
      throw error;
    }

    const ran = await runGoverned(ctx, "cm.payment.refund", params, { field: ["input"] });
    if (!ran.ok) return { order: null, refund: null, userErrors: ran.userErrors };

    ctx.memo.clear();
    const [freshOrder] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, order.id)));
    return {
      order: freshOrder ? orderNode(ctx, freshOrder) : null,
      refund: freshOrder ? await findRefundNode(ctx, freshOrder, ran.request.id) : null,
      userErrors: [],
    };
  },

  fulfillmentCreate: async (
    _p,
    args: {
      fulfillment: {
        trackingInfo?: { company?: string | null; number?: string | null; url?: string | null; numbers?: string[] | null; urls?: string[] | null } | null;
        notifyCustomer?: boolean | null;
        originAddress?: Record<string, unknown> | null;
        lineItemsByFulfillmentOrder: {
          fulfillmentOrderId: string;
          fulfillmentOrderLineItems?: { id: string; quantity: number }[] | null;
        }[];
      };
    },
    ctx,
  ) => {
    const inputErrors: GenericUserError[] = [];
    if (args.fulfillment?.originAddress != null) {
      inputErrors.push({
        field: ["fulfillment", "originAddress"],
        message: "fulfillmentCreate does not support originAddress",
        code: "INVALID",
      });
    }
    const tracking = args.fulfillment?.trackingInfo;
    if (Array.isArray(tracking?.numbers) && tracking.numbers.length > 1) {
      inputErrors.push({
        field: ["fulfillment", "trackingInfo", "numbers"],
        message: "Only one tracking number is supported per fulfillment",
        code: "INVALID",
      });
    } else if (tracking?.number != null && Array.isArray(tracking?.numbers) && tracking.numbers.length === 1 && tracking.numbers[0] !== tracking.number) {
      inputErrors.push({
        field: ["fulfillment", "trackingInfo", "numbers"],
        message: "Specify only one tracking number across number and numbers",
        code: "INVALID",
      });
    }
    if (Array.isArray(tracking?.urls) && tracking.urls.length > 1) {
      inputErrors.push({
        field: ["fulfillment", "trackingInfo", "urls"],
        message: "Only one tracking URL is supported per fulfillment",
        code: "INVALID",
      });
    } else if (tracking?.url != null && Array.isArray(tracking?.urls) && tracking.urls.length === 1 && tracking.urls[0] !== tracking.url) {
      inputErrors.push({
        field: ["fulfillment", "trackingInfo", "urls"],
        message: "Specify only one tracking URL across url and urls",
        code: "INVALID",
      });
    }
    if (inputErrors.length) {
      return { fulfillment: null, userErrors: inputErrors };
    }

    const groups = args.fulfillment?.lineItemsByFulfillmentOrder ?? [];
    if (!groups.length) {
      return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder"], message: "At least one fulfillment order is required", code: "INVALID" }] };
    }

    let targetOrderId: string | null = null;
    let targetLocationId: string | undefined;
    const requestedLines: { orderLineId: string; quantity: number }[] = [];

    for (const [gi, g] of groups.entries()) {
      const parsedFo = parseTypedGid(g.fulfillmentOrderId, "FulfillmentOrder");
      if (!parsedFo) {
        return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi), "fulfillmentOrderId"], message: "Invalid fulfillmentOrderId", code: "INVALID" }] };
      }
      const foCond = parsedFo.kind === "legacy" ? eq(fulfillmentOrders.legacyId, parsedFo.legacyId) : eq(fulfillmentOrders.id, parsedFo.id);
      const [fo] = await ctx.db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, ctx.orgId), foCond));
      let orderId: string | null = fo?.orderId ?? null;
      let groupLocationId: string | undefined = fo?.locationId;
      if (!orderId && parsedFo.kind === "legacy") {
        // Untouched orders expose a synthetic open FulfillmentOrder keyed by the order's legacyId.
        const [ord] = await ctx.db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.legacyId, parsedFo.legacyId)));
        orderId = ord?.id ?? null;
        if (orderId) groupLocationId = await defaultLocationId(ctx.db, ctx.orgId).catch(() => undefined);
      }
      if (orderId) {
        // An app without read_all_orders does not reach orders older than 60 days, here either.
        const since = ordersCutoff(ctx.credential);
        if (since) {
          const [seen] = await ctx.db.select({ at: orders.createdAt }).from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, orderId)));
          if (seen && seen.at < since) orderId = null;
        }
      }
      if (!orderId) {
        return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi), "fulfillmentOrderId"], message: "Fulfillment order not found", code: "NOT_FOUND" }] };
      }
      if (targetOrderId && targetOrderId !== orderId) {
        return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi)], message: "All fulfillment orders in one fulfillmentCreate call must belong to the same order", code: "INVALID" }] };
      }
      targetOrderId = orderId;
      if (targetLocationId !== undefined && groupLocationId !== undefined && targetLocationId !== groupLocationId) {
        return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi)], message: "All fulfillment orders in one fulfillmentCreate call must belong to the same location", code: "INVALID" }] };
      }
      targetLocationId ??= groupLocationId;

      if (Array.isArray(g.fulfillmentOrderLineItems) && g.fulfillmentOrderLineItems.length === 0) {
        return {
          fulfillment: null,
          userErrors: [{
            field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi), "fulfillmentOrderLineItems"],
            message: "fulfillmentOrderLineItems must not be empty; omit it to fulfill all remaining items",
            code: "INVALID",
          }],
        };
      }

      for (const [li, item] of (g.fulfillmentOrderLineItems ?? []).entries()) {
        const parsedLine = parseTypedGid(item.id, "FulfillmentOrderLineItem") ?? parseTypedGid(item.id, "LineItem");
        if (!parsedLine || parsedLine.kind !== "uuid") {
          return { fulfillment: null, userErrors: [{ field: ["fulfillment", "lineItemsByFulfillmentOrder", String(gi), "fulfillmentOrderLineItems", String(li), "id"], message: "Invalid fulfillment order line item id", code: "INVALID" }] };
        }
        requestedLines.push({ orderLineId: parsedLine.id, quantity: item.quantity });
      }
    }

    const trackingNumber = tracking?.number ?? tracking?.numbers?.[0] ?? undefined;
    const trackingUrl = tracking?.url ?? tracking?.urls?.[0] ?? undefined;
    const body: Record<string, unknown> = {
      ...(requestedLines.length ? { lines: requestedLines } : {}),
      ...(targetLocationId ? { locationId: targetLocationId } : {}),
      ...(tracking?.company !== undefined ? { trackingCompany: tracking.company } : {}),
      ...(trackingNumber !== undefined ? { trackingNumber } : {}),
      ...(trackingUrl !== undefined ? { trackingUrl } : {}),
      notifyCustomer: args.fulfillment.notifyCustomer ?? false,
    };

    const prior = await findPriorGovRequest(ctx, "cm.fulfillment.create");
    const replay = prior && prior.idOrNumber === targetOrderId! && canonicalJson((prior.body ?? {}) as Params) === canonicalJson(body as Params);
    const ran = await runGoverned(ctx, "cm.fulfillment.create", replay ? prior : { idOrNumber: targetOrderId!, body }, { field: ["fulfillment"] });
    if (!ran.ok) return { fulfillment: null, userErrors: ran.userErrors };

    const createdId = (shownBody(ran.result) as { fulfillment?: { id?: string } })?.fulfillment?.id;
    ctx.memo.clear();
    if (!createdId) return { fulfillment: null, userErrors: [] };

    const [o] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, targetOrderId!)));
    return { fulfillment: o ? await loadFulfillmentNode(ctx, o, createdId) : null, userErrors: [] };
  },
};

async function mutateTags(ctx: AdminGraphqlCtx, rawId: string, tags: string[], mode: "add" | "remove") {
  const parsed = parseAdminGid(rawId);
  if (!parsed) {
    return { node: null, userErrors: [{ field: ["id"], message: "Invalid resource id", code: "INVALID" }] };
  }

  if (parsed.type === "Order") {
    const order = await findOrderByGid(ctx, rawId);
    if (!order) return { node: null, userErrors: [{ field: ["id"], message: "Order not found", code: "NOT_FOUND" }] };
    const cleaned = tags.map((t) => t.trim()).filter(Boolean);
    if (!cleaned.length) return { node: orderNode(ctx, order), userErrors: [] };
    const body = mode === "add" ? { addTags: cleaned } : { removeTags: cleaned };
    const prior = await findPriorGovRequest(ctx, "cm.order.update");
    const replay = prior && prior.idOrNumber === order.id && canonicalJson((prior.body ?? {}) as Params) === canonicalJson(body as Params);
    const ran = await runGoverned(ctx, "cm.order.update", replay ? prior : { idOrNumber: order.id, expectedVersion: order.version, body }, { field: ["tags"] });
    if (!ran.ok) return { node: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, order.id)));
    return { node: fresh ? orderNode(ctx, fresh) : null, userErrors: [] };
  }

  if (parsed.type === "Product") {
    const product = await findProductByGid(ctx, rawId);
    if (!product) return { node: null, userErrors: [{ field: ["id"], message: "Product not found", code: "NOT_FOUND" }] };
    const graphqlDigest = paramsDigest({ resourceId: product.id, mode, tags });
    const prior = await findPriorGovRequest(ctx, "cm.product.update");
    const params = prior?.graphqlDigest === graphqlDigest
      ? prior
      : { id: product.id, expectedVersion: product.version, body: { tags: mergeTags(product.tags, tags, mode) }, graphqlDigest };
    const ran = await runGoverned(ctx, "cm.product.update", params, { field: ["tags"] });
    if (!ran.ok) return { node: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), eq(products.id, product.id)));
    return { node: fresh ? productNode(ctx, fresh) : null, userErrors: [] };
  }

  if (parsed.type === "Customer") {
    const customer = await findCustomerByGid(ctx, rawId);
    if (!customer || customer.redactedAt) return { node: null, userErrors: [{ field: ["id"], message: "Customer not found", code: "NOT_FOUND" }] };
    const graphqlDigest = paramsDigest({ resourceId: customer.id, mode, tags });
    const prior = await findPriorGovRequest(ctx, "cm.customer.update");
    const params = prior?.graphqlDigest === graphqlDigest
      ? prior
      : { id: customer.id, expectedVersion: customer.version, body: { tags: mergeTags(customer.tags, tags, mode) }, graphqlDigest };
    const ran = await runGoverned(ctx, "cm.customer.update", params, { field: ["tags"] });
    if (!ran.ok) return { node: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const [fresh] = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.id, customer.id)));
    return { node: fresh ? customerNode(ctx, fresh) : null, userErrors: [] };
  }

  return { node: null, userErrors: [{ field: ["id"], message: `Resource type '${parsed.type}' is not supported for tags`, code: "INVALID" }] };
}
