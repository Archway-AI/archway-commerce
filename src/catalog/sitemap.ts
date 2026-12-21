// The XML sitemap of the storefront, in Shopify's layout: GET /sitemap.xml is a sitemap index, and the files it lists are
// /sitemap_products_N.xml, /sitemap_collections_N.xml, /sitemap_pages_N.xml and /sitemap_blogs_N.xml (blogs and their articles).
// Every <loc> is on the storefront's own origin (STOREFRONT_ORIGIN), because the storefront is where shoppers and crawlers go; the storefront
// proxies these paths to the engine. What is listed is what the Storefront API shows: an active product, a published collection or page, an
// article whose publish time has passed (src/catalog/port.ts sitemapItems), so a scheduled item appears when it goes live.
//
// Limits are the sitemap protocol's, which Google documents (developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap): at most
// 50,000 URLs and 50 MB uncompressed per file, and at most 50,000 sitemaps in an index. A kind with more than SITEMAP_URL_LIMIT items continues in
// _2.xml, _3.xml. Shopify's own split size is not published on shopify.dev; its per-file ceiling is that same protocol limit. Not carried over from
// Shopify: the `?from=&to=` id range in the index's links, and <image:image> entries.
import { Hono } from "hono";
import { storefrontOrigin, storefrontOriginFrom } from "../content/common.ts";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { resolveDeploymentShop, routedShopOf } from "../shop/resolve.ts";
import { expandSettings } from "../shop/settings.ts";
import { createCatalogPort } from "./port.ts";
import { escapeHtml } from "../http/html.ts";
import type { SitemapItem, SitemapType } from "./port.ts";

/** The protocol's ceiling for one sitemap file. */
export const SITEMAP_URL_LIMIT = 50_000;

/** What each file kind lists: the Storefront API's sitemap types, and where a handle lives on the storefront. */
const KINDS = {
  products: { types: ["PRODUCT"], path: "/products/" },
  collections: { types: ["COLLECTION"], path: "/collections/" },
  pages: { types: ["PAGE"], path: "/pages/" },
  blogs: { types: ["BLOG", "ARTICLE"], path: "/blogs/" },
} as const satisfies Record<string, { types: readonly SitemapType[]; path: string }>;
type Kind = keyof typeof KINDS;
const KIND_ORDER = Object.keys(KINDS) as Kind[];

export function sitemapFiles(counts: Record<typeof KINDS[Kind]["types"][number], number>, limit: number) {
  const files: string[] = [];
  for (const kind of KIND_ORDER) {
    const count = KINDS[kind].types.reduce((total, type) => total + counts[type], 0);
    for (let n = 1; n <= Math.ceil(count / limit); n++) files.push(`sitemap_${kind}_${n}.xml`);
  }
  return files;
}

const xml = escapeHtml;
const encodePath = (handle: string) => handle.split("/").map(encodeURIComponent).join("/");
const HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';

export const renderIndex = (origin: string, files: string[]) =>
  `${HEADER}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${files.map((f) => `<sitemap><loc>${xml(`${origin}/${f}`)}</loc></sitemap>`).join("\n")}\n</sitemapindex>\n`;

export const renderUrlSet = (origin: string, path: string, items: SitemapItem[]) =>
  `${HEADER}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.map((i) => `<url><loc>${xml(`${origin}${path}${encodePath(i.handle)}`)}</loc><lastmod>${i.updatedAt.toISOString()}</lastmod></url>`).join("\n")}\n</urlset>\n`;

export function sitemapRoutes(db: Db, opts: { limit?: number; orgId?: string } = {}): Hono {
  const limit = opts.limit ?? SITEMAP_URL_LIMIT;
  const app = new Hono();
  app.use("*", orgScope());
  const respond = (c: { header: (k: string, v: string) => void; body: (b: string) => Response }, body: string) => {
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, no-cache");
    return c.body(body);
  };
  const resolveShop = async (env: unknown, url: string) => {
    const shop = routedShopOf(env);
    const routed = shop?.answer?.via === "sitemap";
    const orgId = routed ? shop.orgId : await resolveDeploymentShop(db, { orgId: opts.orgId, hostname: new URL(url).hostname });
    if (!orgId || (routed && opts.orgId && opts.orgId.toLowerCase() !== orgId)) return;
    bindOrg(orgId);
    return { orgId, routed };
  };
  /** Every item of a file kind, in the order the Storefront API lists them. */
  const itemsOf = async (orgId: string, kind: Kind): Promise<SitemapItem[]> => {
    const port = createCatalogPort(db, orgId);
    return (await Promise.all(KINDS[kind].types.map((type) => port.sitemapItems(type)))).flat();
  };

  app.get("/sitemap.xml", async (c) => {
    const shop = await resolveShop(c.env, c.req.url);
    if (!shop) return c.json({ error: "not found" }, 404);
    const index = await createCatalogPort(db, shop.orgId).sitemapIndex();
    if (!index) return c.json({ error: "not found" }, 404);
    const origin = shop.routed
      ? storefrontOriginFrom(expandSettings({ "urls.storefrontOrigin": index.origin }).urls.storefrontOrigin)
      : storefrontOrigin(shop.orgId);
    return respond(c, renderIndex(origin.replace(/\/+$/, ""), sitemapFiles(index, limit)));
  });

  app.get("/:sitemapFile{sitemap_[a-z]+_[0-9]+\\.xml}", async (c) => {
    const [, kindName, number] = /^sitemap_([a-z]+)_([0-9]+)\.xml$/.exec(c.req.param("sitemapFile"))!;
    if (!Object.hasOwn(KINDS, kindName)) return c.json({ error: "not found" }, 404);
    const kind = kindName as Kind;
    const shop = await resolveShop(c.env, c.req.url);
    if (!shop) return c.json({ error: "not found" }, 404);
    const all = await itemsOf(shop.orgId, kind);
    const n = Number(number);
    const page = all.slice((n - 1) * limit, n * limit);
    if (n < 1 || !page.length) return c.json({ error: "not found" }, 404);
    return respond(c, renderUrlSet(storefrontOrigin(shop.orgId).replace(/\/+$/, ""), KINDS[kind].path, page));
  });

  return app;
}
