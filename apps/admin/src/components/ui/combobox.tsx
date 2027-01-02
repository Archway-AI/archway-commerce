"use client";

import { useId, useMemo, useState } from "react";
import { Check, ChevronDown, Plus, Search, X } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { Badge } from "./badge.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export type ComboboxOption = { leading?: React.ReactNode; value: string; label: string; hint?: string | undefined };

function optionLabel(wrap: boolean) {
  return wrap ? "min-w-0 whitespace-normal wrap-anywhere" : "min-w-0 truncate";
}

function useComboboxSearch(onSearch?: (query: string) => void) {
  const [query, setQuery] = useState("");
  function search(next: string) {
    setQuery(next);
    onSearch?.(next);
  }
  return [query, search] as const;
}

/** Searchable shadcn Combobox with optional creatable free-text values (for Category, Vendor, Product type, Timezone). */
export function Combobox({
  id,
  ariaLabel,
  value,
  onChange,
  options,
  placeholder = "Select...",
  searchPlaceholder = "Search...",
  onSearch,
  wrapLabels = false,
  emptyText = "No matches",
  allowCustom = false,
  allowClear = false,
  disabled = false,
  className,
}: {
  id?: string | undefined;
  ariaLabel?: string | undefined;
  value: string;
  onChange: (next: string) => void;
  options: readonly ComboboxOption[];
  placeholder?: string | undefined;
  searchPlaceholder?: string | undefined;
  onSearch?: (query: string) => void;
  wrapLabels?: boolean;
  emptyText?: string | undefined;
  allowCustom?: boolean | undefined;
  allowClear?: boolean | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useComboboxSearch(onSearch);
  const listId = useId();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => (o.label ?? "").toLowerCase().includes(q) || (o.value ?? "").toLowerCase().includes(q) || (o.hint ?? "").toLowerCase().includes(q));
  }, [options, query]);

  const currentLabel = options.find((o) => o.value === value)?.label ?? (value || "");
  const trimmedQuery = query.trim();
  const exactMatch = options.some((o) => (o.label ?? "").toLowerCase() === trimmedQuery.toLowerCase() || (o.value ?? "").toLowerCase() === trimmedQuery.toLowerCase());

  function pick(next: string) {
    onChange(next);
    setQuery("");
    setOpen(false);
  }

  return (
    <Popover open={open && !disabled} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn(
            "flex h-9 max-sm:min-h-11 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-left text-sm text-fg transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
            wrapLabels && "h-auto min-h-9",
            className,
          )}
        >
          <span className={cn(optionLabel(wrapLabels), !currentLabel && "text-dim")}>
            {currentLabel || placeholder}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-[220px] p-1.5" align="start">
        <div className="relative mb-1.5">
          <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-dim" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && allowCustom && trimmedQuery && !exactMatch) {
                e.preventDefault();
                pick(trimmedQuery);
              }
            }}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="h-7 w-full rounded-[var(--radius-sm)] border border-line bg-bg pl-7 pr-2 text-xs text-fg outline-none focus:border-line-strong"
          />
        </div>
        <div id={listId} role="listbox" className="max-h-56 overflow-y-auto space-y-0.5">
          {allowClear && value && (
            <button
              type="button"
              onClick={() => pick("")}
              className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 min-h-8 py-1 text-left text-xs text-muted hover:bg-hover cursor-pointer"
            >
              <X className="size-3" aria-hidden /> Clear selection
            </button>
          )}
          {filtered.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => pick(opt.value)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 min-h-8 py-1 text-left text-[13px] text-fg hover:bg-hover cursor-pointer",
                  active && "bg-surface-strong font-medium",
                )}
              >
                {opt.leading}
                <span className={cn("flex-1", optionLabel(wrapLabels))}>
                  {opt.label}
                  {opt.hint && <span className="ml-1.5 text-xs text-muted">{opt.hint}</span>}
                </span>
                {active && <Check className="size-3.5 shrink-0 text-fg" aria-hidden />}
              </button>
            );
          })}
          {allowCustom && trimmedQuery && !exactMatch && (
            <button
              type="button"
              onClick={() => pick(trimmedQuery)}
              className="flex w-full items-center gap-1.5 rounded-[var(--radius-sm)] px-2 min-h-8 py-1 text-left text-[13px] font-medium text-fg hover:bg-hover cursor-pointer"
            >
              <Plus className="size-3.5 shrink-0" aria-hidden /> Add &ldquo;{trimmedQuery}&rdquo;
            </button>
          )}
          {filtered.length === 0 && !(allowCustom && trimmedQuery) && (
            <p className="px-2 py-3 text-center text-xs text-muted">{emptyText}</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Multi-select shadcn Combobox with removable badge chips. */
export function MultiCombobox({
  id,
  ariaLabel,
  values,
  onChange,
  options,
  placeholder = "Search collections",
  emptyText = "No collections found",
  onSearch,
  wrapLabels = false,
  disabled = false,
}: {
  id?: string | undefined;
  ariaLabel?: string | undefined;
  values: readonly string[];
  emptyText?: string;
  onSearch?: (query: string) => void;
  wrapLabels?: boolean;
  onChange: (next: string[]) => void;
  options: readonly ComboboxOption[];
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useComboboxSearch(onSearch);
  const multiListId = useId();
  const selectedSet = useMemo(() => new Set(values), [values]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => (o.label ?? "").toLowerCase().includes(q) || (o.value ?? "").toLowerCase() === q);
  }, [options, query]);

  function toggle(val: string) {
    if (selectedSet.has(val)) onChange(values.filter((v) => v !== val));
    else onChange([...values, val]);
  }

  return (
    <div className="space-y-2">
      <Popover open={open && !disabled} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}>
        <PopoverTrigger asChild>
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-controls={multiListId}
            aria-label={ariaLabel}
            disabled={disabled}
            className="flex h-9 max-sm:min-h-11 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-left text-sm text-fg transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <span className="truncate text-dim">
              {values.length > 0 ? `${values.length} selected` : placeholder}
            </span>
            <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-[220px] p-1.5" align="start">
          <div className="relative mb-1.5">
            <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-dim" aria-hidden />
            <input
              type="search"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              aria-label={placeholder}
              className="h-7 w-full rounded-[var(--radius-sm)] border border-line bg-bg pl-7 pr-2 text-xs text-fg outline-none focus:border-line-strong"
            />
          </div>
          <div id={multiListId} role="listbox" aria-multiselectable="true" className="max-h-56 overflow-y-auto space-y-0.5">
            {filtered.map((opt) => {
              const active = selectedSet.has(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={disabled}
                  onClick={() => toggle(opt.value)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 min-h-8 py-1 text-left text-[13px] text-fg hover:bg-hover cursor-pointer",
                    active && "bg-surface-strong font-medium",
                  )}
                >
                  <span className={optionLabel(wrapLabels)}>{opt.label}</span>
                  {active && <Check className="size-3.5 shrink-0 text-fg" aria-hidden />}
                </button>
              );
            })}
            {filtered.length === 0 && <p className="px-2 py-3 text-center text-xs text-muted">{emptyText}</p>}
          </div>
        </PopoverContent>
      </Popover>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {values.map((val) => {
            const label = options.find((o) => o.value === val)?.label ?? val;
            return (
              <li key={val} className={wrapLabels ? "max-w-full" : undefined}>
                <Badge variant="neutral" className={cn("pr-1", wrapLabels && "max-w-full whitespace-normal rounded-md")}>
                  <span className={wrapLabels ? optionLabel(true) : undefined}>{label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    disabled={disabled}
                    onClick={() => toggle(val)}
                    className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
