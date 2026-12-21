// Stage 3, content: the section types, the landing page with one of every section, the About page, a blog with three articles, the two menus and the brand.
// The section field names are the ones in src/content/sections/definitions.ts; docs/pilot-store.md lists them for the storefront. Reads first, writes what is missing.
import { SECTION_DEFINITIONS, SECTIONS_KEY, SECTIONS_NAMESPACE, SECTIONS_TYPE } from "../../src/content/sections/definitions.ts";
import { loadMapping, placeholderImageUrl } from "../lib/cloudinary-map.ts";
import type { ImageKind, MappedImage } from "../lib/cloudinary-map.ts";
import { log, SITE } from "./lib.ts";
import type { Admin } from "./lib.ts";

const gidOf = (type: string, legacyId: number | string) => `gid://shopify/${type}/${legacyId}`;
const rich = (text: string) => JSON.stringify({ type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: text }] }] });
const placeholderImage = (kind: ImageKind, n: number): MappedImage => {
  const slug = `${kind}-${n}`;
  const url = placeholderImageUrl("content", slug);
  return { kind, publicId: `demo/content/${slug}`, assetFolder: "demo/content", secureUrl: url, deliveryUrl: url, width: 1600, height: 1200, format: "jpg", bytes: 0 };
};
/** The nth picture of a kind in the image mapping, or a placeholder when the mapping has none there. */
const images = () => {
  const all = Object.values(loadMapping().images);
  const pick = (kind: ImageKind, n: number) => all.filter((i) => i.kind === kind).sort((a, b) => a.publicId.localeCompare(b.publicId))[n] ?? placeholderImage(kind, n);
  return { hero: pick("collection-image", 0), split: pick("collection-image", 1), cover: pick("collection-image", 2), articles: [pick("product-image", 3), pick("product-image", 40), pick("product-image", 80)] };
};

export async function sectionTypes(admin: Admin): Promise<void> {
  const { definitions } = await admin.get("/metaobject-definitions");
  let made = 0;
  for (const d of SECTION_DEFINITIONS) {
    if (definitions.some((x: any) => x.type === d.type)) continue;
    await admin.ok("POST", "/metaobject-definitions", { type: d.type, name: d.name, description: d.description, displayNameKey: d.displayNameKey, fieldDefinitions: d.fieldDefinitions, storefrontAccess: true });
    made++;
  }
  const { definitions: mf } = await admin.get("/metafield-definitions");
  if (!mf.some((x: any) => x.ownerType === "PAGE" && x.namespace === SECTIONS_NAMESPACE && x.key === SECTIONS_KEY)) {
    await admin.ok("POST", "/metafield-definitions", { ownerType: "PAGE", namespace: SECTIONS_NAMESPACE, key: SECTIONS_KEY, name: "Sections", description: "The sections of a landing page, in order.", type: SECTIONS_TYPE, validations: [], storefrontAccess: true });
    made++;
  }
  log("content", `section types: ${made} definitions created`);
}

/** A metaobject by type and handle: its gid, made if missing (the fields are written on creation only). */
async function ensureMetaobject(admin: Admin, type: string, handle: string, fields: Record<string, string> | (() => Promise<Record<string, string>>)): Promise<string> {
  const { metaobjects } = await admin.get(`/metaobjects?type=${type}`);
  const hit = metaobjects.find((m: any) => m.handle === handle);
  if (hit) return gidOf("Metaobject", hit.legacyId ?? hit.id);
  const made = await admin.ok("POST", "/metaobjects", { type, handle, fields: typeof fields === "function" ? await fields() : fields, status: "active" });
  return gidOf("Metaobject", made.legacyId);
}

async function ensureFile(admin: Admin, url: string, alt: string, width: number, height: number): Promise<string> {
  const made = await admin.ok("POST", "/files", { kind: "image", url, alt, mimeType: "image/jpeg", width, height });
  return made.gid as string;
}

export const LANDING_HANDLE = "home";
export const SECTION_HANDLES = ["pilot-hero", "pilot-grid", "pilot-collections", "pilot-story", "pilot-split", "pilot-faq"] as const;

