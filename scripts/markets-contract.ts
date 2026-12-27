export const marketFields = {
  QueryRoot: ["market", "markets", "marketsResolvedValues", "webPresences"],
  Mutation: ["marketCreate", "marketUpdate", "marketDelete"],
  Market: ["id", "name", "handle", "createdAt", "status", "type", "conditions", "currencySettings", "priceInclusions", "webPresences", "metafield", "metafields"],
  MarketConditions: ["conditionTypes", "regionsCondition"],
  MarketRegion: ["id", "name"],
  MarketRegionCountry: ["id", "name", "code", "currency"],
  MarketWebPresence: ["id", "createdAt", "defaultLocale", "alternateLocales", "markets"],
  CurrencySetting: ["createdAt", "enabled", "currencyCode", "currencyName", "manualRate", "rateUpdatedAt"],
  MarketPriceInclusions: ["inclusiveTaxPricingStrategy"],
  MarketsResolvedValues: ["currencyCode", "priceInclusivity"],
  ResolvedPriceInclusivity: ["taxesIncluded"],
} as const;

export const marketInputs: Record<string, readonly string[]> = {
  MarketCreateInput: ["name", "handle", "status", "currencySettings", "conditions", "priceInclusions"],
  MarketUpdateInput: ["name", "handle", "status", "currencySettings", "conditions", "priceInclusions"],
  MarketConditionsInput: ["regionsCondition"],
  MarketConditionsRegionInput: ["countryCode"],
  MarketConditionsRegionsInput: ["regions", "applicationLevel"],
  MarketPriceInclusionsInput: ["taxPricingStrategy"],
};
