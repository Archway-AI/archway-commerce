import type { MetafieldOwnerType } from "../db/schema.ts";
import type { Validation } from "./validations.ts";

export type StandardMetafieldTemplate = {
  id: string;
  namespace: string;
  key: string;
  name: string;
  description: string;
  ownerTypes: readonly MetafieldOwnerType[];
  type: string;
  validations: Validation[];
  visibleToStorefrontApi: boolean;
};

const products = ["PRODUCT", "PRODUCTVARIANT"] as const;
const text = "single_line_text_field";
const max = (n: number) => ({ name: "max", value: String(n) });
const pattern = (value: string) => ({ name: "regex", value });
const isbn = "^[0-9]" + "-?[0-9]".repeat(9) + "(-?[0-9]-?[0-9]-?[0-9])?$";

function template(id: string, field: string, name: string, description: string, ownerTypes: readonly MetafieldOwnerType[],
  type: string, validations: Validation[] = []): StandardMetafieldTemplate {
  const [namespace, key] = field.split(".");
  return { id, namespace, key, name, description, ownerTypes, type, validations, visibleToStorefrontApi: false };
}

// General-purpose templates from https://shopify.dev/docs/apps/build/metafields/list-of-standard-definitions.
// Activation keeps storefront access private unless the merchant explicitly grants it.
export const STANDARD_METAFIELD_TEMPLATES: readonly StandardMetafieldTemplate[] = [
  template("1", "descriptors.subtitle", "Product subtitle", "A short summary for compact product listings.", products, text, [max(70)]),
  template("2", "descriptors.care_guide", "Care guide", "Instructions for cleaning and caring for this item.", products, "multi_line_text_field", [max(500)]),
  template("3", "facts.isbn", "ISBN", "The book's ten or thirteen digit identifier, with optional hyphens.", products, text, [pattern(isbn)]),
  template("4", "facts.upc", "UPC", "A twelve digit product code containing at least one zero.", products, text,
    [{ name: "min", value: "12" }, max(12), pattern("^[0-9]*0[0-9]*$")]),
  template("5", "facts.ean", "EAN", "The thirteen digits of the item's European Article Number.", products, text, [pattern("^[0-9]{13}$")]),
  template("6", "reviews.rating", "Product rating", "Average score across submitted ratings.", products, "rating"),
  template("7", "reviews.rating_count", "Product rating count", "Number of ratings used to calculate the average.", products, "number_integer"),
  template("14", "shopify--discovery--product_recommendation.related_products", "Related products", "Products that can substitute for this one.", ["PRODUCT"], "list.product_reference"),
  template("15", "shopify--discovery--product_recommendation.related_products_display", "Related products setting",
    "Choose whether manual recommendations replace or precede automatic ones.", ["PRODUCT"], text,
    [{ name: "choices", value: JSON.stringify(["only manual", "ahead"]) }]),
  template("16", "shopify--discovery--product_search_boost.queries", "Search product boosts", "Search phrases that should bring this product forward.", ["PRODUCT"], "list.single_line_text_field"),
  template("17", "shopify--discovery--product_recommendation.complementary_products", "Complementary products", "Other items that go with this product.", ["PRODUCT"], "list.product_reference"),
  template("19", "facts.birth_date", "Birth date", "The customer's date of birth.", ["CUSTOMER"], "date"),
  template("20", "import_information.trade_item_description", "Trade item description", "How to describe this item to customs authorities.", products, "multi_line_text_field"),
  template("21", "import_information.product_transport_declaration", "Product transport declaration", "Declarations for carrying this item in transit.", products, "list.single_line_text_field"),
  template("22", "shopify--facts.mpn", "MPN", "The manufacturer's part number in letters and digits.", products, text, [pattern("^[A-Za-z0-9]+$")]),
  template("27", "shopify.external_url", "External URL", "The page for this variant on an external storefront.", ["PRODUCTVARIANT"], "url"),
  template("28", "shopify.unavailable_reason", "Unavailable reason", "Why this product cannot currently be purchased.", ["PRODUCT"], text),
];

export function standardTemplate(id: string) {
  return STANDARD_METAFIELD_TEMPLATES.find(t => t.id === id);
}

export function standardTemplateByKey(namespace: string, key: string) {
  return STANDARD_METAFIELD_TEMPLATES.find(t => t.namespace === namespace && t.key === key);
}
