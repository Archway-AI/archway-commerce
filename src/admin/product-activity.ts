// GET /products/:productId/activity: what the governance ledger retained about one product and its variants, newest first, at most 100 rows.
// One row per governed request, at its latest receipt (requested, approved, executed, failed and so on). An edit discarded in the editor, or one
// refused before it was asked (a bad body), never became a request, so it is not here. A stale version is asked and fails, so it is here as failed.
// A denial with no request is not here: nothing ties it to a product.
// It reads only: the ledger's writers are untouched. A person reads it; an agent key is refused, so the ledger's names and notes stay off the agent surface.
import type { Hono } from "hono";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { credentialOf } from "../governance/auth.ts";
import { GovernanceError } from "../governance/port.ts";
import { govReceipts, govRequests, products, variants } from "../db/schema.ts";
import type { AdminKit } from "./kit.ts";
import { WriteError } from "./input.ts";

/** How a request names the product it is about: which parameter holds the product's or a variant's id. */
const SCOPE = {
  "cm.product.create": "created",
  "cm.product.update": "product.id",
  "cm.product.delete": "product.id",
  "cm.product.duplicate": "product.id",
  "cm.product_media.reorder": "product.id",
  "cm.variant.append_media": "product.productId",
  "cm.variant.detach_media": "product.productId",
  "cm.variant.bulk_create": "product.productId",
  "cm.variant.bulk_delete": "product.productId",
  "cm.variant.bulk_reorder": "product.productId",
  "cm.product_media.set": "product.id",
  "cm.variant.create": "product.productId",
  "cm.product_options.edit": "product.productId",
  "cm.product_options.set": "product.productId",
  "cm.product.bulk_status": "product.bulk",
  "cm.tags.bulk_update": "product.bulk",
  "cm.variant.update": "variant.id",
  "cm.price.set": "variant.id",
  "cm.inventory.set": "variant.id",
  "cm.inventory.set_threshold": "variant.id",
} as const;
type ScopedAction = keyof typeof SCOPE;
const ACTIONS = Object.keys(SCOPE) as ScopedAction[];
const LIMIT = 100;

export type ProductActivityEvent = {
  id: string;
  at: string;
  event: typeof govReceipts.$inferSelect["event"];
  action: string;
  actor: { display: string; kind: "person" | "agent" | "app" };
  resource: { type: "product" | "variant"; id: string; title: string | null };
  /** The names of the fields the request set; never their values. */
  fields: string[];
  price?: { fromMinor: number; toMinor: number };
  note: string | null;
};

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

function fieldsOf(action: string, params: Record<string, unknown>): string[] {
  const body = asObject(params.body);
  if (action === "cm.product.bulk_status") return ["status"];
  if (action === "cm.tags.bulk_update") return ["tags"];
  if (action === "cm.product.delete") return [];
  return Object.keys(body).filter((k) => k !== "expectedVersion").sort();
}

export function registerProductActivityRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, id } = kit;
  app.get(`${org}/products/:productId/activity`, read(async (db, orgId, c) => {
    const productId = id(c, "productId");
    const { actor } = credentialOf(c);
    if (actor.kind !== "person") throw new GovernanceError(403, "person_only", "a product's activity is read by a person, not an agent key");
    const [product] = await db.select({ id: products.id, title: products.title }).from(products).where(and(eq(products.orgId, orgId), eq(products.id, productId)));
    if (!product) throw new WriteError(404, "Product not found");
    const variantRows = await db.select({ id: variants.id, title: variants.title }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)));
    const variantTitles = new Map(variantRows.map((v) => [v.id, v.title]));
    const variantIds = variantRows.map((v) => v.id);

    const p = govRequests.params;
    const ofAction = (kind: (typeof SCOPE)[ScopedAction]) => ACTIONS.filter((a) => SCOPE[a] === kind);
    const about = sql.join([
      sql`(${govRequests.action} in ${ofAction("product.id")} and ${p}->>'id' = ${productId})`,
      sql`(${govRequests.action} in ${ofAction("product.productId")} and ${p}->>'productId' = ${productId})`,
      sql`(${govRequests.action} in ${ofAction("product.bulk")} and ${p}->'body'->'ids' ? ${productId})`,
      sql`(${govRequests.action} in ${ofAction("created")} and ${govRequests.outcome}->'detail'->'body'->>'id' = ${productId})`,
      sql`(${govRequests.action} = 'cm.product.duplicate' and ${govRequests.outcome}->'detail'->'body'->'newProduct'->>'id' = ${productId})`,
      ...(variantIds.length ? [sql`(${govRequests.action} in ${ofAction("variant.id")} and ${p}->>'id' in ${variantIds})`] : []),
    ], sql` or `);

    const rows = await db.selectDistinctOn([govReceipts.requestId], {
      id: govReceipts.id, at: govReceipts.createdAt, event: govReceipts.event, action: govReceipts.action, note: govReceipts.note,
      display: govReceipts.requesterDisplay, requester: govRequests.requester, params: govRequests.params,
    }).from(govReceipts)
      .innerJoin(govRequests, and(eq(govRequests.orgId, govReceipts.orgId), eq(govRequests.id, govReceipts.requestId)))
      .where(and(eq(govReceipts.orgId, orgId), inArray(govRequests.action, ACTIONS), sql`(${about})`))
      .orderBy(govReceipts.requestId, desc(govReceipts.createdAt), desc(govReceipts.id));

    const events: ProductActivityEvent[] = rows
      .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1))
      .slice(0, LIMIT)
      .map((r) => {
        const params = asObject(r.params);
        const requester = asObject(r.requester);
        const onVariant = SCOPE[r.action as ScopedAction] === "variant.id";
        const resourceId = onVariant ? String(params.id) : productId;
        return {
          id: r.id,
          at: r.at.toISOString(),
          event: r.event,
          action: r.action,
          actor: { display: r.display, kind: requester.app ? "app" : requester.kind === "agent" ? "agent" : "person" },
          resource: onVariant ? { type: "variant", id: resourceId, title: variantTitles.get(resourceId) ?? null } : { type: "product", id: productId, title: product.title },
          fields: fieldsOf(r.action, params),
          ...(r.action === "cm.price.set" && typeof params.fromMinor === "number" && typeof params.toMinor === "number" ? { price: { fromMinor: params.fromMinor, toMinor: params.toMinor } } : {}),
          note: r.event === "failed" || r.event === "rejected" ? r.note : null,
        };
      });
    return { events };
  }));
}
