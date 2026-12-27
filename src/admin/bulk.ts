// Governed bulk admin operations:
//   POST /tags/bulk             cm.tags.bulk_update     Shopify tagsAdd / tagsRemove across orders, products, customers, or draft orders
//   POST /products/bulk-edit    cm.product.bulk_edit    Edit products and their variants atomically
//   POST /products/bulk-status  cm.product.bulk_status  Set status (active, draft, archived, unlisted) on up to 100 products
//   POST /orders/bulk-status    cm.order.bulk_status    Archive (close) or unarchive (open) up to 100 orders
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { Tx } from "../db/client.ts";
import { customers, draftOrders, orders, products } from "../db/schema.ts";
import type { Write } from "../content/executors.ts";
import { customerPayload, queueCustomerEvent } from "../customer/events.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { setOrderOpen } from "../orders/archive.ts";
import { addTags as addTagsAfter, orderPayload, queueEvent as queueOrderEvent, refuseImported, tagList } from "../orders/common.ts";
import { deleteDrafts, draftPayload } from "../orders/drafts.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { planBulkEdit, runBulkEdit } from "./bulk-edit.ts";
import { versionedTargets } from "./versioned-targets.ts";
import { productSearch, requireVersion } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import { assertKnownKeys, object, readers, userError, uuid } from "./input.ts";
import type { AdminKit } from "./kit.ts";

const MAX_BULK_IDS = 100;
const RESOURCES = ["order", "product", "customer", "draft_order"] as const;
type BulkResource = (typeof RESOURCES)[number];
const PRODUCT_STATUSES = ["active", "draft", "archived", "unlisted"] as const;
type ProductStatus = (typeof PRODUCT_STATUSES)[number];
const ORDER_ACTIONS = ["close", "open"] as const;
type OrderBulkAction = (typeof ORDER_ACTIONS)[number];

function parseIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BULK_IDS) {
    throw userError(400, ["ids"], `ids must be an array of 1 to ${MAX_BULK_IDS} UUIDs`, "INVALID");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [i, item] of raw.entries()) {
    const id = uuid(item, `ids[${i}]`);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function bulkTagsInput(raw: unknown): { resource: BulkResource; ids: string[]; addTags: string[]; removeTags: string[] } {
  const body = object(raw, "body");
  const resource = readers.oneOf(...RESOURCES)(body.resource, "resource");
  const ids = parseIds(body.ids);
  const addTags = body.addTags === undefined ? [] : tagList(body.addTags, "addTags");
  const removeTags = body.removeTags === undefined ? [] : tagList(body.removeTags, "removeTags", { control: false }); // removing adds nothing
  if (addTags.length === 0 && removeTags.length === 0) {
    throw userError(400, ["addTags"], "Provide at least one tag in addTags or removeTags", "INVALID");
  }
  return { resource, ids, addTags, removeTags };
}

export function bulkProductStatusInput(raw: unknown): { ids: string[]; status: ProductStatus } {
  const body = object(raw, "body");
  return { ids: parseIds(body.ids), status: readers.oneOf(...PRODUCT_STATUSES)(body.status, "status") };
}

export function bulkOrderStatusInput(raw: unknown): { ids: string[]; action: OrderBulkAction } {
  const body = object(raw, "body");
  return { ids: parseIds(body.ids), action: readers.oneOf(...ORDER_ACTIONS)(body.action, "action") };
}

function mergeTags(existing: string[], addTags: string[], removeTags: string[]): string[] {
  const gone = new Set(removeTags.map((t) => t.toLowerCase()));
  const kept = existing.filter((t) => !gone.has(t.toLowerCase()));
  return addTagsAfter(kept, addTags, "tags");
}

async function tagDrafts(
  tx: Tx, orgId: string, input: Pick<ReturnType<typeof bulkTagsInput>, "ids" | "addTags" | "removeTags">, now: Date,
  versions?: Map<string, number>,
) {
  const updatedIds: string[] = [];
  const rows = await tx.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), inArray(draftOrders.id, input.ids)))
    .orderBy(draftOrders.id).for("update");
  if (versions && rows.length !== versions.size) throw userError(404, ["ids"], "Draft order not found", "INVALID");
  for (const row of rows) {
    if (versions) requireVersion(versions.get(row.id)!, row.version);
    if (row.status === "completed") {
      throw userError(409, ["ids"], `Draft #D${row.number} is completed and cannot be updated`, "INVALID");
    }
  }
  for (const row of rows) {
    const next = mergeTags(row.tags, input.addTags, input.removeTags);
    if (next.join("\0") === row.tags.join("\0")) continue;
    const [after] = await tx.update(draftOrders).set({ tags: next, updatedAt: now, version: sql`${draftOrders.version} + 1` })
      .where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, row.id))).returning();
    await queueOrderEvent(tx, orgId, "draft_orders/update", draftPayload(after));
    updatedIds.push(after.id);
  }
  return updatedIds;
}

