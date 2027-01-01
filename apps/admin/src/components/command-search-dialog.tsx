"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { ShellProps } from "@archwayai/ui/shell";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { mergeCommandEntries, searchLiveRecords, type CommandEntry } from "../lib/command-search.ts";
import type { AdminNavGroup } from "../lib/nav.ts";

export default function CommandSearchDialog({
  onOpenChange,
  nav,
  commands,
  returnFocusRef,
}: {
  onOpenChange: (open: boolean) => void;
  nav: readonly AdminNavGroup[];
  commands: NonNullable<ShellProps["commands"]>;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const resultRefs = useRef<(HTMLAnchorElement | null)[]>([]);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [liveState, setLiveState] = useState<{ query: string; items: CommandEntry[]; loading: boolean }>({
    query: "",
    items: [],
    loading: false,
  });

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLiveState((prev) => ({ query: trimmed, items: prev.query === trimmed ? prev.items : [], loading: true }));
      void searchLiveRecords(trimmed, controller.signal).then((items) => {
        if (!controller.signal.aborted) setLiveState({ query: trimmed, items, loading: false });
      });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const staticEntries = useMemo(() => {
    const items: CommandEntry[] = [];
    for (const g of nav) {
      for (const item of g.items) {
        items.push({ id: item.id, label: item.label, href: item.href, group: "Pages" });
        for (const child of item.children ?? []) {
          items.push({ id: child.id, label: `${item.label} / ${child.label}`, href: child.href, group: "Pages" });
        }
      }
    }
    for (const cmd of commands) {
      items.push({ id: cmd.id, label: cmd.label, href: cmd.href, group: cmd.group ?? "Actions" });
    }
    return items;
  }, [nav, commands]);

  const trimmed = query.trim();
  const searchingLive = trimmed.length >= 2 && (liveState.loading || liveState.query !== trimmed);
  const entries = useMemo(() => {
    const liveItems = trimmed.length >= 2 && liveState.query === trimmed ? liveState.items : [];
    return mergeCommandEntries(staticEntries, liveItems, query);
  }, [staticEntries, liveState.query, liveState.items, trimmed, query]);

  const clampedIdx = entries.length === 0 ? -1 : Math.min(activeIdx, entries.length - 1);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-lg p-0"
        showClose={false}
        onCloseAutoFocus={(e) => {
          if (returnFocusRef.current?.isConnected) {
            e.preventDefault();
            returnFocusRef.current.focus();
          }
        }}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Search store</DialogTitle>
        </DialogHeader>
        <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
          <Search className="size-4 shrink-0 text-muted" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onOpenChange(false);
                return;
              }
              if (e.key === "ArrowDown" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % entries.length);
                return;
              }
              if (e.key === "ArrowUp" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + entries.length) % entries.length);
                return;
              }
              if (e.key === "Enter" && clampedIdx >= 0 && resultRefs.current[clampedIdx]) {
                e.preventDefault();
                resultRefs.current[clampedIdx]!.click();
              }
            }}
            placeholder="Search orders, products, customers, and pages..."
            aria-label="Search store"
            aria-activedescendant={clampedIdx >= 0 ? `cmd-search-opt-${entries[clampedIdx]!.id}` : undefined}
            className="h-auto w-full bg-transparent text-sm text-fg placeholder:text-dim outline-none"
          />
          <kbd className="rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-muted">ESC</kbd>
        </div>
        <div className="max-h-80 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted">
              {searchingLive ? "Searching orders, products, and customers..." : "No matching orders, products, customers, or pages."}
            </p>
          ) : (
            <ul role="listbox" aria-label="Search results" className="space-y-0.5">
              {entries.map((entry, index) => {
                const active = index === clampedIdx;
                return (
                  <li key={entry.id} id={`cmd-search-opt-${entry.id}`} role="option" aria-selected={active}>
                    <Link
                      href={entry.href}
                      ref={(el: HTMLAnchorElement | null) => { resultRefs.current[index] = el; }}
                      prefetch={false}
                      onMouseEnter={() => setActiveIdx(index)}
                      onNavigate={() => onOpenChange(false)}
                      className={`flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[13px] text-fg cursor-pointer ${
                        active ? "bg-hover" : "hover:bg-hover"
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{entry.label}</span>
                        {entry.subtitle && <span className="block truncate text-[11px] text-muted">{entry.subtitle}</span>}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">{entry.group}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          {searchingLive && entries.length > 0 && (
            <p className="px-2.5 pt-1.5 text-[11px] text-muted" aria-live="polite">Searching live records...</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
