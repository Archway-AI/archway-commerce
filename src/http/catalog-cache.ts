import { createHash } from "node:crypto";
import { BREAK, Kind, TypeInfo, visit, visitWithTypeInfo } from "graphql";
import type { DocumentNode, GraphQLSchema } from "graphql";
import type { Ctx } from "../context.ts";
import { compressBuffer, MIN_COMPRESS_BYTES } from "./compression.ts";
import { derived } from "./derived.ts";

const CATALOG = 1, INVENTORY = 2, CONTENT = 4, SHOP_PRICING = 8;
const rootDomains = new Map([
  ["product", CATALOG | SHOP_PRICING],
  ["products", CATALOG | SHOP_PRICING],
  ["collection", CATALOG | SHOP_PRICING],
  ["page", CONTENT],
  // Only stored item fields are allowed. URLs and resources would also depend on link targets.
  ["menu", CONTENT],
  ["shop", SHOP_PRICING],
]);

const inventoryFields = new Set([
  "Product.availableForSale",
  "Product.totalInventory",
  "Product.encodedVariantAvailability",
  "Product.selectedOrFirstAvailableVariant",
  "Product.adjacentVariants", // Neighbors depend on the first available selection.
  "ProductOptionValue.firstSelectableVariant",
  "ProductVariant.availableForSale",
  "ProductVariant.quantityAvailable",
  "ProductConnection.filters", // Availability facet counts.
]);

// Exact schema coordinates, including fields inside fragments. New fields and arguments
// need a review of their data sources, visibility, and the triggers in migration 0806.
const fields = new Map(Object.entries({
  Shop: "id name description brand",
  Brand: "slogan shortDescription logo squareLogo coverImage",
  Page: "id title handle body bodySummary seo createdAt updatedAt",
  Menu: "id handle title items itemsCount",
  MenuItem: "id title type tags items",
  Collection: "id title handle description descriptionHtml image seo createdAt updatedAt products",
  ProductConnection: "filters edges nodes pageInfo",
  ProductEdge: "cursor node",
  Filter: "id label type presentation values",
  FilterValue: "id label count input swatch",
  Swatch: "color image",
  Product: "id title handle vendor description descriptionHtml updatedAt availableForSale isGiftCard featuredImage images media "
    + "priceRange compareAtPriceRange encodedVariantExistence encodedVariantAvailability variantsCount seo category "
    + "requiresSellingPlan adjacentVariants options selectedOrFirstAvailableVariant variants totalInventory",
  ProductOption: "optionValues id name",
  ProductOptionValue: "firstSelectableVariant name swatch",
  ProductOptionValueSwatch: "color image",
  ProductVariantConnection: "pageInfo edges nodes",
  ProductVariantEdge: "node cursor",
  ProductVariant: "requiresComponents groupedBy components id title image product sku availableForSale quantityAvailable "
    + "price compareAtPrice selectedOptions sellingPlanAllocations",
  ProductVariantComponentConnection: "nodes",
  ProductVariantComponent: "quantity productVariant",
  ProductPriceRange: "minVariantPrice maxVariantPrice",
  SellingPlanAllocationConnection: "nodes",
  SellingPlanAllocation: "priceAdjustments sellingPlan",
  SellingPlanAllocationPriceAdjustment: "compareAtPrice price",
  SellingPlan: "description id name recurringDeliveries",
  TaxonomyCategory: "id name ancestors",
  Image: "url altText width height",
  ImageConnection: "edges nodes pageInfo",
  ImageEdge: "cursor node",
  MediaConnection: "edges",
  MediaEdge: "node",
  Media: "__typename previewImage",
  MediaImage: "image previewImage",
  Video: "previewImage sources",
  VideoSource: "url mimeType width height",
  PageInfo: "hasNextPage hasPreviousPage startCursor endCursor",
  MoneyV2: "amount currencyCode",
  Count: "count",
  SEO: "title description",
  SelectedOption: "name value",
}).map(([type, names]) => [type, new Set(names.split(" "))]));
fields.set("QueryRoot", new Set(rootDomains.keys()));

