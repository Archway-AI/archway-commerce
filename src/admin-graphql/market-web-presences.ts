import { canonicalLocale, primaryLocale } from "../translations/store.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, type parseTypedGid } from "./gids.ts";
import { marketRows, readMarketNode } from "./markets.ts";
import { paginate, type Connection, type PageArgs } from "./paging.ts";

type ShopLocale = {
  locale: string;
  name: string;
  primary: boolean;
  published: boolean;
  marketWebPresences: WebPresence[];
};

type WebPresence = {
  __typename: "MarketWebPresence";
  id: string;
  createdAt: string;
  defaultLocale: () => ShopLocale;
  alternateLocales: () => ShopLocale[];
  markets: (args: PageArgs) => Connection<ReturnType<typeof readMarketNode>>;
};

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

// A market owns a single language configuration from creation. A shop locale can
// belong to several configurations and is published if any of them is active.
function presenceIndex(ctx: AdminGraphqlCtx) {
  return once(ctx, "market:presences", async () => {
    const markets = await marketRows(ctx);
    const primary = primaryLocale(markets);
    const locales = new Map<string, ShopLocale>();
    const byMarket = new Map<string, WebPresence>();
    const byId = new Map<string, WebPresence>();
    function localeFor(code: string, enabled: boolean) {
      let locale = locales.get(code);
      if (!locale) {
        locale = { locale: code, name: languageNames.of(code) ?? code, primary: code === primary, published: false, marketWebPresences: [] };
        locales.set(code, locale);
      }
      locale.published ||= enabled;
      return locale;
    }

    localeFor(primary, true);
    for (const row of markets) {
      const code = canonicalLocale(row.defaultLanguage);
      if (!code) throw new Error("Market default language is invalid.");
      const primaryLanguage = localeFor(code, row.enabled);
      const alternates = new Set<ShopLocale>();
      for (const raw of row.languages) {
        const language = canonicalLocale(raw);
        if (language && language !== code) alternates.add(localeFor(language, row.enabled));
      }
      const presence: WebPresence = {
        __typename: "MarketWebPresence",
        id: adminGid("MarketWebPresence", row.legacyId),
        createdAt: row.createdAt.toISOString(),
        defaultLocale: () => primaryLanguage,
        alternateLocales: () => [...alternates],
        markets: args => paginate(`WebPresenceMarket:${row.id}`, [row], r => String(r.legacyId), args,
          r => readMarketNode(ctx, r, r.countries)),
      };
      byMarket.set(row.id, presence);
      byId.set(presence.id, presence);
      primaryLanguage.marketWebPresences.push(presence);
      for (const alternate of alternates) alternate.marketWebPresences.push(presence);
    }
    return { locales, byMarket, byId };
  });
}

export async function shopLocales(ctx: AdminGraphqlCtx, published?: boolean | null) {
  const { locales } = await presenceIndex(ctx);
  return [...locales.values()].filter(locale => !published || locale.published).sort((a, b) => a.locale.localeCompare(b.locale));
}

export async function resolveWebPresence(ctx: AdminGraphqlCtx, key: NonNullable<ReturnType<typeof parseTypedGid>>) {
  const { byMarket, byId } = await presenceIndex(ctx);
  const result = key.kind === "uuid" ? byMarket.get(key.id) : byId.get(adminGid("MarketWebPresence", key.legacyId));
  return result ?? null;
}

export async function webPresences(ctx: AdminGraphqlCtx, args: PageArgs, marketId?: string): Promise<Connection<WebPresence>> {
  const { byMarket } = await presenceIndex(ctx);
  const presence = marketId && byMarket.get(marketId);
  const items = marketId ? (presence ? [presence] : []) : [...byMarket.values()];
  return paginate(marketId ? `MarketWebPresence:${marketId}` : "MarketWebPresence", items, p => p.id, args);
}