export function draftBatchInput(raw: unknown) {
  const body = object(raw, "body");
  assertKnownKeys(body, ["operation", "targets", "tags"]);
  const operation = readers.oneOf("addTags", "removeTags", "delete")(body.operation, "operation");
  const versions = versionedTargets(body.targets);
  if (operation === "delete") {
    if (body.tags !== undefined) throw userError(400, ["tags"], "Delete takes no tags", "INVALID");
    return { operation, versions, tags: [] };
  }
  const tags = tagList(body.tags, "tags", { control: operation === "addTags" });
  if (!tags.length) throw userError(400, ["tags"], "Provide at least one tag", "INVALID");
  return { operation, versions, tags };
}

async function runDraftBatch(tx: Tx, orgId: string, params: Params) {
  const { operation, versions, tags } = draftBatchInput(params.body);
  if (operation === "delete") return deleteDrafts(tx, orgId, versions);
  const ids = await tagDrafts(tx, orgId, {
    ids: [...versions.keys()], addTags: operation === "addTags" ? tags : [], removeTags: operation === "removeTags" ? tags : [],
  }, new Date(), versions);
  return { updated: ids.length };
}

export async function runBulkTags(
  tx: Tx,
  orgId: string,
  input: ReturnType<typeof bulkTagsInput>,
  now = new Date(),
): Promise<{ resource: BulkResource; updated: number; ids: string[] }> {
  const updatedIds: string[] = [];

  if (input.resource === "order") {
    const rows = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), inArray(orders.id, input.ids))).for("update");
    // Imported Shopify orders are history: the one-order tag editor refuses them (lockOrder), so the bulk one does too, before it changes any order.
    rows.forEach(refuseImported);
    for (const row of rows) {
      const next = mergeTags(row.tags, input.addTags, input.removeTags);
      if (next.join("\0") === row.tags.join("\0")) continue;
      const [after] = await tx.update(orders).set({ tags: next, updatedAt: now, version: sql`${orders.version} + 1` })
        .where(and(eq(orders.orgId, orgId), eq(orders.id, row.id))).returning();
      await queueOrderEvent(tx, orgId, "orders/updated", orderPayload(after));
      updatedIds.push(after.id);
    }
  } else if (input.resource === "product") {
    const rows = await tx.select().from(products).where(and(eq(products.orgId, orgId), inArray(products.id, input.ids))).for("no key update");
    for (const row of rows) {
      const next = mergeTags(row.tags, input.addTags, input.removeTags);
      if (next.join("\0") === row.tags.join("\0")) continue;
      const [after] = await tx.update(products).set({
        tags: next,
        updatedAt: now,
        version: row.version + 1,
        search: productSearch({ title: row.title, description: row.description, vendor: row.vendor, productType: row.productType, tags: next }),
      }).where(and(eq(products.orgId, orgId), eq(products.id, row.id))).returning();
      await queueProduct(tx, "products/update", after);
      updatedIds.push(after.id);
    }
    if (updatedIds.length > 0) await syncProducts(tx, orgId, updatedIds);
  } else if (input.resource === "draft_order") {
    updatedIds.push(...await tagDrafts(tx, orgId, input, now));
  } else {
    const rows = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), inArray(customers.id, input.ids))).for("update");
    for (const row of rows) {
      if (row.redactedAt) continue;
      const next = mergeTags(row.tags, input.addTags, input.removeTags);
      if (next.join("\0") === row.tags.join("\0")) continue;
      const [after] = await tx.update(customers).set({ tags: next, updatedAt: now, version: sql`${customers.version} + 1` })
        .where(and(eq(customers.orgId, orgId), eq(customers.id, row.id))).returning();
      await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(after));
      updatedIds.push(after.id);
    }
  }

  return { resource: input.resource, updated: updatedIds.length, ids: updatedIds };
}

