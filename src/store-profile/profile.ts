// store-profile.json: a shop's settings as one versioned file, applied through the shop's own admin API and exported from it.
// Pure: parseStoreProfile checks a file, planProfile compares it with what the shop has now (a ShopSnapshot of the admin API's reads) and lists only
// the writes the shop needs, and exportProfile writes a file from a snapshot. A plan never deletes: a zone, rate, market, policy or rate the file
// does not name is left as it is. Every write still goes through the governed endpoint, which checks its input again. src/store-profile/apply.ts
// runs a plan against the API; scripts/store-profile.ts is the command line.
import { UserError, WriteError } from "../admin/input.ts";
import { parseCheckoutBlocks, type CheckoutBlock } from "../checkout/blocks.ts";
import { shopDetailsInput, type Address } from "../shop/details.ts";
import { CHECKOUT_SPECS, checkoutDefaults, checkoutSettingsInput, type CheckoutSettings } from "../shop/preferences.ts";
import { DEFAULT_THEME, parseTheme } from "../checkout/theme.ts";
import type { CheckoutTheme } from "../checkout/theme.ts";
import { isNotificationHandle } from "../notifications/catalogue.ts";
import { COPY_FIELDS, parseCopyField } from "../notifications/copy.ts";
import type { NotificationCopy } from "../notifications/copy.ts";

export const STORE_PROFILE_VERSION = 1;

export class ProfileError extends Error {}

type Json = Record<string, unknown>;
const SHOP_FIELDS = ["name", "email", "contactEmail", "ianaTimezone", "unitSystem", "weightUnit"] as const;
const BRAND_FIELDS = ["slogan", "shortDescription", "logoUrl", "squareLogoUrl", "coverUrl"] as const;
const RATE_FIELDS = ["kind", "amountMinor", "minWeightGrams", "maxWeightGrams", "minSubtotalMinor", "maxSubtotalMinor", "freeOverMinor", "active"] as const;
const MINOR_FIELDS = new Set(["amountMinor", "minSubtotalMinor", "maxSubtotalMinor", "freeOverMinor"]);

type ShopFields = Partial<Record<(typeof SHOP_FIELDS)[number], string | null>> & { address?: Address | null };
type BrandFields = Partial<Record<(typeof BRAND_FIELDS)[number], string | null>>;
export type ProfileRate = { name: string } & Partial<Record<(typeof RATE_FIELDS)[number], string | number | boolean | null>>;
export type ProfileZone = { name: string; countries: string[]; regions?: string[]; active?: boolean; rates: ProfileRate[] };
export type ProfileMarket = { handle: string; name: string; regions: string[]; baseCurrency: string; roundingEnabled?: boolean; enabled?: boolean };
export type ProfileNotification = { enabled?: boolean; subject?: string } & Partial<NotificationCopy>;

export type StoreProfile = {
  version: 1;
  profileId?: string;
  description?: string;
  shop?: ShopFields;
  brand?: BrandFields;
  /** The whole checkout theme: a token the file leaves out is the default. */
  checkoutTheme?: Json;
  checkoutSettings?: Partial<Omit<CheckoutSettings, "version">>;
  checkoutBlocks?: CheckoutBlock[];
  policies?: { type: string; body: string }[];
  notifications?: Record<string, ProfileNotification>;
  shippingRates?: { currencyCode?: string; zones: ProfileZone[] };
  markets?: ProfileMarket[];
  exchangeRates?: { quoteCurrency: string; rate: string }[];
};

/** What the shop has now, from the admin API's reads (apply.ts snapshot). */
export type ShopSnapshot = {
  shop: Record<(typeof SHOP_FIELDS)[number], string | null> & { address?: Address | null; currencyCode?: string; version?: number; brand: Record<(typeof BRAND_FIELDS)[number], string | null> };
  checkoutTheme: { theme: CheckoutTheme | null; version: number };
  checkoutSettings: CheckoutSettings;
  checkoutBlocks: { blocks: CheckoutBlock[]; version: number };
  policies: { type: string; body: string }[];
  notifications: { handle: string; enabled: boolean; canDisable: boolean; subject: string; defaultSubject: string; copy: NotificationCopy; version: number }[];
  shipping: { zones: ({ id: string; version: number; name: string; countries: string[]; regions: string[]; active: boolean; rates: ({ id: string; version: number; name: string } & Record<(typeof RATE_FIELDS)[number], unknown>)[] })[] };
  markets: { uuid: string; version: number; handle: string; name: string; enabled: boolean; regions: { countryCode: string }[]; currencySettings: { baseCurrency: string; roundingEnabled?: boolean } }[];
  exchangeRates: { quoteCurrency: string; rate: string }[];
};

