import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { PageInfo } from "../../../../lib/engine-types.ts";
import { LanguagesScreen } from "./languages-screen.tsx";
import type { MarketLanguages } from "./languages-model.ts";

export const metadata: Metadata = { title: "Languages" };
export const dynamic = "force-dynamic";

type Market = {
  uuid: string;
  version: number;
  name: string;
  enabled: boolean;
  primary?: boolean;
  webPresence: { defaultLocale: string; alternateLocales: string[] };
};

/** The table shows every language across the markets, so it reads the markets in pages of 50, up to 250. */
const PAGE = 50;
const MAX_PAGES = 5;

export default async function LanguagesPage() {
  const gate = await settingsSession("Languages");
  if (gate.denied) return gate.denied;
  const markets: MarketLanguages[] = [];
  let cursor: string | null = null;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ first: String(PAGE) });
    if (cursor) query.set("after", cursor);
    const result = await engineOrgFetch<{ markets: Market[]; pageInfo?: PageInfo }>(gate.session, `/markets?${query}`);
    if (!result.ok) return <SettingsFrame title="Languages"><LoadError what="Languages" /></SettingsFrame>;
    for (const m of result.data.markets) {
      markets.push({
        uuid: m.uuid,
        version: m.version,
        name: m.name,
        enabled: m.enabled,
        primary: m.primary === true,
        defaultLocale: m.webPresence.defaultLocale,
        alternateLocales: m.webPresence.alternateLocales,
      });
    }
    cursor = result.data.pageInfo?.nextCursor ?? null;
    if (!cursor) break;
    if (page === MAX_PAGES - 1) truncated = true;
  }
  return <LanguagesScreen markets={markets} truncated={truncated} />;
}