const pageArgs = new Set(["first", "after", "last", "before", "sortKey", "reverse"]);
const args = new Map([
  ["QueryRoot.product", new Set(["handle", "id"])],
  ["QueryRoot.products", pageArgs],
  ["QueryRoot.collection", new Set(["handle", "id"])],
  ["QueryRoot.page", new Set(["handle", "id"])],
  ["QueryRoot.menu", new Set(["handle"])],
  ["Collection.products", new Set([...pageArgs, "filters"])],
  ["Product.variants", pageArgs],
  ["Product.images", pageArgs],
  ["Product.media", pageArgs],
  ["ProductVariant.groupedBy", pageArgs],
  ["ProductVariant.components", pageArgs],
  ["ProductVariant.sellingPlanAllocations", pageArgs],
]);

function publicQuery(schema: GraphQLSchema, document: DocumentNode) {
  const ops = document.definitions.filter(d => d.kind === Kind.OPERATION_DEFINITION);
  if (ops.length !== 1 || ops[0].operation !== "query") return;
  const info = new TypeInfo(schema);
  let safe = true;
  let domains = 0;
  visit(document, visitWithTypeInfo(info, {
    Field(node) {
      const type = info.getParentType()?.name;
      const field = node.name.value;
      const coordinate = type + "." + field;
      if (node.alias || !type || !fields.get(type)?.has(field)
        || node.arguments?.some(a => !args.get(coordinate)?.has(a.name.value))) {
        safe = false;
        return BREAK;
      }
      if (type === "QueryRoot") domains |= rootDomains.get(field)!;
      // A filters variable can change availability criteria between uses of this document.
      if (inventoryFields.has(coordinate)
        || (coordinate === "Collection.products" && node.arguments?.some(a => a.name.value === "filters"))) {
        domains |= INVENTORY;
      }
    },
    Directive(node) {
      if (node.name.value !== "inContext" || node.arguments?.some(a => !["country", "language"].includes(a.name.value))) {
        safe = false;
        return BREAK;
      }
    },
  }));
  if (safe && domains) return { variables: new Set(ops[0].variableDefinitions?.map(v => v.variable.name.value)), domains };
}

function scopedVersion(version: string, domains: number) {
  // Keep 0801 tokens and unknown formats opaque. 0806 uses fixed slots even for absent schedules.
  const parts = version.split("/");
  if (parts[0] !== "d1" || parts.length !== 15) return version;
  const [, xmin, globalVersion, writer, scheduled, catalog, catalogWriter, catalogAt, inventory, inventoryWriter,
    content, contentWriter, contentAt, pricing, pricingWriter] = parts;
  if (!domains) return [xmin, globalVersion, writer, scheduled];
  const selected = [xmin, domains];
  // The database changes catalogAt at every product or collection go-live, even for a cached empty list.
  if (domains & CATALOG) selected.push(catalog, catalogWriter, catalogAt);
  if (domains & INVENTORY) selected.push(inventory, inventoryWriter);
  if (domains & CONTENT) selected.push(content, contentWriter, contentAt);
  if (domains & SHOP_PRICING) selected.push(pricing, pricingWriter);
  return selected;
}

export function catalogKey(schema: GraphQLSchema, document: DocumentNode, ctx: Pick<Ctx, "orgId" | "language" | "country">,
  version: string, variables: Record<string, unknown>, raw: string, headers: Headers, domainsEnabled = true): string | undefined {
  if (!version || !variables || typeof variables !== "object" || Array.isArray(variables)) return;
  if (headers.has("authorization") || headers.has("cookie")) return;
  for (const name of headers.keys()) {
    if (name !== "x-shopify-storefront-access-token" && /^(?:x-)?(?:shopify|archway)-/.test(name)) return;
  }
  const allowed = derived(schema, document, "catalog", null, () => publicQuery(schema, document));
  if (!allowed || Object.keys(variables).some(name => !allowed.variables.has(name))) return;
  const token = scopedVersion(version, domainsEnabled ? allowed.domains : 0);
  // Never keep request text, variables or tokens. Hash the exact body including the operation
  // name, variable encodings and context. Each app instance owns a single schema.
  return createHash("sha256").update(JSON.stringify([ctx.orgId, token, ctx.language, ctx.country, raw])).digest("hex");
}

