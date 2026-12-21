import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList } from "../../../../../components/settings-patterns.tsx";
import { Pill, Row, SectionCard, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";
import { CheckButton } from "./check-button.tsx";
import { PaymentProviderPanel, type PaymentProviderStatus } from "./payment-provider-panel.tsx";
import { PlatformForm } from "./platform-form.tsx";

export const metadata: Metadata = { title: "Archway Commerce settings" };
export const dynamic = "force-dynamic";

// What each page's status holds (src/shop/settings-pages.ts, STATUS).
type Health = { id: string; label: string; ok: boolean; detail: string };
type Status = {
  email: { provider: string; problem: string | null; sender: string | null; testRecipient: string | null };
  media: { usesDeploymentDefault: boolean };
  hosting: { health: Health[] };
  "server-events": { destinations: { id: string; name: string; status: "connected" | "not_connected"; sent7d: number; failed7d: number }[] };
  agentic: { discovery: { ucpProfile: string | null; ucpMcp: string | null } };
  "api-access": { endpoints: Record<"adminApi" | "adminGraphql" | "customerAccountMcp" | "ucpMcp", string | null> };
  data: { exports: string[] };
};

/** What this store does not have yet, as one honest row each inside the section it belongs to. */
const notAvailable = (title: string, items: readonly (readonly [label: string, reason: string])[]) => (
  <SectionCard title={title}>
    <SummaryList>{items.map(([label, reason]) => <NotAvailableRow key={label} label={label} reason={reason} />)}</SummaryList>
  </SectionCard>
);

const Address = ({ value }: { value: string | null }) =>
  value ? <span className="break-all font-mono text-xs">{value}</span> : <span className="text-muted">Set the engine public URL in <Link href="/settings/archway/hosting" className="underline underline-offset-4">Hosting and URLs</Link></span>;

/** What a page shows above its settings cards, from the page's status. */
function before(view: SettingsPageView, platforms: number | null, isOwner: boolean): ReactNode {
  switch (view.id) {
    case "payment-provider":
      return <PaymentProviderPanel status={view.status as PaymentProviderStatus} />;
    case "email": {
      const s = view.status as Status["email"];
      return (
        <SectionCard title="Status">
          <dl>
            <Row label="Sender">{s.sender ?? <span className="text-muted">Not set</span>}<p className="mt-1 text-xs text-muted">Set in <Link href="/settings/notifications" className="underline underline-offset-4">Notifications</Link>, under Sender email.</p></Row>
            <Row label="Delivery">{s.problem ? <><Pill tone="warning">Not ready</Pill><p className="mt-1 text-xs text-muted">{s.problem}</p></> : s.provider === "log" ? <Pill>Log only</Pill> : <Pill tone="success">Ready</Pill>}</Row>
          </dl>
          <div className="mt-3 space-y-1">
            <CheckButton check="email" disabled={!s.testRecipient} />
            <p className="text-xs text-muted">{s.testRecipient ? `The test goes to ${s.testRecipient}. Save your changes first.` : "Set a sender email in Notifications first: the test goes there."}</p>
          </div>
        </SectionCard>
      );
    }
    case "media": {
      const s = view.status as Status["media"];
      return (
        <SectionCard title="Connection">
          {s.usesDeploymentDefault && <p className="mb-3 text-sm text-muted">This store has not chosen its own storage, so it uses this deployment&rsquo;s default.</p>}
          <CheckButton check="media" />
          <p className="mt-1 text-xs text-muted">Stores a tiny image with the saved settings and deletes it again. Save your changes first.</p>
        </SectionCard>
      );
    }
    case "hosting": {
      const s = view.status as Status["hosting"];
      return (
        <SectionCard title="Deployment health" description="The checks the engine makes when it starts, for this store's settings.">
          <ul className="divide-y divide-line">
            {s.health.map((h) => (
              <li key={h.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
                <div><p className="text-sm font-medium text-fg">{h.label}</p><p className="text-xs text-muted">{h.detail}</p></div>
                <Pill tone={h.ok ? "success" : "warning"}>{h.ok ? "OK" : "Needs attention"}</Pill>
              </li>
            ))}
          </ul>
        </SectionCard>
      );
    }
    case "server-events": {
      const s = view.status as Status["server-events"];
      return (
        <SectionCard title="Destinations" description="Paid orders, refunds and fulfillments sent from the store's own records. They do not read browser consent.">
          <ul className="divide-y divide-line">
            {s.destinations.map((d) => (
              <li key={d.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
                <div><p className="text-sm font-medium text-fg">{d.name}</p>{d.status === "connected" && <p className="text-xs text-muted">Last 7 days: {d.sent7d} sent, {d.failed7d} failed.</p>}</div>
                <Pill tone={d.status === "connected" ? "success" : "neutral"}>{d.status === "connected" ? "Connected" : "Not connected"}</Pill>
              </li>
            ))}
          </ul>
        </SectionCard>
      );
    }
    case "agentic": {
      const s = view.status as Status["agentic"];
      return (
        <>
          <SectionCard title="Discovery" description="Where shopping agents find this store and its tools (Universal Commerce Protocol).">
            <dl>
              <Row label="Business profile"><Address value={s.discovery.ucpProfile} /></Row>
              <Row label="Catalog and cart MCP"><Address value={s.discovery.ucpMcp} /></Row>
              <Row label="Approved agent platforms">{platforms === null ? <span className="text-muted">Could not be loaded</span> : platforms}</Row>
            </dl>
          </SectionCard>
          {notAvailable("Agent checkout", [
            ["Agent checkout", "Let shopping agents pay through the Agentic Commerce Protocol"],
            ["Agent allowances", "Spending limits for each agent"],
            ["Test payment vault", "Test payments for agents while the store is in test mode"],
          ])}
        </>
      );
    }
    case "api-access": {
      const s = view.status as Status["api-access"];
      return (
        <>
          <SectionCard title="API and agent keys" description="Programmatic keys for scripts and agents that use the Admin API. Staff and roles are managed separately in Users and permissions.">
            {isOwner ? (
              <Link href="/keys" className="text-sm font-medium text-fg underline underline-offset-4">Manage API and agent keys</Link>
            ) : (
              <p data-testid="owner-only-note" className="text-xs text-muted">Only a store owner can create or revoke API and agent keys.</p>
            )}
          </SectionCard>
          <SectionCard title="Endpoints">
            <dl>
              <Row label="Admin API"><Address value={s.endpoints.adminApi} /></Row>
              <Row label="Admin GraphQL"><Address value={s.endpoints.adminGraphql} /></Row>
              <Row label="Customer account MCP"><Address value={s.endpoints.customerAccountMcp} /></Row>
              <Row label="Catalog and cart MCP"><Address value={s.endpoints.ucpMcp} /></Row>
            </dl>
          </SectionCard>
        </>
      );
    }
    case "data": {
      const s = view.status as Status["data"];
      return (
        <>
          <SectionCard title="Import from Shopify" description="Products, customers, orders and content from a Shopify store.">
            <Link href="/settings/migrate-from-shopify" className="text-sm font-medium text-fg underline underline-offset-4">Import from Shopify</Link>
          </SectionCard>
          <SectionCard title="Exports" description="CSV files in Shopify's columns.">
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {s.exports.map((r) => <li key={r}><a href={`/api/admin/${r}/export.csv`} className="font-medium text-fg underline underline-offset-4">{r.replace("-", " ").replace(/^./, (c) => c.toUpperCase())}</a></li>)}
            </ul>
          </SectionCard>
          {notAvailable("Backups", [["Store data backups", "Scheduled backups of the store’s data"]])}
        </>
      );
    }
    default:
      return null;
  }
}

export default async function ArchwaySettingsPage({ params }: { params: Promise<{ page: string }> }) {
  const { page } = await params;
  const gate = await settingsSession("Archway Commerce");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<SettingsPageView>(gate.session, `/settings-pages/${encodeURIComponent(page)}`);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) return <SettingsFrame title="Archway Commerce"><LoadError what="These settings" /></SettingsFrame>;
  const view = res.data;
  // Only the Archway Commerce pages with cards live here; every other page has its own address.
  if (view.href !== `/settings/archway/${page}`) notFound();
  const platforms = view.id === "agentic" ? await engineOrgFetch<{ platforms: unknown[] }>(gate.session, "/ucp/platforms") : null;
  const count = platforms?.ok ? platforms.data.platforms.length : null;

  return (
    <SettingsFrame title={view.title} subtitle={view.hint}>
      {before(view, count, gate.session.principal.role === "owner")}
      {view.sections.length > 0 && <PlatformForm view={view} />}
    </SettingsFrame>
  );
}