export async function landingPage(admin: Admin, storefrontToken: string): Promise<void> {
  const img = images();
  const { collection: tees } = await admin.get("/collections?handle=staff-picks");
  const grid = ["hoodie", "canvas-sneakers", "men-t-shirt", "puffer"];
  const productGids: string[] = [];
  for (const h of grid) productGids.push(await storefrontGid(admin, storefrontToken, `product(handle: "${h}") { id }`, "product"));
  const collectionGids: string[] = [];
  for (const h of ["sneakers", "tees", "sweatshirts"]) collectionGids.push((await admin.get(`/collections?handle=${h}`)).collection.gid);

  const q1 = await ensureMetaobject(admin, "faq_item", "pilot-shipping", { question: "How long does shipping take?", answer: "Orders leave within two business days. Standard delivery in the United States takes three to five days." });
  const q2 = await ensureMetaobject(admin, "faq_item", "pilot-returns", { question: "Can I return an order?", answer: "Yes, any unworn item within 30 days for a full refund." });
  const q3 = await ensureMetaobject(admin, "faq_item", "pilot-subscribe", { question: "Can I subscribe to a product?", answer: "Yes. The soy candle and the ankle socks can be delivered every month or every three months, and cost 10 to 15 percent less." });
  const hero = await ensureMetaobject(admin, "section_hero", "pilot-hero", async () => ({
    heading: "Made to be worn", subheading: "Everyday clothes in organic cotton and recycled fabrics.", image: await ensureFile(admin, img.hero.deliveryUrl, "Pilot store hero", img.hero.width, img.hero.height),
    cta_label: "Shop new arrivals", cta_url: `${SITE}/collections/new-arrivals`,
  }));
  const gridSection = await ensureMetaobject(admin, "section_product_grid", "pilot-grid", { heading: "Staff picks", products: JSON.stringify(productGids), columns: "4" });
  const list = await ensureMetaobject(admin, "section_collection_list", "pilot-collections", { heading: "Shop by collection", collections: JSON.stringify(collectionGids) });
  const story = await ensureMetaobject(admin, "section_rich_text", "pilot-story", { heading: "Our story", body: rich("We make a small range and make it well. Every piece is cut from organic cotton or recycled fabric, and made by people we know.") });
  const split = await ensureMetaobject(admin, "section_image_with_text", "pilot-split", async () => ({
    heading: "Free shipping over 75.00", body: "Standard shipping in the United States is free on orders over 75.00. Or collect from our Retail store.",
    image: await ensureFile(admin, img.split.deliveryUrl, "A parcel", img.split.width, img.split.height), image_position: "right", cta_label: "Shipping policy", cta_url: `${SITE}/policies/shipping-policy`,
  }));
  const faq = await ensureMetaobject(admin, "section_faq", "pilot-faq", { heading: "Questions", items: JSON.stringify([q1, q2, q3]) });
  void tees;

  const order = [hero, gridSection, list, story, split, faq];
  let page = (await admin.get(`/pages?handle=${LANDING_HANDLE}`)).page;
  if (!page) {
    await admin.ok("POST", "/pages", { handle: LANDING_HANDLE, title: "Archway Pilot Store", bodyHtml: "", seo: { title: "Archway Pilot Store", description: "A demo store on the Archway Commerce engine." } });
    page = (await admin.get(`/pages?handle=${LANDING_HANDLE}`)).page;
  }
  const landing = await admin.get(`/landing-pages/${page.id}`);
  const have: string[] = (landing.sections ?? []).map((s: any) => s.gid ?? s.id);
  if (JSON.stringify(have) !== JSON.stringify(order)) {
    await admin.ok("PUT", `/landing-pages/${page.id}/sections`, { sections: order, expectedVersion: (await admin.get(`/pages?handle=${LANDING_HANDLE}`)).page.version });
  }
  await publish(admin, "page", LANDING_HANDLE);
  log("content", `landing page /pages/${LANDING_HANDLE}: ${order.length} sections`);
}

