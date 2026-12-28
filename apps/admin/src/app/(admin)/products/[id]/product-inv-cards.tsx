import { canWrite } from "../../../../lib/staff-roles.ts";
import { getAllMetafieldDefinitions, getMetafields, type ProductView } from "../../../../lib/inv/catalog.ts";
import { invFetch } from "../../../../lib/inv/engine.ts";
import type { DigitalAssetView } from "../../../../lib/digital-assets.ts";
import type { SessionData } from "../../../../lib/session.ts";

export async function productSettings(session: SessionData, product: ProductView) {
  const [productMetafields, allDefs, variantMetafieldLists, digital] = await Promise.all([
    getMetafields(session, "PRODUCT", product.id),
    getAllMetafieldDefinitions(session),
    Promise.all(product.variants.map((v) => getMetafields(session, "PRODUCTVARIANT", v.id))),
    // A variant's files: one read each, run concurrently with metafields.
    Promise.all(product.variants.map(async (v) => {
      const res = await invFetch<{ digitalAssets: DigitalAssetView[] }>(session, `/variants/${encodeURIComponent(v.id)}/digital-assets`);
      return [v.id, res.ok ? res.data.digitalAssets : []] as const;
    })),
  ]);
  const productDefs = allDefs?.filter((d) => d.ownerType === "PRODUCT") ?? null;
  const variantDefs = allDefs?.filter((d) => d.ownerType === "PRODUCTVARIANT") ?? [];
  const variantMetafields = Object.fromEntries(product.variants.map((v, i) => [v.id, variantMetafieldLists[i] ?? []]));
  return { editableMetafields: canWrite(session.principal.role, session.principal.scopes, "write_settings"), product, productMetafields, productDefs, variantMetafields, variantDefs, assets: Object.fromEntries(digital) };
}
