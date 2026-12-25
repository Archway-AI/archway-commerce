// The Storefront API's @inContext(language:) overlay. A request without a language reads nothing here: every field answers its source value at
// once. A request in the shop's default language (its primary market's, the language the source is written in, which Hydrogen names on every
// query) reads nothing either once this process knows that language. Otherwise the translations of every resource the request touches in one turn of the event loop are read in one statement, the
// shopper's market's own rows winning over the locale-wide ones; a field with no translation answers its source.
import type { Ctx } from "../context.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { marketOfCountry, readMarkets } from "../markets/store.ts";
import type { Market } from "../markets/store.ts";
import { canonicalLocale, primaryLocale, readOverlay } from "./store.ts";
import type { TranslatableResourceType } from "./store.ts";

type Lookup = (type: TranslatableResourceType, id: string) => Promise<ReadonlyMap<string, string> | undefined>;

const lookups = new WeakMap<Ctx, Promise<Lookup | null>>();

/**
 * Each shop's default locale, kept 30 seconds in this process (the life of a cached Storefront answer). A change of the primary market's default
 * language reaches the overlay within that time.
 * Keyed by orgId: once warm, a request in the default language makes no extra query; a request without a language never reads this map.
 */
const PRIMARY_TTL_MS = 30_000;
const primaryLocales = new Map<string, { locale: string; expires: number }>();

/** What translates this request: null when its language is not a tag or is the shop's default language. */
function lookupOf(ctx: Ctx): Promise<Lookup | null> {
  let found = lookups.get(ctx);
  if (!found) {
    found = (async () => {
      const locale = canonicalLocale(ctx.language);
      if (!locale) return null;
      const known = primaryLocales.get(ctx.orgId);
      let markets: Market[] | undefined;
      let primary = known && known.expires > performance.now() ? known.locale : undefined;
      if (primary === undefined) {
        markets = await readMarkets(ctx.db, ctx.orgId);
        primary = primaryLocale(markets);
        primaryLocales.set(ctx.orgId, { locale: primary, expires: performance.now() + PRIMARY_TTL_MS });
      }
      if (locale === primary) return null;
      const market = await marketOfCountry(ctx.db, ctx.orgId, ctx.country, markets);
      const batch = tickBatch<ReadonlyMap<string, string>>((keys) => readOverlay(ctx.db, ctx.orgId, locale, market?.id ?? null, keys));
      return (type, id) => batch(`${type}:${id}`);
    })();
    lookups.set(ctx, found);
  }
  return found;
}

async function translated(ctx: Ctx, type: TranslatableResourceType, id: string, key: string): Promise<string | undefined> {
  const lookup = await lookupOf(ctx);
  return lookup ? (await lookup(type, id))?.get(key) : undefined;
}

/**
 * The translated value of a field, or `source` when there is none. Without a language it answers `source` synchronously, so the default hot path
 * adds no promise and no query.
 */
export function text<T extends string | null>(ctx: Ctx, type: TranslatableResourceType, id: string, key: string, source: T): T | string | Promise<T | string> {
  if (!ctx.language) return source;
  return translated(ctx, type, id, key).then((v) => v ?? source);
}

/**
 * A field derived from a translatable one (plain text from HTML, sanitized HTML): `render` gets the translated value, or undefined when there is
 * none. Without a language it runs at once with undefined, so the resolver stays synchronous.
 */
export function derive<T>(ctx: Ctx, type: TranslatableResourceType, id: string, key: string, render: (translated: string | undefined) => T): T | Promise<T> {
  if (!ctx.language) return render(undefined);
  return translated(ctx, type, id, key).then(render);
}
