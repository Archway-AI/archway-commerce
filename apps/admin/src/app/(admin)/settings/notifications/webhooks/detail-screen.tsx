"use client";

// One webhook: where it goes, how it is set up, and the log of what was sent to it, with a Retry for each delivery.
import { SidePanel } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshCw, Send, Trash2 } from "lucide-react";
import { Card, EmptyState, StatusBadge } from "../../../../../components/ui.tsx";
import { formatRelativeDate } from "../../../../../lib/apps.ts";
import { BTN_DANGER } from "../../../../../components/form-styles.ts";
import { ConfirmDialog, NoticeBanner, type Notice } from "../../apps/apps-ui.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
import { webhookAction } from "./actions.ts";
import { WebhookFormDialog } from "./form-dialog.tsx";
import { eventLabel, LIST_HREF, deliveryBadge, describeTest, plainDeliveryError, responseLabel, subscriptionNumber, topicNameOf } from "./model.ts";
import type { CatalogueTopic, DeliveryView, SubscriptionView, TestResult } from "./model.ts";
import { Cell, DestinationNotice, HeaderRow, ReadOnlyNotice, Row } from "./parts.tsx";

const COLUMNS = "xl:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_6.5rem_5rem_4.5rem_minmax(8rem,2fr)_5rem]";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[13px] font-medium">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-fg">{children}</dd>
    </div>
  );
}

