"use client";

import { useMemo, useState } from "react";
import { Disclosure } from "@archwayai/ui/ui";
import { SummaryList } from "../../../../components/settings-patterns.tsx";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { FeaturedTemplates, featuredHandles, TemplateRow } from "./featured.tsx";
import { AlertTriangle, Check, ListFilter, Search } from "lucide-react";
import { EmptyState } from "../../../../components/ui.tsx";
import type { NotificationView } from "../../../../lib/engine-types.ts";
import {
  filterNotifications,
  groupNotifications,
  type NotificationFilterTab,
} from "../../../../lib/notifications.ts";

const TABS: { id: NotificationFilterTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "customer", label: "Customer" },
  { id: "staff", label: "Staff" },
];

export function NotificationsList({ notifications }: { notifications: NotificationView[] }) {
  const [tab, setTab] = useState<NotificationFilterTab>("all");
  const [query, setQuery] = useState("");

  const [customized, setCustomized] = useState(false);
  const filtered = useMemo(() => {
    const matches = filterNotifications(notifications, tab, query);
    return customized ? filterNotifications(matches, "customized", "") : matches;
  }, [notifications, tab, query, customized]);
  const additional = filtered.filter(t => !featuredHandles.has(t.handle));
  const hasDisabled = additional.some(t => t.topic !== null && t.enabled === false);
  const alertCount = useMemo(
    () => notifications.filter((n) => n.recentOpsNotice !== null).length,
    [notifications],
  );

  const showAll = tab !== "all" || Boolean(query) || customized || hasDisabled || alertCount > 0;
  const previews = showAll ? [] : additional.filter(t => t.topic === null);
  const sections = groupNotifications(showAll ? additional : additional.filter(t => t.topic !== null));
  const other = sections.flatMap(section => section.groups.map(({ group, items }) => (
    <SectionCard key={section.category + group} title={group}>
      <SummaryList>{items.map(item => <TemplateRow key={item.handle} handle={item.handle} label={item.title}
        description={item.description} template={item} />)}</SummaryList>
    </SectionCard>
  )));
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

        <div className="flex flex-wrap items-center gap-2">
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
                  className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] transition-colors max-sm:min-h-11 ${
                    active
                      ? "bg-surface-strong font-medium text-fg"
                      : "font-normal text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <div className="relative ml-auto flex-1 min-w-[200px] max-w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search email templates"
              aria-label="Search email templates"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1.5 pl-8 pr-3 text-sm text-fg placeholder:text-muted max-sm:min-h-11"
            />
          </div>
          <button type="button" className={`${secondaryButton} group/filter max-sm:min-h-11 aria-pressed:border-fg aria-pressed:bg-surface-strong`} aria-pressed={customized}
            onClick={() => setCustomized(!customized)}>
            <ListFilter className="size-3.5 shrink-0 group-aria-pressed/filter:hidden" aria-hidden />
            <Check className="hidden size-3.5 shrink-0 group-aria-pressed/filter:block" aria-hidden />
            Customized or disabled
          </button>
        </div>
        {!filtered.length ? (
          <EmptyState title="No matching notifications" description="Try a different search term or switch back to All notifications."
            action={<button type="button" className={secondaryButton} onClick={() => { setTab("all"); setCustomized(false); setQuery(""); }}>Show all notifications</button>} />
        ) : <>
          <FeaturedTemplates templates={filtered} />
          {previews.length > 0 && (
            <SectionCard title="Preview only">
              <SummaryList>{previews.map(item => <TemplateRow key={item.handle} handle={item.handle} label={item.title}
                description={item.description} template={item} />)}</SummaryList>
            </SectionCard>
          )}
          {showAll ? other : other.length > 0 &&
            <Disclosure summary="More"><div className="space-y-5 pt-3">{other}</div></Disclosure>}
        </>}
    </div>
  );
}