type Entry = { json: string; expires: number; bytes: number; br?: Uint8Array; gzip?: Uint8Array };

export class CatalogCache {
  readonly #entries = new Map<string, Entry>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  #bytes = 0;

  constructor(maxEntries = 512, maxBytes = 16 * 1024 * 1024) {
    this.#maxEntries = maxEntries;
    this.#maxBytes = maxBytes;
  }

  #getEntry(key: string, now: number): Entry | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    if (entry.expires <= now) {
      this.#bytes -= entry.bytes;
      return;
    }
    this.#entries.set(key, entry);
    return entry;
  }

  get(key: string, now = performance.now()) {
    return this.#getEntry(key, now)?.json;
  }

  async #encodeEntry(
    key: string,
    entry: Entry | undefined,
    json: string,
    encoding: "br" | "gzip" | undefined,
  ): Promise<{ body: string | Uint8Array; encoding?: "br" | "gzip" }> {
    if (!entry || !encoding || Buffer.byteLength(json, "utf8") < MIN_COMPRESS_BYTES) {
      return { body: json };
    }
    const cached = entry[encoding];
    if (cached) return { body: cached, encoding };
    const raw = Buffer.from(json, "utf8");
    const compressed = await compressBuffer(raw, encoding);
    if (compressed.byteLength >= raw.byteLength) return { body: json };
    if (this.#entries.get(key) === entry && !entry[encoding] && entry.bytes + compressed.byteLength <= this.#maxBytes) {
      entry[encoding] = compressed;
      entry.bytes += compressed.byteLength;
      this.#bytes += compressed.byteLength;
      for (const [oldest, victim] of this.#entries) {
        if (this.#entries.size <= this.#maxEntries && this.#bytes <= this.#maxBytes) break;
        if (oldest === key) continue;
        this.#entries.delete(oldest);
        this.#bytes -= victim.bytes;
      }
    }
    return { body: compressed, encoding };
  }

  /**
   * Returns a cached response payload, lazily compressing and caching br/gzip bytes on the entry
   * so repeated hits avoid repeated compression CPU.
   */
  async getEncoded(
    key: string,
    encoding: "br" | "gzip" | undefined,
    now = performance.now(),
  ): Promise<{ body: string | Uint8Array; encoding?: "br" | "gzip" } | undefined> {
    const json = this.get(key, now);
    if (json === undefined) return;
    return this.#encodeEntry(key, this.#entries.get(key), json, encoding);
  }

  /** Stores a response payload and encodes it for the caller without counting a cache lookup. */
  async setEncoded(
    key: string,
    json: string,
    encoding: "br" | "gzip" | undefined,
    now = performance.now(),
  ): Promise<{ body: string | Uint8Array; encoding?: "br" | "gzip" }> {
    this.set(key, json, now);
    return this.#encodeEntry(key, this.#entries.get(key), json, encoding);
  }

  set(key: string, json: string, now = performance.now()) {
    // Cover both the UTF-8 payload and the worst-case in-memory UTF-16 strings.
    const bytes = 2 * key.length + Math.max(2 * json.length, Buffer.byteLength(json));
    if (bytes > this.#maxBytes || this.#maxEntries < 1) return;
    const old = this.#entries.get(key);
    if (old) {
      this.#entries.delete(key);
      this.#bytes -= old.bytes;
    }
    this.#entries.set(key, { json, bytes, expires: now + 30_000 });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries && this.#bytes <= this.#maxBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
  }
}