export function WebhookDetailScreen({
  subscription,
  deliveries,
  deliveriesError,
  topics,
  apiVersion,
  owner,
}: {
  subscription: SubscriptionView;
  deliveries: DeliveryView[];
  deliveriesError: string | null;
  topics: CatalogueTopic[];
  apiVersion: string;
  owner: boolean;
}) {
  const router = useRouter();
  const number = subscriptionNumber(subscription.id);
  const topic = topicNameOf(subscription.topic, topics);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [retrying, setRetrying] = useState<string | null>(null);

  const [summary, showSummary] = useState(false);
  const failures = deliveries.filter(d => d.status === "failed");
  const [eventId, setEventId] = useState<string | null>(null);
  const current = deliveries.find(d => d.eventId === eventId);

  async function sendTest() {
    setTesting(true);
    setNotice(null);
    const res = await webhookAction<TestResult>({ kind: "test", id: number });
    setTesting(false);
    if (!res.ok) return setNotice(res.notice);
    const outcome = describeTest(res.data);
    setNotice(outcome.ok ? { kind: "ok", message: outcome.message } : { kind: "error", message: outcome.message });
  }

  async function retry(delivery: DeliveryView) {
    setRetrying(delivery.eventId);
    setNotice(null);
    const res = await webhookAction({ kind: "retry", id: number, eventId: delivery.eventId });
    setRetrying(null);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: "The delivery is queued. We will send it again shortly." });
    router.refresh();
  }

  async function remove() {
    setBusy(true);
    const res = await webhookAction({ kind: "remove", id: number });
    setBusy(false);
    setConfirmDelete(false);
    if (!res.ok) return setNotice(res.notice);
    router.push(LIST_HREF);
  }

  return (
    <div>
      <Page
        title={topic}
        breadcrumb={[{ label: "Webhooks", href: LIST_HREF }]}
        secondary={
          owner
            ? [
                <button key="test" type="button" className={BUTTON_SECONDARY} onClick={sendTest} disabled={testing}>
                  <Send className="size-3.5" aria-hidden />
                  {testing ? "Sending…" : "Send test notification"}
                </button>,
                <button key="edit" type="button" className={BUTTON_SECONDARY} onClick={() => setEditing(true)}>
                  Edit
                </button>,
                <button key="delete" type="button" className={BTN_DANGER} onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="size-3.5" aria-hidden />
                  Delete
                </button>,
              ]
            : undefined
        }
      />
      {!owner && <ReadOnlyNotice what="this webhook" />}
      <div className="mb-4">
        <DestinationNotice at={subscription.disabledAt} />
        <NoticeBanner notice={notice} />
      </div>

      <div className="space-y-4">
        <Card title="Details">
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
            <Field label="URL">
              <span className="break-all">{subscription.endpoint.callbackUrl}</span>
            </Field>
            <Field label="Name">{subscription.name ?? "None"}</Field>
            <Field label="Format">{subscription.format}</Field>
            <Field label="Webhook API version">{apiVersion}</Field>
            <Field label="Fields included">{subscription.includeFields.length > 0 ? subscription.includeFields.join(", ") : "All fields"}</Field>
            <Field label="Filter">{subscription.filter ?? "None"}</Field>
            <Field label="Created">{formatRelativeDate(subscription.createdAt)}</Field>
          </dl>
        </Card>

        <Card
          title="Delivery log"
          description="The latest 100 notifications sent to this URL. A test notification is sent at once and is not listed."
          actions={
            <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON_SECONDARY} onClick={() => showSummary(true)}>View deliveries</button>
            <button type="button" className={BUTTON_SECONDARY} onClick={() => router.refresh()}>
              <RefreshCw className="size-3.5" aria-hidden />
              Refresh
            </button>
            </div>
          }
          className="[&>div:last-child]:p-0"
        >
          {deliveriesError && (
            <div role="alert" className="banner banner-err m-4">
              {deliveriesError}
            </div>
          )}
          {deliveries.length === 0 && !deliveriesError ? (
            <div className="p-4 sm:p-5">
              <EmptyState title="Nothing sent yet" description={`Notifications appear here when ${topic} happens in your store. Send a test notification to check that your URL answers.`} />
            </div>
          ) : (
            <div role="table" aria-label="Delivery log">
              <HeaderRow columns={COLUMNS} labels={["Time", "Event", "Status", "Response", "Attempts", "Last error", null]} />
              {deliveries.map((delivery) => {
                const badge = deliveryBadge(delivery.status);
                const error = plainDeliveryError(delivery.status, delivery.lastError);
                const when = formatRelativeDate(delivery.createdAt);
                return (
                  <Row key={delivery.eventId} columns={COLUMNS}>
                    <Cell label="Time">
                      <button type="button" className="underline" aria-label={`View delivery ${delivery.topic} at ${delivery.createdAt ?? when}`} onClick={() => setEventId(delivery.eventId)}>{when || "View delivery"}</button>
                    </Cell>
                    <Cell label="Event" className="break-all">
                      {delivery.topic}
                    </Cell>
                    <Cell label="Status">
                      <StatusBadge label={badge.label} tone={badge.tone} />
                    </Cell>
                    <Cell label="Response">{responseLabel(delivery.responseCode)}</Cell>
                    <Cell label="Attempts">{delivery.attempts}</Cell>
                    <Cell label="Last error" className="text-muted">
                      {error || "—"}
                    </Cell>
                    <Cell className="xl:text-right">
                      {owner && (
                        <button type="button" className={BUTTON_SECONDARY} onClick={() => retry(delivery)} disabled={retrying === delivery.eventId} aria-label={`Try again · ${delivery.topic} from ${when}`}>
                          {retrying === delivery.eventId ? "Queuing…" : "Try again"}
                        </button>
                      )}
                    </Cell>
                  </Row>
                );
              })}
            </div>
          )}
        </Card>
      </div>

      {summary && <SidePanel title={`${eventLabel(topic)} deliveries`} onClose={() => showSummary(false)}
        footer={<div className="flex flex-wrap gap-2">
          <Link className={BUTTON_SECONDARY} href="/settings/archway/api-access?connection=1" prefetch={false}>API settings</Link>
          <button type="button" className={BUTTON_SECONDARY} onClick={() => showSummary(false)}>Close</button>
        </div>}>
        <div className="space-y-4">
          <DestinationNotice at={subscription.disabledAt} />
          <p className="break-words text-sm">{subscription.endpoint.callbackUrl?.replace(/^https:\/\//, "")}</p>
          {deliveriesError ? <p role="alert">{deliveriesError}</p> :
            <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-md)] border border-line">
              <table className="w-full text-left text-[13px]">
                <thead className="text-xs text-dim"><tr>{["Date and time", "State", "Attempts"].map(label =>
                  <th key={label} className="whitespace-nowrap px-4 py-3 font-normal last:text-right">{label}</th>)}</tr></thead>
                <tbody>{deliveries.map(d => {
                  const badge = deliveryBadge(d.status);
                  const when = d.lastAttemptAt ?? d.createdAt;
                  const error = plainDeliveryError(d.status, d.lastError);
                  return <tr key={d.eventId} className="border-t border-line">
                    <td className="px-4 py-3">{when ? (
                      <time className="text-sm font-medium" dateTime={when}>
                        {new Date(when).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}
                        <span className="block text-[13px] font-normal text-muted">{new Date(when).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>
                      </time>
                    ) : "—"}</td>
                    <td className="py-3 pl-4">
                      <button type="button" className="text-left" onClick={() => { showSummary(false); setEventId(d.eventId); }}><StatusBadge label={badge.label} tone={badge.tone} /></button>
                      {error && <p className="text-[13px] text-muted">{error}</p>}
                      {owner && failures.length === 1 && d === failures[0] && <button type="button" className={`${BUTTON_PRIMARY} mt-2`} disabled={retrying !== null}
                        onClick={() => { showSummary(false); void retry(failures[0]!); }}>Try again</button>}
                    </td>
                    <td className="px-4 py-3 text-right">{d.attempts}</td>
                  </tr>;
                })}</tbody>
              </table>
              <p className="border-t border-line p-4 text-[13px] text-muted">{deliveries.length === 100 ? "Latest 100 deliveries" : `${deliveries.length} ${deliveries.length === 1 ? "delivery" : "deliveries"}`}</p>
            </div>}
        </div>
      </SidePanel>}
      {eventId && (
        <SidePanel title="Delivery log" recordKey={eventId} onClose={() => setEventId(null)}
          footer={owner && current && (
            <button type="button" className={BUTTON_SECONDARY} disabled={retrying !== null} onClick={() => { setEventId(null); void retry(current); }}>
              Try again
            </button>
          )}>
          {current ? (
            <dl className="space-y-3">
              <Field label="Event">{current.topic}</Field>
              <Field label="Destination">{subscription.endpoint.callbackUrl}</Field>
              <Field label="Status">{deliveryBadge(current.status).label}</Field>
              <Field label="Attempts">{current.attempts}</Field>
              <Field label="Last response">{responseLabel(current.responseCode)}</Field>
              <Field label="Last error">{plainDeliveryError(current.status, current.lastError) || "—"}</Field>
            </dl>
          ) : <p role="alert">{deliveriesError ?? "That delivery is no longer in the latest results."}</p>}
        </SidePanel>
      )}
      {editing && (
        <WebhookFormDialog
          mode="edit"
          topics={topics}
          apiVersion={apiVersion}
          subscription={subscription}
          number={number}
          onClose={() => setEditing(false)}
          onDone={(next) => {
            setEditing(false);
            setNotice(next);
            router.refresh();
          }}
        />
      )}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={(open) => !open && !busy && setConfirmDelete(false)}
        title="Delete this webhook?"
        description={
          <>
            <span className="break-all font-medium text-fg">{topic}</span> will no longer be sent to <span className="break-all">{subscription.endpoint.callbackUrl}</span>. Its delivery log is deleted too. This
            cannot be undone.
          </>
        }
        confirmLabel="Delete webhook"
        destructive
        busy={busy}
        onConfirm={remove}
      />
    </div>
  );
}
