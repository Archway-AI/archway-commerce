import Link from "next/link";
import { Search } from "lucide-react";

/**
 * The first row of every table card, on one line: view tabs at the left, the search field taking the rest.
 * Search is a plain GET form, so it works without script and keeps the other filters in the URL.
 */
export function ListToolbar({
  tabs,
  q,
  placeholder,
  hidden = {},
}: {
  tabs?: { label: string; href: string; active: boolean }[];
  q: string;
  placeholder: string;
  hidden?: Record<string, string | undefined>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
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
      <form method="get" role="search" className="relative min-w-[10rem] flex-1">
        {Object.entries(hidden).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
        <input
          name="q"
          type="search"
          defaultValue={q}
          aria-label={placeholder}
          placeholder={placeholder}
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1.5 pl-8 pr-2.5 text-sm text-fg placeholder:text-dim"
        />
      </form>
    </div>
  );
}