/**
 * One write: an admin API request. Every value in its path is URL-encoded. A rate of a zone the plan creates earlier has the path
 * /shipping/zones/{zone}/rates and names the zone in `zone`; apply.ts fills in the new zone's id.
 */
export type ProfileStep = { method: "POST" | "PUT" | "PATCH"; path: string; body: Json; zone?: string };
const seg = encodeURIComponent;

const fail = (path: string, message: string): never => {
  throw new ProfileError(`${path}: ${message}`);
};
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
function obj(v: unknown, path: string, allowed: readonly string[]): Json {
  if (!isObj(v)) return fail(path, "must be an object");
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${path}.${key}`, "is not a field of store-profile version 1");
  return v;
}
function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) return fail(path, "must be a list");
  return v;
}
const str = (v: unknown, path: string): string => (typeof v === "string" && v.trim() ? v : fail(path, "must be text"));
const strOrNull = (v: unknown, path: string): string | null => (v === null ? null : str(v, path));
const bool = (v: unknown, path: string): boolean => (typeof v === "boolean" ? v : fail(path, "must be true or false"));
const codes = (v: unknown, path: string): string[] => arr(v, path).map((c, i) => str(c, `${path}[${i}]`).toUpperCase());

export function parseStoreProfile(raw: unknown): StoreProfile {
  const top = obj(raw, "profile", ["$schema", "version", "profileId", "description", "shop", "brand", "checkoutTheme", "checkoutSettings", "checkoutBlocks", "policies", "notifications", "shippingRates", "markets", "exchangeRates"]);
  if (top.version !== STORE_PROFILE_VERSION) fail("version", `must be ${STORE_PROFILE_VERSION}`);
  const out: StoreProfile = { version: 1 };
  if (top.profileId !== undefined) out.profileId = str(top.profileId, "profileId");
  if (top.description !== undefined) out.description = str(top.description, "description");
  if (top.shop !== undefined) {
    const { address, ...shop } = obj(top.shop, "shop", [...SHOP_FIELDS, "address"]);
    out.shop = Object.fromEntries(Object.entries(shop).map(([k, v]) => [k, k === "name" ? str(v, `shop.${k}`) : strOrNull(v, `shop.${k}`)]));
    if (address !== undefined) {
      try {
        out.shop.address = shopDetailsInput({ address }).address;
      } catch (error) {
        if (error instanceof WriteError) fail("shop.address", error.message);
        throw error;
      }
    }
  }
  if (top.brand !== undefined) {
    const brand = obj(top.brand, "brand", BRAND_FIELDS);
    out.brand = Object.fromEntries(Object.entries(brand).map(([k, v]) => [k, strOrNull(v, `brand.${k}`)]));
  }
  if (top.checkoutTheme !== undefined) {
    try {
      parseTheme(top.checkoutTheme);
    } catch (error) {
      if (error instanceof UserError) fail(`checkoutTheme${error.field?.length ? `.${error.field.join(".")}` : ""}`, error.message);
      throw error;
    }
    out.checkoutTheme = top.checkoutTheme as Json;
  }
  if (top.checkoutSettings !== undefined) {
    const settings = obj(top.checkoutSettings, "checkoutSettings", Object.keys(CHECKOUT_SPECS));
    try {
      out.checkoutSettings = checkoutSettingsInput(settings).patch;
    } catch (error) {
      if (error instanceof WriteError) fail("checkoutSettings", error.message);
      throw error;
    }
  }
  if (top.checkoutBlocks !== undefined) {
    try {
      out.checkoutBlocks = parseCheckoutBlocks(top.checkoutBlocks);
    } catch (error) {
      if (error instanceof WriteError) fail("checkoutBlocks", error.message);
      throw error;
    }
  }
  if (top.policies !== undefined) {
    out.policies = arr(top.policies, "policies").map((p, i) => {
      const policy = obj(p, `policies[${i}]`, ["type", "body"]);
      return { type: str(policy.type, `policies[${i}].type`), body: str(policy.body, `policies[${i}].body`) };
    });
  }
  if (top.notifications !== undefined) {
    const all = obj(top.notifications, "notifications", Object.keys(top.notifications as Json));
    out.notifications = {};
    for (const [handle, value] of Object.entries(all)) {
      const path = `notifications.${handle}`;
      if (!isNotificationHandle(handle)) fail(path, "is not a notification");
      const n = obj(value, path, ["enabled", "subject", ...COPY_FIELDS]);
      const parsed: ProfileNotification = {};
      if (n.enabled !== undefined) parsed.enabled = bool(n.enabled, `${path}.enabled`);
      if (n.subject !== undefined) parsed.subject = str(n.subject, `${path}.subject`);
      for (const field of COPY_FIELDS) {
        if (n[field] === undefined) continue;
        try {
          parsed[field] = parseCopyField(field, n[field]);
        } catch (error) {
          fail(`${path}.${field}`, (error as Error).message);
        }
      }
      out.notifications[handle] = parsed;
    }
  }
  if (top.shippingRates !== undefined) {
    const shipping = obj(top.shippingRates, "shippingRates", ["zones", "currencyCode"]);
    const currencyCode = shipping.currencyCode;
    if (currencyCode !== undefined && !/^[A-Z]{3}$/.test(str(currencyCode, "shippingRates.currencyCode"))) fail("shippingRates.currencyCode", "must be a three-letter currency");
    out.shippingRates = {
      ...(typeof currencyCode === "string" ? { currencyCode } : {}),
      zones: arr(shipping.zones, "shippingRates.zones").map((z, i) => {
        const path = `shippingRates.zones[${i}]`;
        const zone = obj(z, path, ["name", "countries", "regions", "active", "rates"]);
        return {
          name: str(zone.name, `${path}.name`),
          countries: codes(zone.countries, `${path}.countries`),
          ...(zone.regions !== undefined ? { regions: codes(zone.regions, `${path}.regions`) } : {}),
          ...(zone.active !== undefined ? { active: bool(zone.active, `${path}.active`) } : {}),
          rates: arr(zone.rates ?? [], `${path}.rates`).map((r, j) => {
            const rpath = `${path}.rates[${j}]`;
            const rate = obj(r, rpath, ["name", ...RATE_FIELDS]);
            const parsed: ProfileRate = { name: str(rate.name, `${rpath}.name`) };
            for (const field of RATE_FIELDS) {
              const v = rate[field];
              if (v === undefined) continue;
              if (MINOR_FIELDS.has(field) && v !== null && (typeof v !== "string" || !/^\d+$/.test(v))) fail(`${rpath}.${field}`, "must be a whole number of minor units, as text");
              parsed[field] = v as ProfileRate[typeof field];
            }
            return parsed;
          }),
        };
      }),
    };
  }
  if (top.markets !== undefined) {
    out.markets = arr(top.markets, "markets").map((m, i) => {
      const path = `markets[${i}]`;
      const market = obj(m, path, ["handle", "name", "regions", "baseCurrency", "roundingEnabled", "enabled"]);
      return {
        handle: str(market.handle, `${path}.handle`),
        name: str(market.name, `${path}.name`),
        regions: codes(market.regions, `${path}.regions`),
        baseCurrency: str(market.baseCurrency, `${path}.baseCurrency`).toUpperCase(),
        ...(market.roundingEnabled !== undefined ? { roundingEnabled: bool(market.roundingEnabled, `${path}.roundingEnabled`) } : {}),
        ...(market.enabled !== undefined ? { enabled: bool(market.enabled, `${path}.enabled`) } : {}),
      };
    });
  }
  if (top.exchangeRates !== undefined) {
    out.exchangeRates = arr(top.exchangeRates, "exchangeRates").map((r, i) => {
      const rate = obj(r, `exchangeRates[${i}]`, ["quoteCurrency", "rate"]);
      const value = str(rate.rate, `exchangeRates[${i}].rate`);
      if (!/^\d+(\.\d+)?$/.test(value)) fail(`exchangeRates[${i}].rate`, "must be a decimal number, as text");
      return { quoteCurrency: str(rate.quoteCurrency, `exchangeRates[${i}].quoteCurrency`).toUpperCase(), rate: value };
    });
  }
  return out;
}

/** JSON with each object's keys sorted, so two values compare equal whatever order their keys came in. */
const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v ?? null);
const same = (a: unknown, b: unknown): boolean => canon(a) === canon(b);
/** A decimal written as text, without the zeros that do not change it: "1.3500" and "1.35" are the same rate. Text only, no arithmetic. */
const decimalText = (v: string): string => (v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v).replace(/^0+(?=\d)/, "");
const changed = <T extends Json>(want: T, have: Json): Partial<T> =>
  Object.fromEntries(Object.entries(want).filter(([k, v]) => !same(v, have[k]))) as Partial<T>;

export function planProfile(current: ShopSnapshot, profile: StoreProfile): ProfileStep[] {
  const steps: ProfileStep[] = [];
  if (profile.shop) {
    const body = changed(profile.shop, current.shop);
    if (Object.keys(body).length) steps.push({ method: "PATCH", path: "/shop", body: current.shop.version === undefined ? body : { ...body, expectedVersion: current.shop.version } });
  }
  if (profile.brand) {
    // PUT /brand sets every field, so the request carries the fields the file leaves out as the shop has them.
    const want = { ...current.shop.brand, ...profile.brand };
    if (!same(want, current.shop.brand)) steps.push({ method: "PUT", path: "/brand", body: want });
  }
  if (profile.checkoutTheme) {
    if (!same(parseTheme(profile.checkoutTheme), current.checkoutTheme.theme ?? DEFAULT_THEME)) {
      steps.push({ method: "PUT", path: "/checkout-theme", body: { ...profile.checkoutTheme, expectedVersion: current.checkoutTheme.version } });
    }
  }
  if (profile.checkoutSettings) {
    const body = changed(profile.checkoutSettings, current.checkoutSettings);
    if (Object.keys(body).length) steps.push({ method: "PATCH", path: "/checkout-settings", body: { ...body, expectedVersion: current.checkoutSettings.version } });
  }
  if (profile.checkoutBlocks) {
    // PUT replaces the complete list. Keep every placement the file does not mention.
    const have = parseCheckoutBlocks(current.checkoutBlocks.blocks);
    const byId = new Map(have.map((block) => [block.id, block]));
    for (const block of profile.checkoutBlocks) byId.set(block.id, block);
    const blocks = parseCheckoutBlocks([...byId.values()]);
    if (!same(blocks, have)) steps.push({ method: "PUT", path: "/checkout-blocks", body: { blocks, expectedVersion: current.checkoutBlocks.version } });
  }
  for (const policy of profile.policies ?? []) {
    if (current.policies.find((p) => p.type === policy.type)?.body !== policy.body) steps.push({ method: "PUT", path: "/policies", body: { ...policy } });
  }
  for (const [handle, want] of Object.entries(profile.notifications ?? {})) {
    const have = current.notifications.find((n) => n.handle === handle);
    if (!have) continue;
    const body = changed(want, { enabled: have.enabled, subject: have.subject, ...have.copy });
    // Each PATCH makes a new version, so a notification that already matches gets no request at all.
    if (Object.keys(body).length) steps.push({ method: "PATCH", path: `/notifications/${seg(handle)}`, body: { ...body, expectedVersion: have.version } });
  }
  if (profile.shippingRates?.currencyCode && profile.shippingRates.currencyCode !== current.shop.currencyCode) {
    fail("shippingRates.currencyCode", "the rate currency must match the shop currency");
  }
  for (const zone of profile.shippingRates?.zones ?? []) {
    const have = current.shipping.zones.find((z) => z.name === zone.name);
    const { rates, ...fields } = zone;
    if (!have) {
      steps.push({ method: "POST", path: "/shipping/zones", body: fields });
      for (const rate of rates) steps.push({ method: "POST", path: "/shipping/zones/{zone}/rates", zone: zone.name, body: { ...rate } });
      continue;
    }
    const zoneBody = changed(fields, have);
    if (Object.keys(zoneBody).length) steps.push({ method: "PATCH", path: `/shipping/zones/${seg(have.id)}`, body: { ...zoneBody, expectedVersion: have.version } });
    for (const rate of rates) {
      const old = have.rates.find((r) => r.name === rate.name);
      if (!old) {
        steps.push({ method: "POST", path: `/shipping/zones/${seg(have.id)}/rates`, body: { ...rate } });
        continue;
      }
      const rateBody = changed(rate, old);
      if (Object.keys(rateBody).length) steps.push({ method: "PATCH", path: `/shipping/rates/${seg(old.id)}`, body: { ...rateBody, expectedVersion: old.version } });
    }
  }
  // Rates before markets: a market in another currency needs the rate to it already stored.
  for (const rate of profile.exchangeRates ?? []) {
    const have = current.exchangeRates.find((r) => r.quoteCurrency === rate.quoteCurrency);
    if (!have || decimalText(have.rate) !== decimalText(rate.rate)) steps.push({ method: "PUT", path: "/exchange-rates", body: { ...rate } });
  }
  for (const market of profile.markets ?? []) {
    const currencySettings = { baseCurrency: market.baseCurrency, ...(market.roundingEnabled !== undefined ? { roundingEnabled: market.roundingEnabled } : {}) };
    const want = { name: market.name, handle: market.handle, regions: market.regions.map((countryCode) => ({ countryCode })), currencySettings, ...(market.enabled !== undefined ? { enabled: market.enabled } : {}) };
    const have = current.markets.find((m) => m.handle === market.handle);
    if (!have) {
      steps.push({ method: "POST", path: "/markets", body: want });
      continue;
    }
    const body = changed(want, { ...have, currencySettings: market.roundingEnabled === undefined ? { baseCurrency: have.currencySettings.baseCurrency } : have.currencySettings });
    if (Object.keys(body).length) steps.push({ method: "PATCH", path: `/markets/${seg(have.uuid)}`, body: { ...body, expectedVersion: have.version } });
  }
  return steps;
}

/** The file that describes the shop as it is. It holds settings only: no keys, tokens or customer data. */
export function exportProfile(current: ShopSnapshot): StoreProfile & { $schema: string } {
  const out: StoreProfile & { $schema: string } = { $schema: "store-profile/v1", version: 1 };
  out.shop = Object.fromEntries(SHOP_FIELDS.map((k) => [k, current.shop[k]]));
  // Older /shop/details addresses may include personal names and fields /shop cannot set.
  if (current.shop.address) {
    try {
      out.shop.address = shopDetailsInput({ address: current.shop.address }).address;
    } catch (error) {
      if (!(error instanceof WriteError)) throw error;
    }
  }
  out.brand = { ...current.shop.brand };
  const theme = current.checkoutTheme.theme;
  if (theme && !same(theme, DEFAULT_THEME)) out.checkoutTheme = Object.fromEntries(Object.entries(theme).filter(([, v]) => v !== null));
  const { version, ...preferences } = current.checkoutSettings;
  const settings = changed(preferences, checkoutDefaults);
  if (Object.keys(settings).length) out.checkoutSettings = settings;
  if (current.checkoutBlocks.blocks.length) out.checkoutBlocks = current.checkoutBlocks.blocks;
  if (current.policies.length) out.policies = current.policies.map((p) => ({ type: p.type, body: p.body }));
  const notifications: Record<string, ProfileNotification> = {};
  for (const n of current.notifications) {
    const entry: ProfileNotification = {};
    if (n.canDisable && !n.enabled) entry.enabled = false;
    if (n.subject !== n.defaultSubject) entry.subject = n.subject;
    for (const field of COPY_FIELDS) if (n.copy[field] !== null) entry[field] = n.copy[field];
    if (Object.keys(entry).length) notifications[n.handle] = entry;
  }
  if (Object.keys(notifications).length) out.notifications = notifications;
  if (current.shipping.zones.length) {
    out.shippingRates = {
      ...(current.shop.currencyCode ? { currencyCode: current.shop.currencyCode } : {}),
      zones: current.shipping.zones.map((z) => ({
        name: z.name, countries: z.countries, regions: z.regions, active: z.active,
        rates: z.rates.map((r) => ({ name: r.name, ...Object.fromEntries(RATE_FIELDS.map((f) => [f, r[f] as ProfileRate[typeof f]])) })),
      })),
    };
  }
  if (current.markets.length) {
    out.markets = current.markets.map((m) => ({ handle: m.handle, name: m.name, regions: m.regions.map((r) => r.countryCode), baseCurrency: m.currencySettings.baseCurrency, ...(m.currencySettings.roundingEnabled !== undefined ? { roundingEnabled: m.currencySettings.roundingEnabled } : {}), enabled: m.enabled }));
  }
  if (current.exchangeRates.length) out.exchangeRates = current.exchangeRates.map((r) => ({ quoteCurrency: r.quoteCurrency, rate: r.rate }));
  return out;
}
