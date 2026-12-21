"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronRight, Search } from "lucide-react";
import { EmptyState, StatusBadge } from "../../../../components/ui.tsx";
import type { NotificationView } from "../../../../lib/engine-types.ts";
import {
  filterNotifications,
  formatRelativeDate,
  groupNotifications,
  type NotificationFilterTab,
} from "../../../../lib/notifications.ts";

const TABS: { id: NotificationFilterTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "customer", label: "Customer" },
  { id: "staff", label: "Staff" },
  { id: "customized", label: "Customized" },
];

export function NotificationsList({ notifications }: { notifications: NotificationView[] }) {
  const [tab, setTab] = useState<NotificationFilterTab>("all");
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => filterNotifications(notifications, tab, query), [notifications, tab, query]);
  const sections = useMemo(() => groupNotifications(filtered), [filtered]);
  const alertCount = useMemo(
    () => notifications.filter((n) => n.recentOpsNotice !== null).length,
    [notifications],
  );

  return (
    <div className="space-y-5">
      {alertCount > 0 && (
        <div role="status" className="banner banner-warn flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="text-xs">
            <p className="font-medium text-fg">
              {alertCount === 1
                ? "1 notification template recently fell back to its default during delivery."
                : `${alertCount} notification templates recently fell back to their defaults during delivery.`}
            </p>
            <p className="mt-0.5 text-muted">
              Open the flagged notifications below to review the template and fix any Liquid errors.
            </p>
          </div>
        </div>
      )}

      {/* Keep filters on one line. */}
      <div className="rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
          <div className="flex items-center gap-1" role="tablist" aria-label="Filter notifications">
            {TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(t.id)}
                  className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "bg-surface-strong text-fg"
                      : "text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <div className="relative ml-auto flex-1 min-w-[200px] max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search notifications"
              aria-label="Search notifications"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1.5 pl-8 pr-3 text-xs text-fg placeholder:text-muted"
            />
          </div>
        </div>

        {sections.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No matching notifications"
              description="Try a different search term or switch back to All notifications."
              action={
                <button
                  type="button"
                  onClick={() => {
                    setTab("all");
                    setQuery("");
                  }}
                  className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover"
                >
                  Show all notifications
                </button>
              }
            />
          </div>
        ) : (
          <div className="divide-y divide-line">
            {sections.map((section) => (
              <div key={section.category} className="p-4 sm:p-5 space-y-5">
                <h2 className="text-sm font-semibold text-fg">{section.title}</h2>
                <div className="space-y-4">
                  {section.groups.map(({ group, items }) => (
                    <div key={group} className="rounded-[var(--radius-md)] border border-line bg-bg overflow-hidden">
                      <div className="border-b border-line bg-surface px-3.5 py-2 text-xs font-medium text-muted">
                        {group}
                      </div>
                      <ul className="divide-y divide-line">
                        {items.map((item) => (
                          <li key={item.handle}>
                            <Link
                              href={`/settings/notifications/${encodeURIComponent(item.handle)}`}
                              className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium text-fg">{item.title}</span>
                                  {item.customized && <StatusBadge label="Customized" tone="info" />}
                                  {!item.enabled && <StatusBadge label="Disabled" tone="neutral" />}
                                  {item.topic === null && <StatusBadge label="Not sent automatically" tone="neutral" />}
                                  {item.recentOpsNotice && <StatusBadge label="Fallback alert" tone="warning" />}
                                </div>
                                <p className="mt-0.5 truncate text-xs text-muted">{item.description}</p>
                              </div>
                              <div className="flex items-center gap-3 shrink-0">
                                {item.updatedAt && (
                                  <span className="hidden text-xs text-muted sm:inline">
                                    Edited {formatRelativeDate(item.updatedAt)}
                                  </span>
                                )}
                                <ChevronRight className="size-4 text-muted" aria-hidden="true" />
                              </div>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
