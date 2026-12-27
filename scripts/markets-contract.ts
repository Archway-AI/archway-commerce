export const marketFields = {
  QueryRoot: ["market", "markets", "marketsResolvedValues", "webPresences", "marketRelationships", "marketRelationshipsStatus", "availableBackupRegions", "backupRegion"],
  Mutation: ["marketCreate", "marketUpdate", "marketDelete", "backupRegionUpdate"],
  Market: ["id", "name", "handle", "createdAt", "status", "type", "conditions", "currencySettings", "priceInclusions", "webPresences", "metafield", "metafields",
    "childMarkets", "parentMarkets", "childMarketsCount", "parentMarketsCount"],
  MarketConditions: ["conditionTypes", "regionsCondition"],
  MarketRegion: ["id", "name", "createdAt"],
  MarketRegionCountry: ["id", "name", "code", "currency", "createdAt"],
  MarketWebPresence: ["id", "createdAt", "defaultLocale", "alternateLocales", "markets", "domain", "rootUrls", "subfolderSuffix"],
  CurrencySetting: ["createdAt", "enabled", "currencyCode", "currencyName", "manualRate", "rateUpdatedAt"],
  MarketPriceInclusions: ["inclusiveTaxPricingStrategy", "inclusiveDutiesPricingStrategy", "adaptivePricingEnabled"],
  MarketsResolvedValues: ["currencyCode", "priceInclusivity", "catalogs", "webPresences"],
  ResolvedPriceInclusivity: ["taxesIncluded", "dutiesIncluded"],
} as const;

export const marketInputs: Record<string, readonly string[]> = {
  MarketCreateInput: ["name", "handle", "status", "currencySettings", "conditions", "priceInclusions"],
  MarketUpdateInput: ["name", "handle", "status", "currencySettings", "conditions", "priceInclusions"],
  MarketConditionsInput: ["regionsCondition"],
  MarketConditionsRegionInput: ["countryCode"],
  MarketConditionsRegionsInput: ["regions", "applicationLevel"],
  MarketPriceInclusionsInput: ["taxPricingStrategy"],
};
