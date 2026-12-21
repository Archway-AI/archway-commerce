import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { WebhookDetailScreen } from "./detail-screen.tsx";
import { loadWebhook, loadWebhooks } from "./load.ts";
import { parseSubscriptionParam } from "./model.ts";
import { WebhooksScreen } from "./webhooks-screen.tsx";

export const metadata: Metadata = { title: "Webhooks" };
export const dynamic = "force-dynamic";

/** /settings/notifications/webhooks is the list. With ?subscription=<number> it is that webhook's detail and delivery log (a query, so the path never carries an id). */
export default async function WebhooksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const owner = session.principal.role === "owner";

  if (session.principal.role === "agent") {
    return (
      <div role="alert" className="banner banner-warn">
        Agent credentials cannot view webhooks. Sign in with an owner or staff key.
      </div>
    );
  }

  const params = await searchParams;
  if (params.subscription !== undefined) {
    const number = parseSubscriptionParam(params.subscription);
    if (!number) notFound();
    const detail = await loadWebhook(session, number);
    return <WebhookDetailScreen {...detail} owner={owner} />;
  }

  const { subscriptions, topics, apiVersion, error } = await loadWebhooks(session);
  return <WebhooksScreen subscriptions={subscriptions} topics={topics} apiVersion={apiVersion} owner={owner} loadError={error} />;
}
