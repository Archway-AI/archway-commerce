"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { eventLabel } from "./model.ts";

// Settings > Notifications > Webhooks: the list of subscriptions with Add destination, Send test notification, Edit and Delete. All of its state
// (the notice, the open dialog, the webhook waiting for a delete) lives here, so one notice shows whichever control made it.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { EmptyState } from "../../../../../components/ui.tsx";
import { DropdownMenuItem } from "../../../../../components/ui/dropdown-menu.tsx";
import { SectionCard, SETTINGS_WIDTH } from "../../../../../components/settings-screen.tsx";
import { ConfirmDialog, NoticeBanner, type Notice } from "../../apps/apps-ui.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
import { RowMenu } from "../row-menu.tsx";
import { SettingsTabs } from "../../../../../components/settings-tabs.tsx";
import { webhookAction } from "./actions.ts";
import { WebhookFormDialog } from "./form-dialog.tsx";
import { countLabel, describeTest, shorten, subscriptionHref, subscriptionNumber, topicNameOf } from "./model.ts";
import type { CatalogueTopic, SubscriptionView, TestResult } from "./model.ts";
import { Cell, DestinationNotice, HeaderRow, ReadOnlyNotice, Row, SigningSecretLine } from "./parts.tsx";

const COLUMNS = "xl:grid-cols-[minmax(9rem,1.3fr)_4.5rem_minmax(8rem,2.2fr)_2.5rem]";

type Dialog = { kind: "create" } | { kind: "edit"; subscription: SubscriptionView };

export function WebhooksScreen({
  subscriptions,
  topics,
  apiVersion,
  owner,
  loadError,
}: {
  subscriptions: SubscriptionView[];
  topics: CatalogueTopic[];
  apiVersion: string;
  owner: boolean;
  loadError: string | null;
}) {
  const router = useRouter();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [developers, showDevelopers] = useState(false);
  const [deleting, setDeleting] = useState<SubscriptionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  async function sendTest(subscription: SubscriptionView) {
    setTesting(subscription.id);
    setNotice(null);
    const res = await webhookAction<TestResult>({ kind: "test", id: subscriptionNumber(subscription.id) });
    setTesting(null);
    if (!res.ok) return setNotice(res.notice);
    const outcome = describeTest(res.data);
    setNotice(outcome.ok ? { kind: "ok", message: outcome.message } : { kind: "error", message: outcome.message });
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    const res = await webhookAction({ kind: "remove", id: subscriptionNumber(deleting.id) });
    setBusy(false);
    const topic = topicNameOf(deleting.topic, topics);
    setDeleting(null);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: `The ${topic} webhook was deleted.` });
    router.refresh();
  }

  function done(next: Notice) {
    setDialog(null);
    setNotice(next);
    router.refresh();
  }

  return (
    <div className={SETTINGS_WIDTH}>
      <Page
        title="Notifications"
        primary={
          owner ? (
            <button type="button" className={BUTTON_PRIMARY} onClick={() => setDialog({ kind: "create" })}>
              Add destination
            </button>
          ) : undefined
        }
      />
      <SettingsTabs group="notifications" active="/settings/notifications/webhooks" />
      {!owner && <ReadOnlyNotice what="the webhooks in this store" />}
      <div className="mb-4 space-y-3">
        <NoticeBanner notice={notice} />
        {loadError && (
          <div role="alert" className="banner banner-err">
            {loadError}
          </div>
        )}
      </div>

      <SectionCard
        title="Event destinations"
        description={`A webhook sends a message to your URL when something happens in your store, such as a new order. Notifications are sent as JSON (XML is not supported) with webhook API version ${apiVersion}.`}
      >
        {subscriptions.length === 0 && !loadError ? (
          <EmptyState
            title="No webhooks yet"
            description="Create a webhook to send an event, such as a new order, to your own URL."
            action={
              owner ? (
                <button type="button" className={BUTTON_SECONDARY} onClick={() => setDialog({ kind: "create" })}>
                  Add destination
                </button>
              ) : undefined
            }
          />
        ) : (
          <div role="table" aria-label="Webhooks" className="overflow-hidden rounded-[var(--radius-md)] border border-line">
            <HeaderRow columns={COLUMNS} labels={["Event", "Format", "URL", null]} />
            {subscriptions.map((subscription) => {
              const topic = topicNameOf(subscription.topic, topics);
              const url = subscription.endpoint.callbackUrl;
              return (
                <Row key={subscription.id} columns={COLUMNS}>
                  <Cell label="Event">
                    <Link href={subscriptionHref(subscription.id)} className="break-all text-fg hover:underline">
                      {eventLabel(topic)}
                    </Link>
                    <DestinationNotice at={subscription.disabledAt} />
                    {subscription.name && <p className="truncate text-xs text-muted">{subscription.name}</p>}
                    {(subscription.filter || subscription.includeFields.length > 0) && (
                      <p className="truncate text-xs text-muted">
                        {[subscription.includeFields.length > 0 ? countLabel(subscription.includeFields.length, "field", "fields") : "", subscription.filter ? `Filter: ${shorten(subscription.filter, 40)}` : ""]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    )}
                  </Cell>
                  <Cell label="Format">{subscription.format}</Cell>
                  <Cell label="URL" className="break-all">
                    <span title={url}>{url}</span>
                  </Cell>
                  <Cell className="flex items-center xl:justify-end">
                    {owner ? (
                      <RowMenu label={`${topic} webhook`}>
                        <DropdownMenuItem disabled={testing === subscription.id} onSelect={() => { void sendTest(subscription); }}>
                          {testing === subscription.id ? "Sending…" : "Send test notification"}
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setDialog({ kind: "edit", subscription })}>Edit</DropdownMenuItem>
                        <DropdownMenuItem destructive onSelect={() => setDeleting(subscription)}>Delete</DropdownMenuItem>
                      </RowMenu>
                    ) : (
                      <Link href={subscriptionHref(subscription.id)} className={BUTTON_SECONDARY}>
                        View
                      </Link>
                    )}
                  </Cell>
                </Row>
              );
            })}
          </div>
        )}
      </SectionCard>

      <button type="button" className="mt-4 text-sm font-semibold underline" onClick={() => showDevelopers(true)}>For developers</button>
      {developers && <SidePanel title="For developers" onClose={() => showDevelopers(false)}
        footer={<div className="flex w-full"><button type="button" className={BUTTON_SECONDARY} onClick={() => showDevelopers(false)}>Done</button></div>}>
        <SigningSecretLine owner={owner} />
      </SidePanel>}

      {dialog?.kind === "create" && <WebhookFormDialog mode="create" topics={topics} apiVersion={apiVersion} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.kind === "edit" && (
        <WebhookFormDialog
          mode="edit"
          topics={topics}
          apiVersion={apiVersion}
          subscription={dialog.subscription}
          number={subscriptionNumber(dialog.subscription.id)}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && !busy && setDeleting(null)}
        title="Delete this webhook?"
        description={
          deleting ? (
            <>
              <span className="break-all font-medium text-fg">{topicNameOf(deleting.topic, topics)}</span> will no longer be sent to{" "}
              <span className="break-all">{deleting.endpoint.callbackUrl}</span>. Its delivery log is deleted too. This cannot be undone.
            </>
          ) : null
        }
        confirmLabel="Delete webhook"
        destructive
        busy={busy}
        onConfirm={remove}
      />
    </div>
  );
}
