import Link from "next/link";
import { inputClass, secondaryButton } from "../../../../components/settings-screen.tsx";
import { typeLabel, type MetafieldDefinitionView, type MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

export type DefinitionQuery = { q?: string | string[]; access?: string | string[] };

export function filterDefinitions<T extends MetafieldDefinitionView | MetaobjectDefinitionView>(definitions: T[], query: DefinitionQuery) {
  const text = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
  return definitions.filter(d => {
    if (query.access === "public" && !d.storefrontAccess) return false;
    if (query.access === "private" && d.storefrontAccess) return false;
    const names = "namespace" in d ? [d.name, typeLabel(d.type), `${d.namespace}.${d.key}`] : [d.name, d.type];
    return names.some(name => name.toLowerCase().includes(text));
  });
}

export function DefinitionFilters({ query, href }: { query: DefinitionQuery; href: string }) {
  const text = typeof query.q === "string" ? query.q : "";
  const access = query.access === "public" || query.access === "private" ? query.access : "";
  return (
    <form key={JSON.stringify([text, access])} method="get" action={href} role="search" aria-label="Definitions" className="flex flex-wrap items-center gap-2">
      {href === "/settings/custom-data" && <input type="hidden" name="tab" value="types" />}
      <input type="search" name="q" defaultValue={text} aria-label="Search definitions" placeholder="Search definitions" className={`${inputClass} min-w-0 flex-1 basis-48`} />
      <SettingsSelect name="access" aria-label="Storefront access" defaultValue={access}>
        <option value="">All access levels</option>
        <option value="public">On storefront</option>
        <option value="private">Not on storefront</option>
      </SettingsSelect>
      <button type="submit" className={secondaryButton}>Filter</button>
      {(text || access) && <Link href={href === "/settings/custom-data" ? href + "?tab=types" : href} className="text-sm underline underline-offset-4">Clear filters</Link>}
    </form>
  );
}
