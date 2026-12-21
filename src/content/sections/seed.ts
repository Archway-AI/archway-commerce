// Seeds the section definitions and one demo landing page through the same functions the governed writes use, so the seed cannot drift from them.
// Idempotent: a shop that already has the section definitions is left alone. Definitions are always seeded; the demo page needs a catalog (a grid
// without products would be refused), so a shop with no products gets the definitions only.
import { and, asc, eq } from "drizzle-orm";
import { withTx } from "../../db/client.ts";
import type { Db, Tx } from "../../db/client.ts";
import * as cm from "../../db/schema.ts";
import { gid } from "../../format.ts";
import { createFile, createMetaobject, createMetaobjectDefinition, createMetafieldDefinition } from "../data.ts";
import { createPage } from "../../admin/catalog.ts";
import { MAX_SECTIONS, SECTION_DEFINITIONS, SECTIONS_KEY, SECTIONS_NAMESPACE, SECTIONS_TYPE } from "./definitions.ts";
import { setLandingSections } from "./landing.ts";

const rich = (text: string) => JSON.stringify({ type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: text }] }] });

async function ensureSectionDefinitions(tx: Tx, orgId: string) {
  await tx.select({ orgId: cm.shops.orgId }).from(cm.shops).where(eq(cm.shops.orgId, orgId)).for("update");
  const existing = await tx.select({ type: cm.metaobjectDefinitions.type }).from(cm.metaobjectDefinitions).where(eq(cm.metaobjectDefinitions.orgId, orgId));
  const missing = SECTION_DEFINITIONS.filter(d => !existing.some(row => row.type === d.type));
  for (const d of missing) {
    await createMetaobjectDefinition(tx, orgId, { type: d.type, name: d.name, description: d.description, displayNameKey: d.displayNameKey, fieldDefinitions: d.fieldDefinitions, storefrontAccess: true });
  }
  const m = cm.metafieldDefinitions;
  const [sections] = await tx.select({ id: m.id }).from(m).where(and(eq(m.orgId, orgId), eq(m.ownerType, "PAGE"), eq(m.namespace, SECTIONS_NAMESPACE), eq(m.key, SECTIONS_KEY)));
  if (!sections) await createMetafieldDefinition(tx, orgId, {
    ownerType: "PAGE", namespace: SECTIONS_NAMESPACE, key: SECTIONS_KEY, name: "Sections", description: "The sections of a landing page, in order.", type: SECTIONS_TYPE,
    validations: [], storefrontAccess: true,
  });

  return missing.length > 0 || !sections;
}

export async function seedSections(db: Db, orgId: string): Promise<{ seeded: boolean; pageHandle?: string }> {
  return withTx(db, async (tx) => {
    const changed = await ensureSectionDefinitions(tx, orgId);
    const [demo] = await tx.select({ id: cm.pages.id }).from(cm.pages).where(and(eq(cm.pages.orgId, orgId), eq(cm.pages.handle, "demo-landing")));
    if (demo) return { seeded: changed };

    const products = await tx.select().from(cm.products).where(eq(cm.products.orgId, orgId)).orderBy(asc(cm.products.legacyId)).limit(4);
    const collections = await tx.select().from(cm.collections).where(eq(cm.collections.orgId, orgId)).orderBy(asc(cm.collections.legacyId)).limit(3);
    if (!products.length || !collections.length) return { seeded: changed };

    const image = await createFile(tx, orgId, { kind: "image", url: "https://cdn.example.com/archway/demo-hero.jpg", alt: "Demo hero", mimeType: "image/jpeg", width: 1600, height: 900, sizeBytes: null });
    const make = async (type: string, handle: string, fields: Record<string, string>) => (await createMetaobject(tx, orgId, { type, handle, fields, status: "active" })) as { legacyId: number };
    const ref = (o: { legacyId: number }) => gid("Metaobject", o.legacyId);

    const q1 = await make("faq_item", "demo-shipping", { question: "How long does shipping take?", answer: "Orders leave within two business days." });
    const q2 = await make("faq_item", "demo-returns", { question: "Can I return an order?", answer: "Yes, within 30 days." });
    const hero = await make("section_hero", "demo-hero", { heading: "Meet the collection", subheading: "Made to last.", image: image.gid, cta_label: "Shop now", cta_url: "https://example.com/collections/all" });
    const grid = await make("section_product_grid", "demo-grid", { heading: "Best sellers", products: JSON.stringify(products.map((p) => gid("Product", p.legacyId))), columns: "4" });
    const list = await make("section_collection_list", "demo-collections", { heading: "Shop by collection", collections: JSON.stringify(collections.map((c) => gid("Collection", c.legacyId))) });
    const text = await make("section_rich_text", "demo-story", { heading: "Our story", body: rich("We make a small number of things and make them well.") });
    const split = await make("section_image_with_text", "demo-split", { heading: "Made by hand", body: "Every piece is finished by one person.", image: image.gid, image_position: "right" });
    const faq = await make("section_faq", "demo-faq", { heading: "Questions", items: JSON.stringify([ref(q1), ref(q2)]) });

    const page = await createPage(tx, orgId, { handle: "demo-landing", title: "Demo landing page", bodyHtml: "", seoTitle: "Demo landing page", seoDescription: "A landing page built from sections." } as never);
    const order = [hero, grid, list, text, split, faq].map(ref);
    if (order.length > MAX_SECTIONS) throw new Error("too many demo sections");
    await setLandingSections(tx, orgId, page.id, page.version, order);
    return { seeded: true, pageHandle: "demo-landing" };
  }, { orgId });
}
