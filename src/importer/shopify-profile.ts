// This is a read-only translation. Only store-profile/v1 fields go into the file. Review material stays beside it.
import { SHOPIFY_IMAGE_ORIGIN } from "../catalog/shopify-images.ts";
import { sanitizeRichText, WriteError } from "../admin/input.ts";
import { contrast, DEFAULT_THEME, hexColor, inkOn, parseLogoUrl, type Hex } from "../checkout/theme.ts";
import { policyInput } from "../content/blog.ts";
import { parseMarketInput } from "../markets/admin.ts";
import { shopDetailsInput } from "../shop/details.ts";
import { parseStoreProfile, planProfile, type ProfileMarket, type ShopSnapshot, type StoreProfile } from "../store-profile/profile.ts";
import { ShopifyReadError, type ShopifySource } from "./shopify-api.ts";
import { SHOPIFY_HANDOFF } from "./run.ts";
import { DELIVERY, shippingProfiles, shippingZones, type Delivery, type Page } from "./shopify-shipping.ts";

const SHOP = `query ProfileShop {
  shop { name currencyCode ianaTimezone unitSystem weightUnit taxesIncluded }
}`;
const CONTACT = `query ProfileContact {
  shop { contactEmail email shopAddress { address1 address2 city company countryCodeV2 phone provinceCode zip } }
}`;
const POLICIES = `query ProfilePolicies { shop { shopPolicies { type title body url } } }`;
const BRAND = `query ProfileBrand { shop { brand {
  slogan shortDescription logo { image { url } } squareLogo { image { url } } coverImage { image { url } }
  colors { primary { background foreground } secondary { background foreground } }
} } }`;
const MARKETS = `query ProfileMarkets($cursor: String) {
  markets(first: 10, after: $cursor) {
    nodes { handle name status type currencySettings { baseCurrency { currencyCode } roundingEnabled localCurrencies }
      conditions { regionsCondition { regions(first: 50) { nodes { ... on MarketRegionCountry { code } } pageInfo { hasNextPage } } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
const DEFINITIONS = `query ProfileDefinitions($cursor: String, $ownerType: MetafieldOwnerType!) {
  metafieldDefinitions(first: 100, after: $cursor, ownerType: $ownerType) {
    nodes { namespace key type { name } } pageInfo { hasNextPage endCursor }
  }
}`;
const SEGMENTS = `query ProfileSegments($cursor: String) {
  segments(first: 100, after: $cursor) { nodes { name } pageInfo { hasNextPage endCursor } }
}`;
const WEBHOOKS = `query ProfileWebhooks($cursor: String) {
  webhookSubscriptions(first: 100, after: $cursor) { nodes { topic format } pageInfo { hasNextPage endCursor } }
}`;

type Shop = { name: string; currencyCode: string; ianaTimezone: string; unitSystem: string; weightUnit: string; taxesIncluded: boolean };
type Contact = { contactEmail: string | null; email: string; shopAddress: Record<string, string | null> };
type Policy = { type: string; body: string };
type Market = {
  name: string; handle: string; status: string; type: string;
  currencySettings?: { baseCurrency: { currencyCode: string }; roundingEnabled: boolean; localCurrencies: boolean } | null;
  conditions?: { regionsCondition?: { regions: Page<{ code?: string }> } | null } | null;
};
type Definition = { namespace: string; key: string; type: { name: string } };
type Asset = { image?: { url: string } | null } | null;
type Color = { background: string | null; foreground: string | null };
type Brand = {
  slogan?: string; shortDescription?: string; logo?: Asset; squareLogo?: Asset; coverImage?: Asset;
  colors?: { primary: Color[]; secondary: Color[] };
};

// Optional scopes are independent. A denied section is omitted, never mapped to a clearing write.
async function optional<T>(skipped: Set<string>, section: string, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ShopifyReadError && error.accessDenied)) throw error;
    skipped.add(`${section} unavailable`);
  }
}

async function pages<T>(source: ShopifySource, document: string, field: string, skipped: Set<string>, ownerType?: string): Promise<T[]> {
  const section = ownerType ? `${field} (${ownerType})` : field;
  const result = await optional(skipped, section, async () => {
    const rows: T[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 25; i++) {
      const response: Record<string, Page<T>> = await source.query(document, { cursor, ...(ownerType ? { ownerType } : {}) });
      const page: Page<T> = response[field];
      rows.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return rows;
      const next: string | null | undefined = page.pageInfo.endCursor;
      if (!next || next === cursor) throw new ShopifyReadError("Shopify settings pagination did not advance");
      cursor = next;
    }
    skipped.add(`${section} exceeds the preview limit`);
    return [];
  });
  return result ?? [];
}

function validated<T>(skipped: Set<string>, section: string, parse: () => T) {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    skipped.add(`${section} needs review`);
  }
}

function shopProfile(shop: Shop, contact: Contact | undefined, skipped: Set<string>) {
  const { name, ianaTimezone, unitSystem, weightUnit } = shop;
  const fields = shopDetailsInput({ name, ianaTimezone, unitSystem, weightUnit });
  if (!contact) return fields;
  for (const key of ["email", "contactEmail"] as const) {
    if (contact[key]) Object.assign(fields, validated(skipped, key, () => shopDetailsInput({ [key]: contact[key] })));
  }
  const { address1, address2, city, company, countryCodeV2, phone, provinceCode, zip } = contact.shopAddress;
  const parts = { address1, address2, city, company, countryCode: countryCodeV2, phone, provinceCode, zip };
  const address = Object.fromEntries(Object.entries(parts).filter(([, v]) => v?.trim()));
  if (Object.keys(address).length) Object.assign(fields, validated(skipped, "Shop address", () => shopDetailsInput({ address })));
  return fields;
}

function mappedPolicies(policies: Policy[], skipped: Set<string>) {
  const out: Policy[] = [];
  for (const { type, body } of policies) {
    if (!body?.trim()) continue;
    // A policy can contain an expiring or signed link. Never copy a credential-bearing URL to the draft.
    if (/https?:\/\/[^\s"'<>]*[?@]|(?:token|secret|password|signature)\s*=/i.test(body)) {
      skipped.add("Policy links need review");
      continue;
    }
    const result = validated(skipped, "Policy", () => policyInput({ type, body: sanitizeRichText(body, "page", "body") }));
    if (result?.bodyHtml.trim()) out.push({ type: result.type, body: result.bodyHtml });
  }
  return out;
}

function mapBrand(profile: StoreProfile, brand: Brand, skipped: Set<string>) {
  const assets: NonNullable<StoreProfile["brand"]> = {};
  if (brand.slogan?.trim() && brand.slogan.length <= 255) assets.slogan = brand.slogan.trim();
  if (brand.shortDescription?.trim() && brand.shortDescription.length <= 1000) assets.shortDescription = brand.shortDescription.trim();
  for (const [key, asset] of [["logoUrl", brand.logo], ["squareLogoUrl", brand.squareLogo], ["coverUrl", brand.coverImage]] as const) {
    if (!asset?.image?.url) continue;
    const url = validated(skipped, "Brand image", () => parseLogoUrl(asset.image!.url));
    if (!url || new URL(url).origin !== SHOPIFY_IMAGE_ORIGIN) {
      skipped.add("Unknown brand image host needs review");
      continue;
    }
    assets[key] = url.split(/[?#]/)[0];
  }
  if (Object.keys(assets).length) profile.brand = assets;
  if (assets.logoUrl) skipped.add("Copy the logo to a verified checkout host before adding it to the theme");

  const color = (value?: string | null) => value && validated(skipped, "Brand color", () => hexColor("color", value));
  const primary = brand.colors?.primary[0];
  const accent = color(primary?.background);
  const secondary = color(brand.colors?.secondary[0]?.background);
  if (!accent && !secondary) return;
  const theme: Record<string, Hex> = {};
  if (accent) {
    if (contrast(accent, inkOn(accent)) >= 4.5) theme.accentColor = accent;
    else skipped.add("Low contrast button color needs review");
    const foreground = color(primary?.foreground);
    theme.headerBackgroundColor = accent;
    theme.headerTextColor = foreground && contrast(foreground, accent) >= 4.5 ? foreground : inkOn(accent);
    if (contrast(theme.headerTextColor, accent) < 4.5) theme.headerTextColor = hexColor("color", "#000000");
    theme.linkColor = contrast(accent, DEFAULT_THEME.backgroundColor) >= 4.5 ? accent : DEFAULT_THEME.linkColor;
  }
  if (secondary && contrast(secondary, inkOn(secondary)) >= 4.5) theme.secondaryButtonColor = secondary;
  if (Object.keys(theme).length) profile.checkoutTheme = theme;
}

function mapMarkets(markets: Market[], skipped: Set<string>) {
  const out: ProfileMarket[] = [];
  for (const market of markets) {
    const { name, handle, status, currencySettings } = market;
    const regions = market.conditions?.regionsCondition?.regions;
    if (market.type !== "REGION" || !regions?.nodes.length || regions.pageInfo.hasNextPage || !currencySettings || regions.nodes.some((n) => !n.code)) {
      skipped.add("Non-regional, inherited or partial markets need review");
      continue;
    }
    if (currencySettings.localCurrencies) skipped.add("Review local currencies and exchange rates for each market");
    const settings = { baseCurrency: currencySettings.baseCurrency.currencyCode, roundingEnabled: currencySettings.roundingEnabled };
    const input = validated(skipped, "Market", () => parseMarketInput({
      name, handle, status, regions: regions.nodes.map(({ code }) => code), currencySettings: settings,
    }, true));
    if (input?.countries) out.push({ name: name.trim(), handle, regions: input.countries, enabled: status === "ACTIVE", ...settings });
  }
  return out;
}

export async function readShopifyStoreProfile(source: ShopifySource) {
  const skipped = new Set<string>();
  const { shop } = await source.query<{ shop: Shop }>(SHOP, {});
  const contact = await optional(skipped, "Shop contact", () => source.query<{ shop: Contact }>(CONTACT, {}));
  const profile: StoreProfile = { version: 1, shop: shopProfile(shop, contact?.shop, skipped) };
  const policies = await optional(skipped, "Policies", () => source.query<{ shop: { shopPolicies: Policy[] } }>(POLICIES, {}));
  const mapped = mappedPolicies(policies?.shop.shopPolicies ?? [], skipped);
  if (mapped.length) profile.policies = mapped;
  const brand = await optional(skipped, "Brand", async () => {
    if (!source.storefront) throw new ShopifyReadError("Storefront unavailable", true);
    return (await source.storefront<{ shop: { brand: Brand | null } }>(BRAND)).shop.brand;
  });
  if (brand) mapBrand(profile, brand, skipped);

  const markets = mapMarkets(await pages<Market>(source, MARKETS, "markets", skipped), skipped);
  if (markets.length) profile.markets = markets;
  const delivery = await pages<Delivery>(source, DELIVERY, "deliveryProfiles", skipped);
  const zones = shippingZones(delivery, shop.currencyCode, skipped, "mapped");
  if (zones.length) profile.shippingRates = { currencyCode: shop.currencyCode, zones };
  // Custom delivery profiles (SHIPPING-S3B1) are proposed for review, beside the general profile's zones: each becomes a shipping profile
  // (POST /shipping-profiles), its products (PUT /shipping-profiles/{id}/products) and its zones with that profileId.
  const customProfiles = shippingProfiles(delivery, shop.currencyCode, skipped).map((p) => ({ ...p, currencyCode: shop.currencyCode, reviewRequired: true as const }));

  // Inventory only. No metafield values, customer lists, segment queries, webhook addresses or provider keys.
  const definitions = [];
  for (const ownerType of ["SHOP", "PRODUCT", "PRODUCTVARIANT", "COLLECTION", "CUSTOMER", "ORDER"]) {
    const entries = await pages<Definition>(source, DEFINITIONS, "metafieldDefinitions", skipped, ownerType);
    for (const { namespace, key, type } of entries) definitions.push({ ownerType, namespace, key, type: type.name });
  }
  const segments = (await pages<{ name: string }>(source, SEGMENTS, "segments", skipped)).map(({ name }) => name);
  const subscriptions = await pages<{ topic: string; format: string }>(source, WEBHOOKS, "webhookSubscriptions", skipped);
  const webhooks = subscriptions.map(({ topic, format }) => ({ topic, format, reviewRequired: true }));
  const review = { currencyCode: shop.currencyCode, taxesIncluded: shop.taxesIncluded, definitions, segments, webhooks, shippingProfiles: customProfiles };
  return { profile: parseStoreProfile(profile), review, skipped: [...skipped], checklist: SHOPIFY_HANDOFF };
}

export async function previewShopifyStoreProfile(source: ShopifySource, target: ShopSnapshot) {
  const draft = await readShopifyStoreProfile(source);
  if (draft.profile.shippingRates && draft.review.currencyCode !== target.shop.currencyCode) {
    delete draft.profile.shippingRates;
    draft.skipped.push("Shipping rate currency differs from the destination shop");
  }
  if (draft.review.shippingProfiles.length && draft.review.currencyCode !== target.shop.currencyCode) {
    draft.review.shippingProfiles = [];
    draft.skipped.push("Shipping profile rate currency differs from the destination shop");
  }
  if (draft.profile.markets) {
    const currencies = new Set([target.shop.currencyCode, ...target.exchangeRates.map((rate) => rate.quoteCurrency)]);
    const supported = draft.profile.markets.filter((market) => currencies.has(market.baseCurrency));
    if (supported.length !== draft.profile.markets.length) {
      draft.skipped.push("Configure destination exchange rates before importing foreign-currency markets");
      draft.profile.markets = supported;
    }
  }
  const plan = planProfile(target, draft.profile).map(({ method, path, body }) => ({
    method, path, fields: Object.keys(body).filter((key) => key !== "expectedVersion"),
  }));
  return { ...draft, plan };
}