export async function runBulkProductStatus(
  tx: Tx,
  orgId: string,
  input: ReturnType<typeof bulkProductStatusInput>,
  now = new Date(),
): Promise<{ status: ProductStatus; updated: number; ids: string[] }> {
  const rows = await tx.select().from(products).where(and(eq(products.orgId, orgId), inArray(products.id, input.ids))).for("no key update");
  const updatedIds: string[] = [];
  for (const row of rows) {
    if (row.status === input.status) continue;
    const [after] = await tx.update(products).set({
      status: input.status,
      updatedAt: now,
      version: row.version + 1,
      publishedAt: (input.status === "active" || input.status === "unlisted") && !row.publishedAt ? now : row.publishedAt,
    }).where(and(eq(products.orgId, orgId), eq(products.id, row.id))).returning();
    const entered = row.status !== "active" && after.status === "active";
    const left = row.status === "active" && after.status !== "active";
    await queueProduct(tx, entered ? "products/create" : left ? "products/delete" : "products/update", after);
    updatedIds.push(after.id);
  }
  if (updatedIds.length > 0) await syncProducts(tx, orgId, updatedIds);
  return { status: input.status, updated: updatedIds.length, ids: updatedIds };
}

export async function runBulkOrderStatus(
  tx: Tx,
  orgId: string,
  input: ReturnType<typeof bulkOrderStatusInput>,
  now = new Date(),
): Promise<{ action: OrderBulkAction; updated: number; ids: string[] }> {
  const open = input.action === "open";
  const updatedIds: string[] = [];
  for (const id of input.ids) {
    const [existing] = await tx.select({ status: orders.status }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, id)));
    if (!existing) continue;
    if (existing.status === "cancelled") {
      throw userError(409, ["ids"], `Order ${id} is cancelled and cannot be ${open ? "unarchived" : "archived"}`, "INVALID");
    }
    const beforeStatus = existing.status;
    const after = await setOrderOpen(tx, orgId, id, open, now);
    if (after.status !== beforeStatus) updatedIds.push(after.id);
  }
  return { action: input.action, updated: updatedIds.length, ids: updatedIds };
}

export function bulkExecutors(write: Write): Executors {
  return {
    "cm.draft_order.bulk": write(200, runDraftBatch),
    "cm.tags.bulk_update": write(200, (tx, orgId, p: Params) => runBulkTags(tx, orgId, bulkTagsInput(p.body))),
    "cm.product.bulk_edit": write(200, runBulkEdit),
    "cm.product.bulk_status": write(200, (tx, orgId, p: Params) => runBulkProductStatus(tx, orgId, bulkProductStatusInput(p.body))),
    "cm.order.bulk_status": write(200, (tx, orgId, p: Params) => runBulkOrderStatus(tx, orgId, bulkOrderStatusInput(p.body))),
  };
}

export function registerBulkRoutes(app: Hono, kit: AdminKit): void {
  const { org, write } = kit;
  app.post(`${org}/tags/bulk`, write("cm.tags.bulk_update", async (_o, body) => {
    bulkTagsInput(body);
    return { body };
  }));
  app.post(`${org}/products/bulk-edit`, write("cm.product.bulk_edit", (orgId, body) => planBulkEdit(kit.db, orgId, body)));
  app.post(`${org}/products/bulk-status`, write("cm.product.bulk_status", async (_o, body) => {
    bulkProductStatusInput(body);
    return { body };
  }));
  app.post(`${org}/orders/bulk-status`, write("cm.order.bulk_status", async (_o, body) => {
    bulkOrderStatusInput(body);
    return { body };
  }));
}
