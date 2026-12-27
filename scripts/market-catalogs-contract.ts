const catalogFields = ["createdAt", "id", "priceList", "status"] as const;

export const marketCatalogFields = {
  QueryRoot: ["catalog", "catalogs", "catalogsCount", "priceList", "priceLists"],
  Market: ["catalogs", "catalogsCount"],
  Catalog: catalogFields,
  MarketCatalog: [...catalogFields, "markets", "marketsCount"],
  PriceList: ["catalog", "createdAt", "currency", "fixedPricesCount", "id", "name", "parent", "prices", "quantityRules"],
  PriceListParent: ["adjustment", "settings"],
  PriceListAdjustment: ["type", "value"],
  PriceListAdjustmentSettings: ["compareAtMode"],
  PriceListPrice: ["compareAtPrice", "originType", "price", "quantityPriceBreaks", "variant"],
} as const;
