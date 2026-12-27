import { getAllMetafieldDefinitions, getMetafields, getProduct, type ProductView } from "../../../../lib/inv/catalog.ts";
import { canWrite } from "../../../../lib/staff-roles.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { invFetch } from "../../../../lib/inv/engine.ts";
import type { DigitalAssetView } from "../../../../lib/digital-assets.ts";
import { DigitalAssetsCard } from "./digital-assets-card.tsx";
import { InvCards } from "./inv-cards.tsx";

/**
 * The inventory, tax and shipping, gift card and metafield cards of the product editor, plus Duplicate. Reuses the product already loaded by the page
 * when passed (avoiding a duplicate GET /products/:id), and loads metafields, definitions, and variant digital assets in a single parallel wave.
 */
export async function ProductInvCards({ productId, initialProduct }: { productId: string; initialProduct?: ProductView | null }) {
  const session = await requireServerSession();
  const { role, scopes } = session.principal;
  const editable = canWrite(role, scopes, "write_settings");
  const product = initialProduct !== undefined ? initialProduct : await getProduct(session, productId);
  if (!product) return null;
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
  return (
    <>
      <InvCards editableMetafields={editable} product={product} productMetafields={productMetafields} productDefs={productDefs} variantMetafields={variantMetafields} variantDefs={variantDefs} />
      <div className="mt-4">
        <DigitalAssetsCard variants={product.variants.map((v) => ({ id: v.id, title: v.title }))} assets={Object.fromEntries(digital)} />
      </div>
    </>
  );
}
