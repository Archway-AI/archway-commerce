// The demo catalog's image inventory: every image the seed stores, with the Cloudinary folder, public ID,
// tags and contextual metadata it gets. This file is the whole organisation scheme.
// It reads a mock.shop snapshot and touches neither Cloudinary nor the database.
import { createHash } from "node:crypto";
import type { ImageKind } from "./cloudinary-map.ts";
import type { Img, MockProduct, Snapshot } from "./mockshop.ts";

// Environment and catalog are part of the path so a later real store never mixes with demo data.
export const PROJECT = "archway-commerce";
export const ENVIRONMENT = "dev";
export const CATALOG = "demo-catalog";
export const SOURCE = "mock-shop";
export const ROOT = `${PROJECT}/${ENVIRONMENT}/${CATALOG}`;

export type ImageAsset = {
  kind: ImageKind;
  sourceUrl: string;
  assetFolder: string;
  /** Full path, so the folder shows in the URL and in the Media Library in dynamic and fixed folder mode alike. */
  publicId: string;
  displayName: string;
  tags: string[];
  context: Record<string, string>;
  width: number | null;
  height: number | null;
};

const lastSegment = (gid: string) => gid.split("/").at(-1)!;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const pad = (n: number) => String(n).padStart(2, "0");
// Handles are already URL-safe; this fails loudly if one is not, because a public ID cannot hold arbitrary text.
const safe = (handle: string) => { if (!/^[a-z0-9][a-z0-9-]*$/.test(handle)) throw new Error(`Handle not usable in a public ID: ${handle}`); return handle; };

// mock.shop carries no alt text, so the context gets a derived one and says so. The database keeps Shopify's value (null).
const altContext = (real: string | null | undefined, derived: string) => ({ alt: real || derived, alt_source: real ? "shopify" : "derived" });

const BASE_TAGS = [PROJECT, `env-${ENVIRONMENT}`, "catalog-demo", `source-${SOURCE}`];

function asset(kind: ImageKind, sourceUrl: string, folder: string, name: string, img: Pick<Img, "width" | "height">, tags: string[], context: Record<string, string | number | null | undefined>): ImageAsset {
  const assetFolder = `${ROOT}/${folder}`;
  return {
    kind, sourceUrl, assetFolder, publicId: `${assetFolder}/${name}`, displayName: name,
    tags: [...BASE_TAGS, kind, ...tags], width: img.width, height: img.height,
    context: Object.fromEntries(Object.entries({ source: SOURCE, source_url: sourceUrl, ...context })
      .filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, String(v)])),
  };
}

// Returns one asset per distinct source URL, in a fixed order. A URL used twice (a combined listing and its
// child share their images) belongs to the first user by handle; the other users are added as tags and context.
export function collectImages(snap: Snapshot): ImageAsset[] {
  const out = new Map<string, ImageAsset>();
  const users = new Map<string, Set<string>>(); // source URL -> product handles beyond the owner
  const add = (a: ImageAsset) => { if (!out.has(a.sourceUrl)) out.set(a.sourceUrl, a); };

  const products: MockProduct[] = snap.products.filter((p) => !p.isGiftCard).sort((a, b) => a.handle.localeCompare(b.handle));
  for (const p of products) {
    const handle = safe(p.handle);
    p.media.nodes.forEach((m, position) => {
      if (m.__typename !== "MediaImage" || !m.image) return; // the seed skips these too
      const shopifyId = lastSegment(m.image.id);
      const existing = out.get(m.image.url);
      if (existing) {
        const also = users.get(m.image.url) ?? new Set<string>();
        also.add(handle);
        users.set(m.image.url, also);
        return;
      }
      add(asset("product-image", m.image.url, `products/${handle}`, `${handle}-${pad(position)}-${shopifyId}`, m.image,
        [`product-${handle}`],
        { ...altContext(m.image.altText ?? m.alt, `${p.title}, image ${position + 1}`), product_title: p.title, product_handle: handle, shopify_image_id: shopifyId, shopify_media_id: lastSegment(m.id), position }));
    });
    for (const o of p.options) for (const v of o.optionValues) {
      const preview = (v.swatch?.image as { id: string; previewImage?: { url: string } } | null | undefined)?.previewImage?.url;
      if (!preview) continue;
      add(asset("swatch", preview, "swatches", `${handle}-${slug(o.name)}-${slug(v.name)}`, { width: null, height: null },
        [`product-${handle}`], { ...altContext(null, `${p.title}, ${o.name}: ${v.name}`), product_title: p.title, product_handle: handle, option: o.name, option_value: v.name }));
    }
  }
  for (const [url, handles] of users) {
    const a = out.get(url)!;
    for (const h of [...handles].sort()) a.tags.push(`product-${h}`);
    a.context.also_used_by = [...handles].sort().join(",");
  }

  for (const c of [...snap.collections].sort((a, b) => a.handle.localeCompare(b.handle))) {
    if (!c.image) continue;
    const handle = safe(c.handle);
    const shopifyId = lastSegment(c.image.id);
    add(asset("collection-image", c.image.url, `collections/${handle}`, `${handle}-${shopifyId}`, c.image,
      [`collection-${handle}`], { ...altContext(c.image.altText, c.title), collection_title: c.title, collection_handle: handle, shopify_image_id: shopifyId }));
  }

  for (const b of [...snap.blogs].sort((a, b) => a.handle.localeCompare(b.handle))) {
    for (const a of [...b.articles.nodes].sort((x, y) => x.handle.localeCompare(y.handle))) {
      if (!a.image) continue;
      const blog = safe(b.handle), article = safe(a.handle);
      // Article images may carry no Shopify id; a hash of the URL keeps the public ID stable.
      const imageId = a.image.id ? lastSegment(a.image.id) : createHash("sha1").update(a.image.url).digest("hex").slice(0, 12);
      add(asset("article-image", a.image.url, `articles/${blog}/${article}`, `${article}-${imageId}`, a.image,
        [`blog-${blog}`, `article-${article}`],
        { ...altContext(a.image.altText, a.title), article_title: a.title, blog_handle: blog, article_handle: article, shopify_image_id: a.image.id ? imageId : undefined }));
    }
  }
  return [...out.values()];
}
