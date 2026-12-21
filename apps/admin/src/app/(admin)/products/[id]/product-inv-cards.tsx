import { getMetafieldDefinitions, getMetafields, getProduct } from "../../../../lib/inv/catalog.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { InvCards } from "./inv-cards.tsx";

/**
 * The inventory, tax and shipping, gift card and metafield cards of the product editor, plus Duplicate. It reads the product itself, so the page only
 * passes the id. A product the engine cannot read shows nothing (the editor above it already says so).
 */
export async function ProductInvCards({ productId }: { productId: string }) {
  const session = await requireServerSession();
  const product = await getProduct(session, productId);
  if (!product) return null;
  const [productMetafields, productDefs, variantDefs, ...perVariant] = await Promise.all([
    getMetafields(session, "PRODUCT", product.id),
    getMetafieldDefinitions(session, "PRODUCT"),
    getMetafieldDefinitions(session, "PRODUCTVARIANT"),
    ...product.variants.map((v) => getMetafields(session, "PRODUCTVARIANT", v.id)),
  ]);
  const variantMetafields = Object.fromEntries(product.variants.map((v, i) => [v.id, perVariant[i] ?? []]));
  return <InvCards product={product} productMetafields={productMetafields} productDefs={productDefs} variantMetafields={variantMetafields} variantDefs={variantDefs} />;
}
