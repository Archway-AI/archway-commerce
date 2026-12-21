// The differences between the engine and Shopify that are known, understood and accepted, each with its reason. `run.ts` fails on any difference that
// is not listed here, and on any entry here that no longer matches a difference (so a fixed difference has to be removed from this file).
// An entry names fixtures by their number, the field place (list indexes dropped, as in `place()` of lib/compare.ts) and the kind of difference.
// Read with conformance/events/DIFF.md: section 3 is the dev store's configuration, the rest is below.
import type { Kind } from "./lib/compare.ts";

export type Allowance = { fixtures: string[]; place: string; kind: Kind; reason: string };

/** Section 3 of DIFF.md. Shopify ignored vendor, product type, tag and variant-option filters because the dev store has no Search & Discovery settings for them. */
const S3 = "Dev-store configuration (DIFF.md section 3): the dev store has no Search & Discovery settings for vendor, product type, tag or option filters, so Shopify ignored them and returned the unfiltered list. The engine applies them, as a store with them configured does.";
/** Shopify ranks search results by a relevance and recall model that is not published and cannot be reproduced. */
const RANK = "Shopify's search relevance and recall model is not published. The engine returns the same products in its own order (newest first for equal relevance).";

const products = "data.collection.products";
const edge = `${products}.edges[].node`;

export const allowances: Allowance[] = [
  // ---- section 3: filters the dev store ignores ------------------------------------------------------------------------------------------------
  { fixtures: ["008", "009", "010", "011", "012", "013"], place: `${products}.filters[].values[].count`, kind: "value", reason: S3 },
  { fixtures: ["008", "009", "010", "011", "012", "013"], place: `${products}.edges`, kind: "length", reason: S3 },
  { fixtures: ["009", "010", "011", "012"], place: `${products}.filters[].values[].input`, kind: "value", reason: `${S3} The price ceiling is over a different set of products.` },
  { fixtures: ["009", "010"], place: `${edge}.title`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.handle`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.vendor`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.featuredImage.altText`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009"], place: `${edge}.featuredImage.width`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009"], place: `${edge}.featuredImage.height`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.priceRange.minVariantPrice.amount`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.priceRange.maxVariantPrice.amount`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.compareAtPriceRange.minVariantPrice.amount`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.selectedOrFirstAvailableVariant.selectedOptions`, kind: "length", reason: `${S3} The first product listed is a different product, with other options.` },
  { fixtures: ["009", "010"], place: `${edge}.options`, kind: "length", reason: `${S3} The first product listed is a different product, with other options.` },
  { fixtures: ["009"], place: `${edge}.options[].optionValues`, kind: "length", reason: `${S3} The first product listed is a different product, with other options.` },
  { fixtures: ["009", "010"], place: `${edge}.options[].optionValues[].firstSelectableVariant.image.altText`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009"], place: `${edge}.options[].optionValues[].firstSelectableVariant.image.width`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009"], place: `${edge}.options[].optionValues[].firstSelectableVariant.image.height`, kind: "value", reason: `${S3} The first product listed is a different product.` },
  { fixtures: ["009", "010"], place: `${edge}.options[].optionValues[].firstSelectableVariant.selectedOptions`, kind: "length", reason: `${S3} The first product listed is a different product, with other options.` },
  { fixtures: ["013"], place: `${products}.filters`, kind: "length", reason: `${S3} A filter that matches nothing leaves the whole list on Shopify, so its filters stay; the engine finds nothing and has none.` },
  { fixtures: ["013"], place: `${products}.pageInfo.startCursor`, kind: "null-vs-value", reason: `${S3} The engine's page is empty, so it has no cursor.` },
  { fixtures: ["013"], place: `${products}.pageInfo.endCursor`, kind: "null-vs-value", reason: `${S3} The engine's page is empty, so it has no cursor.` },
  { fixtures: ["027", "028", "029", "030"], place: "data.search.edges", kind: "length", reason: S3 },
  { fixtures: ["027", "028", "029", "030"], place: "data.search.productFilters[].values[].input", kind: "value", reason: `${S3} The price ceiling is over a different set of products.` },
  { fixtures: ["035"], place: "data.search.totalCount", kind: "value", reason: S3 },
  { fixtures: ["035", "036"], place: "data.search.productFilters[].values[].count", kind: "value", reason: "Counts follow the products found: see the entry for 035 (section 3) and, for 036, the search recall entry below." },
  // ---- search relevance and recall ---------------------------------------------------------------------------------------------------------------
  { fixtures: ["022", "025", "026"], place: "data.search.edges", kind: "order", reason: RANK },
  { fixtures: ["023"], place: "data.search.edges", kind: "length", reason: "Shopify's search finds a second product for 'hoodie'. Its recall rules are not published, so the engine does not reproduce them." },
  { fixtures: ["036"], place: "data.search.totalCount", kind: "value", reason: "Same recall difference as 023: Shopify finds two products for 'hoodie', the engine one." },
  { fixtures: ["077", "082"], place: "data.predictiveSearch.products", kind: "length", reason: "Predictive search recall: Shopify lists other products than the engine's title and handle word-prefix match does. Its rules are not published." },
  { fixtures: ["081"], place: "data.predictiveSearch.products", kind: "order", reason: RANK },
  { fixtures: ["081"], place: "data.predictiveSearch.collections", kind: "order", reason: RANK },
  { fixtures: ["082"], place: "data.predictiveSearch.collections", kind: "length", reason: "Predictive search recall: with limit 3 Shopify lists a different third collection, by its own ranking." },
  // ---- data the dev store holds that the engine's seed cannot copy -----------------------------------------------------------------------------
  { fixtures: ["042"], place: "data.product.related.value", kind: "value", reason: "A metafield that holds product gids: the gids are the dev store's own numbers, the engine's are its own. Only the shape could match." },
  { fixtures: ["073"], place: "data.productRecommendations", kind: "length", reason: "Shopify's related-products model recommended three products for the tee. The engine has no such model: it lists products that share collections, up to ten." },
  // ---- metaobject field order --------------------------------------------------------------------------------------------------------------------
  { fixtures: ["042"], place: "data.product.swatch.reference.fields", kind: "order", reason: "Shopify answered 'color, name' for a definition created as 'name, color' (the same order on both sides). The engine answers in definition order. Only one two-field definition is captured, so alphabetical order and reversed order cannot be told apart, and the engine keeps definition order, which the hand-written fixtures of conformance/discovery also hold." },
  { fixtures: ["045"], place: "data.metaobjects.nodes[].fields", kind: "order", reason: "Metaobject field order: see the entry for 042." },
  { fixtures: ["047"], place: "data.metaobject.fields", kind: "order", reason: "Metaobject field order: see the entry for 042." },
];
