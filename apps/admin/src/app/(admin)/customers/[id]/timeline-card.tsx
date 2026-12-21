"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleDot, Mail, MessageSquare, ShieldCheck, ShoppingBag, Wallet, type LucideIcon } from "lucide-react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import {
  addEntries,
  collapseAdjacentEvents,
  commentEntryFromPost,
  failureMessage,
  formatClockTime,
  groupByDay,
  presentSummary,
  type DisplayTimelineEntry,
  type TimelineEntry,
  type TimelineKind,
} from "../../../../lib/customer-depth-helpers.ts";

type TimelinePage = { timeline: TimelineEntry[]; nextCursor: string | null };
type PostedComment = { comment: { id: string; at: string; summary: string; author?: string } };

const PAGE_SIZE = 50;

const ICONS: Record<TimelineKind, LucideIcon> = {
  comment: MessageSquare,
  order: ShoppingBag,
  email: Mail,
  consent: ShieldCheck,
  credit: Wallet,
  event: CircleDot,
};

function pageUrl(customerId: string, cursor: string | null): string {
  const before = cursor ? `&before=${encodeURIComponent(cursor)}` : "";
  return `/customers/${encodeURIComponent(customerId)}/timeline?limit=${PAGE_SIZE}${before}`;
}

export function TimelineCard({ customerId, timeZone }: { customerId: string; timeZone?: string | undefined }) {
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // The browser's clock, read after the data arrives, so the server and the browser never disagree about "Today".
  const [now, setNow] = useState<Date | null>(null);
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await callAdminApi<TimelinePage>(pageUrl(customerId, null));
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setLoadError(failureMessage(res.data, res.error, "The timeline could not be loaded."));
        setStatus("error");
        return;
      }
      setEntries(res.data.timeline);
      setCursor(res.data.nextCursor);
      setNow(new Date());
      setStatus("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, [customerId]);

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const res = await callAdminApi<TimelinePage>(pageUrl(customerId, cursor));
      if (!res.ok || !res.data) {
        setLoadError(failureMessage(res.data, res.error, "More of the timeline could not be loaded."));
        return;
      }
      const page = res.data;
      setEntries((prev) => addEntries(prev, page.timeline, "end"));
      setCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }

  async function post(e: FormEvent) {
    e.preventDefault();
    const message = draft.trim();
    if (!message || posting) return;
    setFeedback(null);
    setPosting(true);
    try {
      const res = await callAdminApi<PostedComment>(`/customers/${encodeURIComponent(customerId)}/comments`, {
        method: "POST",
        body: { message },
        idempotencyKey: crypto.randomUUID(),
      });
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
        return;
      }
      if (!res.ok || !res.data?.comment) {
        setFeedback({ kind: "error", message: failureMessage(res.data, res.error, "The comment could not be posted.") });
        return;
      }
      const posted = commentEntryFromPost(res.data.comment);
      setEntries((prev) => addEntries(prev, [posted], "start"));
      setNow(new Date());
      setDraft("");
      draftRef.current?.focus();
    } finally {
      setPosting(false);
    }
  }

  const groups = now
    ? groupByDay(entries, now, timeZone).map((group) => ({
        ...group,
        items: collapseAdjacentEvents(group.items),
      }))
    : [];

  return (
    <Card title="Timeline">
      <form onSubmit={post} className="space-y-2">
        <label htmlFor={`timeline-comment-${customerId}`} className="sr-only">
          Leave a comment
        </label>
        <textarea
          id={`timeline-comment-${customerId}`}
          ref={draftRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Leave a comment…"
          rows={2}
          maxLength={5000}
          className="w-full resize-y rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-2 text-sm text-fg placeholder:text-dim"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted">Only you and other staff can see comments</p>
          <button
            type="submit"
            disabled={posting || draft.trim() === ""}
            className="rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
          >
            {posting ? "Posting…" : "Post"}
          </button>
        </div>
        <GovernedFeedback feedback={feedback} />
      </form>

      <div aria-live="polite" className="mt-5">
        {status === "loading" && <p className="text-xs text-muted">Loading events…</p>}
        {status === "error" && (
          <p role="alert" className="text-xs text-danger">
            {loadError}
          </p>
        )}
        {status === "ready" && entries.length === 0 && <p className="text-xs text-muted">Nothing has happened for this customer yet.</p>}
      </div>

      {groups.map((group) => (
        <section key={`${group.key}-${group.items[0]?.id ?? ""}`} aria-label={group.label} className="mt-4 first:mt-0">
          <h3 className="mb-2 text-xs font-semibold text-muted">{group.label}</h3>
          <ol className="relative space-y-3 border-l border-line pl-5">
            {group.items.map((entry) => (
              <TimelineRow key={entry.id} entry={entry} timeZone={timeZone} />
            ))}
          </ol>
        </section>
      ))}

      {status === "ready" && loadError && (
        <p role="alert" className="mt-3 text-xs text-danger">
          {loadError}
        </p>
      )}
      {status === "ready" && cursor && (
        <div className="mt-4">
          <button
            type="button"
            onClick={loadMore}
            disabled={loadingMore}
            className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </Card>
  );
}

function TimelineRow({ entry, timeZone }: { entry: DisplayTimelineEntry; timeZone?: string | undefined }) {
  const Icon = ICONS[entry.kind];
  const summary = presentSummary(entry);
  const text = entry.count && entry.count > 1 ? `${summary} (${entry.count} times)` : summary;
  const time = formatClockTime(entry.at, timeZone);
  return (
    <li className="relative">
      <span
        aria-hidden="true"
        className="absolute -left-[1.85rem] top-0.5 flex size-5 items-center justify-center rounded-full border border-line bg-surface text-muted"
      >
        <Icon className="size-3" />
      </span>
      {entry.kind === "comment" ? (
        <div className="rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2">
          <p className="whitespace-pre-wrap break-words text-sm text-fg">{text}</p>
          <p className="mt-1 text-xs text-muted">{[entry.author, time].filter(Boolean).join(" · ")}</p>
        </div>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 break-words text-sm text-fg">
            {entry.orderId ? (
              <Link href={`/orders/${entry.orderId}`} className="underline underline-offset-4 hover:text-muted">
                {text}
              </Link>
            ) : (
              text
            )}
          </p>
          <time dateTime={entry.at} className="shrink-0 text-xs text-muted">
            {time}
          </time>
        </div>
      )}
    </li>
  );
}
