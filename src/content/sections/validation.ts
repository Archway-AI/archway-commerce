import { and, eq, inArray, sql } from "drizzle-orm";
import { UserError } from "../../admin/input.ts";
import type { Tx } from "../../db/client.ts";
import { metaobjects as objects, metaobjectDefinitions as defs } from "../../db/schema.ts";
import { parseGid } from "../../format.ts";
import { isSectionType } from "./definitions.ts";

const invalid = (key: string, message: string) => new UserError(400, message, { field: ["fields", key] });

export async function validateSectionFields(tx: Tx, orgId: string, type: string, fields: Record<string, string>) {
  if (!isSectionType(type)) return;
  if (fields.image && (type === "section_hero" || type === "section_image_with_text") && parseGid(fields.image)?.type !== "MediaImage") {
    throw invalid("image", "Choose an image file.");
  }
  if (type === "section_image_with_text" && fields.image_position && !["left", "right"].includes(fields.image_position)) {
    throw invalid("image_position", "Choose left or right.");
  }
  if (type === "section_product_grid" && fields.columns && !(Number(fields.columns) >= 1 && Number(fields.columns) <= 12)) {
    throw invalid("columns", "Choose between 1 and 12 columns.");
  }
  const listKey: Record<string, string> = { section_faq: "items", section_testimonials: "quotes", section_product_grid: "products", section_collection_list: "collections" };
  const key = listKey[type];
  if (!key || !fields[key]) return;
  let items: unknown;
  try { items = JSON.parse(fields[key]); } catch { throw invalid(key, "Enter a list."); }
  if (!Array.isArray(items) || !items.length || !items.every(item => typeof item === "string" && item.trim())) throw invalid(key, "Add at least one nonempty item.");
  if (type === "section_faq") {
    const ids = [...new Set(items.map(item => parseGid(item)?.id ?? ""))];
    const rows = await tx.select({ id: objects.id }).from(objects).innerJoin(defs, and(eq(objects.orgId, defs.orgId), eq(objects.definitionId, defs.id)))
      .where(and(eq(objects.orgId, orgId), eq(defs.type, "faq_item"), inArray(sql`${objects.legacyId}::text`, ids)));
    if (rows.length !== ids.length) throw invalid(key, "Choose FAQ entries for the questions list.");
  }
}
