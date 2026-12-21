"use client";

import { Search, SlidersHorizontal, X } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { EmptyNote, Pill } from "../../../../components/settings-screen.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { addressLine } from "./location-values.ts";
import {
  DEFAULT_DISPLAY_OPTIONS,
  filterLocations,
  type LocationDisplayOptions,
  type LocationFulfillmentFilter,
  type LocationStatusFilter,
  type LocationSummary,
} from "./locations-filter.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

const STATUS_TABS: { value: LocationStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
];

export function LocationsList({ locations }: { locations: LocationSummary[] }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<LocationStatusFilter>("all");
  const [fulfillment, setFulfillment] = useState<LocationFulfillmentFilter>("all");
  const [display, setDisplay] = useState<LocationDisplayOptions>(DEFAULT_DISPLAY_OPTIONS);
  const [displayOpen, setDisplayOpen] = useState(false);

  const filtered = useMemo(
    () => filterLocations(locations, { query, status, fulfillment }),
    [locations, query, status, fulfillment],
  );

  const isFiltered = query.trim().length > 0 || status !== "all" || fulfillment !== "all";
  const clearFilters = () => {
    setQuery("");
    setStatus("all");
    setFulfillment("all");
  };

  if (locations.length === 0) {
    return <EmptyNote title="No locations yet">Your inventory locations will appear here.</EmptyNote>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex h-8 min-w-[14rem] flex-1 items-center gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 text-muted focus-within:ring-2 focus-within:ring-focus">
          <Search className="size-4 shrink-0" aria-hidden />
          <input
            type="search"
            aria-label="Search locations"
            placeholder="Search locations by name or address"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-muted"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear location search"
              onClick={() => setQuery("")}
              className="inline-flex size-6 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg cursor-pointer"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>

        <div role="group" aria-label="Filter by status" className="inline-flex h-8 rounded-[var(--radius-sm)] border border-line bg-bg p-0.5">
          {STATUS_TABS.map((tab) => {
            const active = status === tab.value;
            return (
              <button
                key={tab.value}
                type="button"
                aria-pressed={active}
                onClick={() => setStatus(tab.value)}
                className={`rounded px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  active ? "bg-surface-strong text-fg shadow-xs" : "text-muted hover:text-fg"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <NativeSelect
          aria-label="Filter by online fulfillment"
          value={fulfillment}
          onChange={(e) => setFulfillment(e.target.value as LocationFulfillmentFilter)}
          className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 text-xs font-medium text-fg focus:outline-none focus:ring-2 focus:ring-focus"
        >
          <option value="all">All fulfillment</option>
          <option value="online">Online fulfillment</option>
          <option value="offline">Offline only</option>
        </NativeSelect>

        <div className="relative">
          <Button
            type="button"
            variant="secondary"
            className="gap-1.5 text-xs"
            aria-expanded={displayOpen}
            aria-haspopup="true"
            onClick={() => setDisplayOpen((open) => !open)}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden />
            Display
          </Button>
          {displayOpen && (
            <div
              role="region"
              aria-label="Table display options"
              className="absolute right-0 z-20 mt-1.5 w-56 rounded-[var(--radius-md)] border border-line bg-surface p-3 shadow-lg"
            >
              <p className="mb-2 text-xs font-semibold text-fg">Columns</p>
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={display.showStatus}
                  onChange={(e) => setDisplay((d) => ({ ...d, showStatus: e.target.checked }))}
                />
                Status
              </label>
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={display.showFulfillment}
                  onChange={(e) => setDisplay((d) => ({ ...d, showFulfillment: e.target.checked }))}
                />
                Online fulfillment
              </label>
            </div>
          )}
        </div>
      </div>

      {isFiltered && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            Showing {filtered.length} of {locations.length} {locations.length === 1 ? "location" : "locations"}
          </span>
          <button type="button" onClick={clearFilters} className="font-medium text-fg underline underline-offset-2 cursor-pointer">
            Clear filters
          </button>
        </div>
      )}

      {filtered.length === 0 ? (
        <div role="status" className="rounded-[var(--radius-md)] border border-line bg-bg px-4 py-6 text-center text-sm text-muted">
          <p className="font-medium text-fg">No locations match your filters.</p>
          <p className="mt-1">Try a different search term or reset the status filter.</p>
          <Button type="button" variant="secondary" className="mt-3 min-h-9 text-xs" onClick={clearFilters}>
            Clear filters
          </Button>
        </div>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">
          <li className="flex items-center justify-between gap-3 bg-hover px-3 py-2 text-xs font-medium text-muted">
            <span>Location</span>
            <span className="flex items-center gap-4">
              {display.showFulfillment && <span className="hidden sm:inline">Fulfillment</span>}
              {display.showStatus && <span>Status</span>}
            </span>
          </li>
          {filtered.map((location) => {
            const address = addressLine(location.address);
            return (
              <li key={location.id}>
                <Link href={`/settings/locations/${location.id}`} className="flex min-h-12 items-start justify-between gap-3 px-3 py-2.5 hover:bg-hover">
                  <span className="min-w-0 space-y-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-sm font-medium text-fg">{location.name}</span>
                      {location.isDefault && <Pill>Default</Pill>}
                    </span>
                    {address && <span className="block break-words text-xs text-muted">{address}</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    {display.showFulfillment && (
                      <span className="hidden text-xs text-muted sm:inline">
                        {location.fulfillsOnlineOrders ? "Online fulfillment" : "Offline only"}
                      </span>
                    )}
                    {display.showStatus && (
                      <Pill tone={location.active ? "success" : "neutral"}>{location.active ? "Active" : "Inactive"}</Pill>
                    )}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
