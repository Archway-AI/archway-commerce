import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { InventoryTabs } from "./inventory-tabs.tsx";
import Link from "next/link";
import { Search } from "lucide-react";

/**
 * Keep view filters with the inventory tabs and search.
 * Search is a plain GET form, so it works without script and keeps the other filters in the URL.
 */
export function ListToolbar({
  leading,
  tabs,
  q,
  placeholder,
  hidden = {},
}: {
  leading?: React.ReactNode;
  tabs?: { label: string; href: string; active: boolean }[];
  q: string;
  placeholder: string;
  hidden?: Record<string, string | undefined>;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <InventoryTabs />
      <span className="flex-1" />
      {leading}
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="text-sm text-muted hover:text-fg">{tabs?.find((t, i) => i > 0 && t.active)?.label ?? "More"}</button>
        </PopoverTrigger>
        <PopoverContent className="space-y-3">
          <Link className="text-sm hover:underline" href="/inventory?summary=1">Summary and export</Link>
          {tabs && tabs.length > 0 && (
            <div role="tablist" aria-label="Views" className="flex flex-wrap items-center gap-1">
              {tabs.map((t) => (
                <Link
                  key={t.label}
                  href={t.href}
                  prefetch={false}
                  role="tab"
                  aria-selected={t.active}
                  className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-sm font-medium ${t.active ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
                >
                  {t.label}
                </Link>
              ))}
            </div>
          )}
        </PopoverContent>
      </Popover>
      <form method="get" role="search" className="relative min-w-[10rem] w-full sm:w-60">
        {Object.entries(hidden).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
        <input
          name="q"
          type="search"
          defaultValue={q}
          aria-label={placeholder}
          placeholder={placeholder}
          className="w-full rounded-[var(--radius-sm)] border border-line bg-surface py-1.5 pl-8 pr-2.5 text-[13px] text-fg placeholder:text-dim"
        />
      </form>
    </div>
  );
}
