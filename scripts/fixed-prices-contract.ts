export const fixedPriceFields = {
  Mutation: ["priceListFixedPricesAdd", "priceListFixedPricesDelete", "priceListFixedPricesUpdate"],
  PriceListFixedPricesAddPayload: ["prices", "userErrors"],
  PriceListFixedPricesDeletePayload: ["deletedFixedPriceVariantIds", "userErrors"],
  PriceListFixedPricesUpdatePayload: ["priceList", "pricesAdded", "deletedFixedPriceVariantIds", "userErrors"],
  PriceListPriceUserError: ["code", "field", "message"],
} as const;
