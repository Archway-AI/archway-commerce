"use client";

// Group access scopes by API and resource. Each resource has Read and Write boxes.
// Write implies Read, so selecting Write checks and locks Read. Mark scopes the Admin API does not yet use.
import { expandDetails } from "../../../../components/expand-details.ts";
import { Disclosure } from "@archwayai/ui/ui";
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { StatusBadge } from "../../../../components/ui.tsx";
import { effectiveScopes, filterGroups, groupScopes, supportLabel, toggleScope } from "../../../../lib/apps.ts";
import type { ScopeRow } from "../../../../lib/apps.ts";
import type { ScopeView } from "../../../../lib/engine-types.ts";
import { INPUT } from "../../../../components/form-styles.ts";

export function ScopePicker({
  scopes,
  value,
  onChange,
  disabled = false,
  compact = false,
}: {
  scopes: ScopeView[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => groupScopes(scopes), [scopes]);
  const shown = useMemo(() => filterGroups(groups, query), [groups, query]);
  const open = useMemo(() => effectiveScopes(value, scopes), [value, scopes]);

  function box(row: ScopeRow, access: "read" | "write") {
    const def = access === "read" ? row.read : row.write;
    if (!def) return <span className="w-20" aria-hidden />;
    const checked = open.has(def.handle);
    // A scope another chosen scope opens is ticked and locked: it cannot be turned off alone.
    const locked = checked && !value.includes(def.handle);
    return (
      <label className={`flex w-20 items-center gap-1.5 text-xs ${disabled ? "text-dim" : "text-fg"}`}>
        <SharedCheckbox
          checked={checked}
          disabled={disabled || locked}
          onCheckedChange={selectedValue => onChange(toggleScope(value, def.handle, selectedValue === true, scopes))}
          aria-label={`${access === "read" ? "Read" : "Write"} ${row.label.toLowerCase()} (${def.handle})`}
        />
        {access === "read" ? "Read" : "Write"}
      </label>
    );
  }

  const allPermissions = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-full sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-dim" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search access"
            aria-label="Search access"
            className={`${INPUT} pl-8`}
          />
        </div>
        <p className="text-xs text-muted" aria-live="polite">
          {value.length === 0 ? "No access selected" : `${value.length} selected`}
        </p>
      </div>

      {shown.length === 0 && <p className="rounded-[var(--radius-md)] border border-dashed border-line-strong px-3 py-6 text-center text-sm text-muted">No access matches that search.</p>}

      {shown.map((group) => (
        <Disclosure key={group.family} open={group.family === "admin"} ref={expandDetails(!!query.trim())} className="rounded-[var(--radius-md)] border border-line" summary={<>
            {group.title} <span className="font-normal text-muted">({group.rows.length})</span>
          </>}>
          <p className="border-t border-line px-3 py-2 text-xs text-muted">{group.description}</p>
          <ul className="max-h-[26rem] divide-y divide-line overflow-y-auto border-t border-line">
            {group.rows.map((row) => {
              const support = supportLabel(row.support);
              return (
                <li key={`${row.family}:${row.resource}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="flex flex-wrap items-center gap-1.5 text-sm text-fg">
                      {row.label}
                      {support && (
                        <span title={support.hint}>
                          <StatusBadge label={support.label} tone={row.support === "recorded" ? "neutral" : "info"} />
                        </span>
                      )}
                    </p>
                    {row.note && <p className="mt-0.5 text-xs text-muted">{row.note}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    {box(row, "read")}
                    {box(row, "write")}
                  </div>
                </li>
              );
            })}
          </ul>
        </Disclosure>
      ))}
    </div>
  );

  if (!compact) return allPermissions;
  const common = [
    ["read_orders", "View orders"],
    ["write_orders", "Edit orders"],
    ["read_products", "View products"],
    ["read_customers", "View customers"],
  ] as const;
  return (
    <div className="space-y-3">
      {common.map(([handle, label]) => {
        if (!scopes.some(s => s.handle === handle && s.kind === "admin" && s.support === "api" && !s.removed)) return null;
        const checked = open.has(handle);
        return (
          <label key={handle} className="flex items-center gap-2 text-sm">
            <SharedCheckbox
              aria-label={label}
              checked={checked}
              disabled={disabled || (checked && !value.includes(handle))}
              onCheckedChange={next => onChange(toggleScope(value, handle, next === true, scopes))}
            />
            {label}
          </label>
        );
      })}
      <Disclosure summary="More">{allPermissions}</Disclosure>
    </div>
  );
}
