export const marketFields = {
  QueryRoot: ["market", "markets", "marketsResolvedValues"],
  Mutation: ["marketCreate", "marketUpdate", "marketDelete"],
  Market: ["id", "name", "handle", "createdAt", "status", "type", "conditions", "currencySettings", "priceInclusions"],
  MarketConditions: ["conditionTypes", "regionsCondition"],
  MarketRegion: ["id", "name"],
  MarketRegionCountry: ["id", "name", "code"],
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
