"use client";

import Link from "next/link";
import { createPortal } from "react-dom";
import { CommentTarget } from "./customer-actions.tsx";
import { useContext, useEffect, useRef, useState, type FormEvent } from "react";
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
} from "../../../../lib/customer-depth-helpers.ts";

type TimelinePage = { timeline: TimelineEntry[]; nextCursor: string | null };
type PostedComment = { comment: { id: string; at: string; summary: string; author?: string } };

const PAGE_SIZE = 50;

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

  const target = useContext(CommentTarget);
  const composer = (
      <form onSubmit={post} className="group mt-4 space-y-1">
        <label htmlFor={`timeline-comment-${customerId}`} className="block text-[13px] font-medium">
          {target ? "Comment" : "Add a note for the team"}
        </label>
        <textarea
          id={`timeline-comment-${customerId}`}
          ref={draftRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Leave a comment"
          rows={target ? 3 : draft ? 2 : 1}
          maxLength={5000}
          className="w-full resize-y rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-2 text-sm text-fg placeholder:text-dim"
        />
        <div className={`${target || draft ? "flex" : "hidden group-focus-within:flex"} flex-wrap items-center justify-between gap-2`}>
          <p className="text-xs text-muted">Only you and other staff can see comments</p>
          <button
            type="submit"
            disabled={posting || draft.trim() === ""}
            className={target
              ? "min-h-8 w-full rounded-[var(--radius-sm)] border border-line bg-surface text-sm hover:bg-hover disabled:opacity-50"
              : "rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"}
          >
            {posting ? "Posting…" : "Post"}
          </button>
        </div>
        <GovernedFeedback feedback={feedback} />
      </form>
  );

  const groups = now
    ? groupByDay(entries, now, timeZone).map((group) => ({
        ...group,
        items: collapseAdjacentEvents(group.items),
      }))
    : [];

  return (
    <Card title="Notes and history" className="[&_[data-slot=card-title]]:font-semibold! [&_[data-slot=card-header]]:border-0! [&_[data-slot=card-content]]:pt-0!">
      <div aria-live="polite" className="empty:hidden">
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
          <ol className="space-y-3">
            {group.items.map((entry) => (
              <TimelineRow key={entry.id} entry={entry} day={group.label} timeZone={timeZone} />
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
      {target ? createPortal(composer, target) : composer}

    </Card>
  );
}

function TimelineRow({ entry, day, timeZone }: { entry: DisplayTimelineEntry; day: string; timeZone?: string | undefined }) {
  const summary = presentSummary(entry);
  const text = entry.count && entry.count > 1 ? `${summary} (${entry.count} times)` : summary;
  const time = formatClockTime(entry.at, timeZone);
  return (
    <li className="flex items-start justify-between gap-3 text-[13px]">
      <p className="min-w-0 whitespace-pre-wrap wrap-anywhere">
        {entry.orderId ? <Link href={`/orders/${entry.orderId}`} className="hover:underline">{text}</Link> : text}
        {entry.kind === "comment" && entry.author && <span className="text-xs text-muted"> · {entry.author}</span>}
      </p>
      <time dateTime={entry.at} title={time} className="shrink-0 text-[13px] text-muted">
        {day === "Today" ? `${day}, ${time}` : day}
      </time>
    </li>
  );
}
