export const fixedPriceFields = {
  Mutation: ["priceListFixedPricesAdd", "priceListFixedPricesDelete", "priceListFixedPricesUpdate", "priceListFixedPricesByProductUpdate"],
  PriceListFixedPricesAddPayload: ["prices", "userErrors"],
  PriceListFixedPricesDeletePayload: ["deletedFixedPriceVariantIds", "userErrors"],
  PriceListFixedPricesUpdatePayload: ["priceList", "pricesAdded", "deletedFixedPriceVariantIds", "userErrors"],
  PriceListFixedPricesByProductUpdatePayload: ["priceList", "pricesToAddProducts", "pricesToDeleteProducts", "userErrors"],
  PriceListFixedPricesByProductBulkUpdateUserError: ["code", "field", "message"],
  PriceListPriceUserError: ["code", "field", "message"],
} as const;
