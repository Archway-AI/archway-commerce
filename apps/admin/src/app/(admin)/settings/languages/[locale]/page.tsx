import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { languageName } from "../languages-model.ts";
import { TranslateEditor } from "./translate-editor.tsx";
import { isFilter, isResourceType, routeLocale, type TranslationList } from "./translate-model.ts";

export const metadata: Metadata = { title: "Translate" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/languages", label: "Languages" };
const PAGE = 50;

/** Settings > Languages > a language: the store's products, collections, pages and policies, 50 at a time, source beside translation. */
export default async function TranslatePage({ params, searchParams }: {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<{ type?: string; filter?: string; after?: string }>;
}) {
  const gate = await settingsSession("Translate");
  if (gate.denied) return gate.denied;
  const [{ locale: raw }, query] = await Promise.all([params, searchParams ?? Promise.resolve({} as { type?: string; filter?: string; after?: string })]);
  const locale = routeLocale(raw);
  if (!locale) {
    return <SettingsFrame title="Translate" back={BACK}><LoadError what="This language" /></SettingsFrame>;
  }
  const title = `Translate: ${languageName(locale)}`;
  const type = isResourceType(query.type) ? query.type : "product";
  const filter = isFilter(query.filter) ? query.filter : "all";
  const search = new URLSearchParams({ locale, resourceType: type, limit: String(PAGE) });
  if (query.after) search.set("after", query.after);
  const result = await engineOrgFetch<TranslationList>(gate.session, `/translations?${search}`);
  if (!result.ok) return <SettingsFrame title={title} back={BACK}><LoadError what="Translations" /></SettingsFrame>;
  return (
    <SettingsFrame title={title} back={BACK} subtitle="Default text is on the left. Shoppers who choose this language see your translation; a field you leave empty shows the default text.">
      <TranslateEditor
        key={`${type}:${query.after ?? ""}`}
        locale={locale}
        type={type}
        filter={filter}
        list={result.data}
        after={query.after ?? null}
      />
    </SettingsFrame>
  );
}