async function storefrontGid(admin: Admin, token: string, selection: string, key: string): Promise<string> {
  const res = await fetch(`${admin.baseUrl}/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token }, body: JSON.stringify({ query: `{ ${selection} }` }) });
  const body = (await res.json()) as any;
  const id = body.data?.[key]?.id;
  if (!id) throw new Error(`the Storefront API gave no ${key}: ${JSON.stringify(body).slice(0, 200)}`);
  return id;
}

async function publish(admin: Admin, kind: "page", handle: string): Promise<void> {
  const { items } = await admin.get("/content?kind=page");
  const item = items.find((i: any) => i.handle === handle);
  if (item && item.status !== "published") await admin.ok("POST", `/pages/${item.id}/publish`, { expectedVersion: item.version });
}

export async function aboutPage(admin: Admin): Promise<void> {
  if (!(await admin.get("/pages?handle=about")).page) {
    await admin.ok("POST", "/pages", {
      handle: "about", title: "About", seo: { title: "About us | Archway Pilot Store", description: "Who we are and how we make our clothes." },
      bodyHtml: "<h2>About the pilot store</h2><p>The Archway Pilot Store is a demo shop that runs on the Archway Commerce engine. Its products, collections, discounts and pages are built by one script, through the engine's own admin API.</p><p>We make everyday clothes in organic cotton and recycled fabrics, in small runs. If something is wrong with an order, write to us and we will fix it.</p><h3>Visit</h3><p>Our Retail store is open Tuesday to Saturday. Pick-up orders are ready in an hour.</p>",
    });
  }
  await publish(admin, "page", "about");
  log("content", "about page: /pages/about");
}

const ARTICLES = [
  { handle: "how-we-choose-fabric", title: "How we choose our fabric", summary: "Organic cotton, recycled polyester and what we leave out.", author: "Mara Quinn", date: "2026-10-14T09:00:00Z", body: "<p>Every fabric in the range has to pass three tests: it feels good after fifty washes, it has a documented source, and we can say where it was made.</p><p>Organic cotton comes from mills in Portugal. Our recycled polyester is spun from post-consumer bottles. We leave out blends we cannot trace.</p>" },
  { handle: "caring-for-your-sneakers", title: "Caring for your sneakers", summary: "Five minutes a week keeps leather and canvas looking new.", author: "Ola Bright", date: "2026-11-02T09:00:00Z", body: "<p>Wipe leather with a damp cloth after wear. Brush canvas dry, then spot-clean with mild soap. Never put sneakers in the dryer.</p><p>Rotate between two pairs so each can air out for a day.</p>" },
  { handle: "winter-layering-guide", title: "A winter layering guide", summary: "Three layers, and which of our pieces to wear for each.", author: "Mara Quinn", date: "2026-11-20T09:00:00Z", body: "<p>Start with a tee next to the skin, add a half zip or a hoodie for warmth, and finish with a puffer or a shell for the weather.</p><p>The light puffer packs into its own pocket for the commute.</p>" },
];

export async function blog(admin: Admin): Promise<void> {
  const img = images();
  let blog = (await admin.get("/blogs?handle=journal")).blog;
  if (!blog) {
    await admin.ok("POST", "/blogs", { title: "Journal", handle: "journal", seo: { title: "Journal | Archway Pilot Store", description: "Notes from the people who make the clothes." } });
    blog = (await admin.get("/blogs?handle=journal")).blog;
  }
  let made = 0;
  for (const [i, a] of ARTICLES.entries()) {
    if (blog.articles.some((x: any) => x.handle === a.handle)) continue;
    await admin.ok("POST", "/articles", {
      blogId: blog.id, title: a.title, handle: a.handle, body: a.body, summary: a.summary, author: { name: a.author }, isPublished: true, publishDate: a.date,
      image: { url: img.articles[i].deliveryUrl, altText: a.title }, seo: { title: `${a.title} | Journal`, description: a.summary },
    });
    made++;
  }
  log("content", `blog /blogs/journal: ${made} articles created`);
}

export async function menus(admin: Admin): Promise<void> {
  const { menus: have } = await admin.get("/menus");
  const col = async (h: string) => (await admin.get(`/collections?handle=${h}`)).collection.gid as string;
  const page = async (h: string) => (await admin.get(`/pages?handle=${h}`)).page.gid as string;
  const journal = (await admin.get("/blogs?handle=journal")).blog.gid as string;
  const main = {
    handle: "main-menu", title: "Main menu", items: [
      { title: "Shop all", type: "CATALOG" },
      { title: "Clothing", type: "HTTP", url: `${SITE}/collections`, items: [
        { title: "Tees", type: "COLLECTION", resourceId: await col("tees") }, { title: "Sweatshirts and hoodies", type: "COLLECTION", resourceId: await col("sweatshirts") },
        { title: "Pants and shorts", type: "COLLECTION", resourceId: await col("pants-and-shorts") }, { title: "Outerwear", type: "COLLECTION", resourceId: await col("outerwear") },
      ] },
      { title: "Sneakers", type: "COLLECTION", resourceId: await col("sneakers") },
      { title: "Accessories", type: "COLLECTION", resourceId: await col("accessories") },
      { title: "Sale", type: "COLLECTION", resourceId: await col("sale") },
      { title: "Journal", type: "BLOG", resourceId: journal },
      { title: "About", type: "PAGE", resourceId: await page("about") },
    ],
  };
  const footer = {
    handle: "footer", title: "Footer menu", items: [
      { title: "Search", type: "SEARCH" }, { title: "About", type: "PAGE", resourceId: await page("about") },
      { title: "Shipping policy", type: "SHOP_POLICY", resourceId: "shipping" }, { title: "Refund policy", type: "SHOP_POLICY", resourceId: "refund" },
      { title: "Privacy policy", type: "SHOP_POLICY", resourceId: "privacy" }, { title: "Terms of service", type: "SHOP_POLICY", resourceId: "terms_of_service" },
      { title: "Contact", type: "SHOP_POLICY", resourceId: "contact" },
    ],
  };
  let made = 0;
  for (const m of [main, footer]) {
    if (have.some((x: any) => x.handle === m.handle)) continue;
    await admin.ok("POST", "/menus", m);
    made++;
  }
  log("content", `menus: ${made} created (main-menu, footer)`);
}

export async function brand(admin: Admin, storefrontToken: string): Promise<void> {
  const img = images();
  const slogan = "Made to be worn";
  const res = await fetch(`${admin.baseUrl}/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": storefrontToken }, body: JSON.stringify({ query: "{ shop { brand { slogan } } }" }) });
  const body = (await res.json()) as any;
  if (body.data?.shop?.brand?.slogan === slogan) return log("content", "brand: already set");
  await admin.ok("PUT", "/brand", { slogan, shortDescription: "A demo store on the Archway Commerce engine.", coverUrl: img.cover.deliveryUrl });
  log("content", "brand: set");
}
