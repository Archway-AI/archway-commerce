"use client";

import { useEffect, useState } from "react";
import { Combobox, MultiCombobox } from "./ui/combobox.tsx";

export type TaxonomyCategory = { id: string; name: string; fullName?: string | null; parentId: string | null };

type Props = { id: string; disabled: boolean } & (
  | { multiple: true; values: string[]; onChange: (values: string[]) => void }
  | { multiple?: false; value: string; onChange: (value: string) => void; categories: TaxonomyCategory[] }
);

async function categoriesFor(params: Record<string, string>, signal: AbortSignal): Promise<TaxonomyCategory[]> {
  const search = new URLSearchParams({ limit: "100", includePath: "true", ...params });
  const response = await fetch(`/api/admin/taxonomy/categories?${search}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load categories.");
  return (await response.json()).categories;
}

export function TaxonomyPicker(props: Props) {
  const selected = props.multiple ? props.values : props.value ? [props.value] : [];
  const hasInitial = !props.multiple && props.categories.length > 0;
  const [query, setQuery] = useState("");
  const [labels, setLabels] = useState(() => new Map(props.multiple ? [] : props.categories.map((c) => [c.id, c.fullName ?? c.name])));
  const [failed, setFailed] = useState(false);
  const [missingLabels, setMissingLabels] = useState(false);
  const missing = selected.filter((id) => !labels.has(id)).join(",");

  // Saved selections may be outside the search results. Keep their order and IDs even if a lookup fails.
  useEffect(() => {
    if (!missing) return;
    const controller = new AbortController();
    const ids = missing.split(",");
    const requests = [];
    for (let i = 0; i < ids.length; i += 100) {
      requests.push(categoriesFor({ ids: ids.slice(i, i + 100).join(",") }, controller.signal));
    }
    void Promise.all(requests).then((pages) => {
      if (controller.signal.aborted) return;
      const rows = pages.flat();
      setMissingLabels(rows.length !== ids.length);
      setLabels((prev) => new Map([...prev, ...rows.map((c) => [c.id, c.fullName ?? c.name] as const)]));
    }).catch(() => { if (!controller.signal.aborted) setMissingLabels(true); });
    return () => controller.abort();
  }, [missing]);

  useEffect(() => {
    if (hasInitial && !query) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void categoriesFor(query ? { query } : {}, controller.signal).then((rows) => {
        if (controller.signal.aborted) return;
        setFailed(false);
        setLabels((prev) => new Map([...prev, ...rows.map((c) => [c.id, c.fullName ?? c.name] as const)]));
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [hasInitial, query]);

  const common = {
    id: props.id,
    disabled: props.disabled,
    wrapLabels: true,
    onSearch: (value: string) => setQuery(value.trim()),
    options: Array.from(labels, ([value, label]) => ({ value, label })),
    emptyText: failed ? "Could not load categories. Try another search." : "No categories found",
  };
  return (
    <>
      {props.multiple ? (
        <MultiCombobox {...common} values={selected} onChange={props.onChange} placeholder="Search categories" />
      ) : (
        <Combobox {...common} value={props.value} onChange={props.onChange} ariaLabel="Category" placeholder="Uncategorized" searchPlaceholder="Search categories..." allowClear />
      )}
      {missing && missingLabels && <p role="alert" className="mt-1 text-xs text-danger">Some category names are unavailable. Their IDs are shown instead.</p>}
    </>
  );
}
