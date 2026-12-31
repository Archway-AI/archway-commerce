import { Disclosure } from "@archwayai/ui/ui";
import CustomerEventsPage from "../../customer-events/page.tsx";
import { readPayments } from "../../payments/read-payments.ts";
import PaymentsPage from "../../payments/page.tsx";
import AppsPage from "../../apps/page.tsx";
import NotificationsPage from "../../notifications/page.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { Pill, Row, SectionCard, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";
import { BackupsPanel, type BackupsView } from "./backups-panel.tsx";
import { CheckButton } from "./check-button.tsx";
import { connectionSections } from "./connection-sections.ts";
import { PaymentProviderPanel, PrimaryPaymentConnection, type PaymentProviderStatus } from "./payment-provider-panel.tsx";
import { PlatformForm } from "./platform-form.tsx";
import { UcpPlatforms, type UcpPlatform } from "./ucp-platforms.tsx";

export const metadata: Metadata = { title: "Archway Commerce settings" };
export const dynamic = "force-dynamic";

// What each page's status holds (src/shop/settings-pages.ts, STATUS).
type Health = { id: string; label: string; ok: boolean; detail: string };
type Status = {
  email: { provider: string; problem: string | null; sender: string | null; testRecipient: string | null };
  media: { usesDeploymentDefault: boolean; storage?: string; problem?: string | null };
  hosting: { health: Health[] };
  "server-events": { destinations: { id: string; name: string; status: "connected" | "not_connected"; sent7d: number; failed7d: number }[] };
  agentic: {
    discovery: { ucpProfile: string | null; ucpMcp: string | null; acp?: string | null };
    testPaymentVaultEnabled: boolean; activePlatforms: number; recentAgentCheckouts: { days: number; count: number };
  };
  "api-access": { endpoints: Record<"adminApi" | "adminGraphql" | "customerAccountMcp" | "ucpMcp", string | null> };
  data: { exports: string[] };
};

const Address = ({ value }: { value: string | null }) =>
  value ? <span className="break-all font-mono text-xs">{value}</span> : <span className="text-muted">Set the engine public URL in <Link href="/settings/archway/hosting" className="underline underline-offset-4">Hosting and URLs</Link></span>;

/** What a page shows above its settings cards, from the page's status. */
/** What the engine answered besides the page itself: the registered agent platforms and the store backups (null when a read failed). */
type Extras = { platforms: UcpPlatform[] | null; backups: BackupsView | null };

function MediaTest() {
  return <>
    <CheckButton check="media" />
    <p className="mt-1 text-xs text-muted">Stores a tiny image with the saved settings and deletes it again. Save your changes first.</p>
  </>;
}

function before(view: SettingsPageView, extras: Extras, isOwner: boolean, panel = false): ReactNode {
  switch (view.id) {
    case "payment-provider":
      return <PaymentProviderPanel status={view.status as PaymentProviderStatus} />;
    case "email": {
      const s = view.status as Status["email"];
      if (panel) return <div className="space-y-2">
        {s.problem && <p role="alert" className="text-xs text-warning">{s.problem}</p>}
        <CheckButton check="email" disabled={!s.testRecipient} />
        <p className="text-xs text-muted">
          {s.provider === "log" ? "The test is logged only. No email is sent." : s.testRecipient
            ? <>The test goes to <span className="break-words">{s.testRecipient}</span>. Save changes first.</>
            : "Set a sender email before testing."} <Link href="/settings/notifications" className="underline">Sender email</Link>
        </p>
        {s.sender && s.sender !== s.testRecipient && <p className="break-words text-xs text-muted">Sender · {s.sender}</p>}
      </div>;
      return (
        <SectionCard title="Status">
          <dl>
            <Row label="Sender">{s.sender ?? <span className="text-muted">Not set</span>}<p className="mt-1 text-xs text-muted">Set in <Link href="/settings/notifications" className="underline underline-offset-4">Notifications</Link>, under Sender email.</p></Row>
            <Row label="Email service">{s.provider === "log" ? "Log only" : s.provider === "smtp" ? "SMTP" : s.provider}</Row>
            <Row label="Delivery">{s.problem ? <><Pill tone="warning">Not ready</Pill><p className="mt-1 text-xs text-muted">{s.problem}</p></> : s.provider === "log" ? <Pill>Log only</Pill> : <Pill tone="success">Ready</Pill>}</Row>
          </dl>
          <div className="mt-3 space-y-1">
            <CheckButton check="email" disabled={!s.testRecipient} />
            <p className="text-xs text-muted">{s.provider === "log" && s.testRecipient ? "The test is logged only. No email is sent." : s.testRecipient ? `The test goes to ${s.testRecipient}. Save your changes first.` : "Set a sender email in Notifications first: the test goes there."}</p>
          </div>
        </SectionCard>
      );
    }
    case "media": {
      const s = view.status as Status["media"];
      const content = (
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">{panel ? "Media storage" : "Uploads"}</h3>
            {s.problem ? <Pill tone="warning">Needs attention</Pill> : panel && s.storage && !s.usesDeploymentDefault ? <span className="flex items-center gap-2 text-sm"><span aria-hidden className="size-1.5 rounded-full bg-success" />Connected</span> : <Pill tone="success">Ready</Pill>}
          </div>
          {s.usesDeploymentDefault && <p className="text-sm text-muted">This store has not chosen its own storage, so it uses this deployment&rsquo;s default.</p>}
          {s.problem ? <p className="text-sm text-muted">{s.problem}</p> : !panel && s.storage && <p className="text-xs text-muted">Uploads go to {s.storage}.</p>}
          {!panel && <MediaTest />}
        </div>
      );
      return panel ? content : <SectionCard title="Media storage">{content}</SectionCard>;
    }
    case "hosting": {
      const s = view.status as Status["hosting"];
      if (!s.health.length) return null;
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
      if (panel) return <>
        <p className="text-xs text-muted">{s.testPaymentVaultEnabled ? "Test vault on. Test cards only." : "Test vault off. Only the deployment can enable it for test payments."}</p>
        <Disclosure summary="For developers">
          <dl>
            <Row label="Business profile"><Address value={s.discovery.ucpProfile} /></Row>
            <Row label="Catalog and cart MCP"><Address value={s.discovery.ucpMcp} /></Row>
            <Row label="Agent checkout discovery"><Address value={s.discovery.acp ?? null} /></Row>
            <Row label="Approved platforms">{extras.platforms === null ? "Not known" : s.activePlatforms}</Row>
            <Row label={`Agent checkouts, last ${s.recentAgentCheckouts.days} days`}>{s.recentAgentCheckouts.count}</Row>
          </dl>
        </Disclosure>
      </>;
      return (
        <>
          <SectionCard title="Discovery" description="Where shopping agents find this store and its tools (Universal Commerce Protocol and Agentic Commerce Protocol).">
            <dl>
              <Row label="Business profile"><Address value={s.discovery.ucpProfile} /></Row>
              <Row label="Catalog and cart MCP"><Address value={s.discovery.ucpMcp} /></Row>
              <Row label="Agent checkout discovery"><Address value={s.discovery.acp ?? null} /></Row>
              <Row label="Approved agent platforms">{extras.platforms === null ? <span className="text-muted">Could not be loaded</span> : s.activePlatforms}</Row>
              <Row label={`Agent checkouts, last ${s.recentAgentCheckouts.days} days`}>{s.recentAgentCheckouts.count}</Row>
            </dl>
          </SectionCard>
          <SectionCard title="Test payment vault" description="A stand-in for an agent payment vault, so agents can try a checkout with test cards. It never accepts real cards.">
            <dl>
              <Row label="Status">
                {s.testPaymentVaultEnabled
                  ? <Pill tone="info">On: test mode only</Pill>
                  : <Pill>Off</Pill>}
                <p className="mt-1 text-xs text-muted">{s.testPaymentVaultEnabled ? "Agents can use the test vault while this store is in test mode." : "Turned on by the deployment (ARCHWAY_ACP_TEST_VAULT=1), and only while the store takes test payments."}</p>
              </Row>
            </dl>
          </SectionCard>
          {extras.platforms && <UcpPlatforms platforms={extras.platforms} />}
        </>
      );
    }
    case "api-access": {
      const s = view.status as Status["api-access"];
      if (panel) return <>
        {isOwner ? <Link href="/keys" className="block rounded-[var(--radius-sm)] border border-line-strong px-3 py-2 text-sm">Manage keys</Link>
          : <p className="text-xs text-muted">Only a store owner can create or revoke API and agent keys.</p>}
        <dl>
          <Row label="Admin API"><Address value={s.endpoints.adminApi} /></Row>
          <Row label="Admin GraphQL"><Address value={s.endpoints.adminGraphql} /></Row>
          <Row label="Customer account MCP"><Address value={s.endpoints.customerAccountMcp} /></Row>
          <Row label="Catalog and cart MCP"><Address value={s.endpoints.ucpMcp} /></Row>
        </dl>
      </>;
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
          {extras.backups ? <BackupsPanel view={extras.backups} /> : <SectionCard title="Backups"><p className="text-sm text-muted">{isOwner ? "Backups could not be loaded. Reload the page, or try again in a moment." : "Only a store owner can make, schedule or download backups."}</p></SectionCard>}
        </>
      );
    }
    default:
      return null;
  }
}

export default async function ArchwaySettingsPage({ params, searchParams }: { params: Promise<{ page: string }>; searchParams?: Promise<{ connection?: string }> }) {
  const { page } = await params;
  const gate = await settingsSession("Archway Commerce");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<SettingsPageView>(gate.session, `/settings-pages/${encodeURIComponent(page)}`);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) return <SettingsFrame title="Archway Commerce"><LoadError what="These settings" /></SettingsFrame>;
  const view = res.data;
  // Only the Archway Commerce pages with cards live here; every other page has its own address.
  if (view.href !== `/settings/archway/${page}`) notFound();
  const isOwner = gate.session.principal.role === "owner";
  const [platforms, backups] = await Promise.all([
    view.id === "agentic" ? engineOrgFetch<{ platforms: UcpPlatform[] }>(gate.session, "/ucp/platforms") : null,
    view.id === "data" && isOwner ? engineOrgFetch<BackupsView>(gate.session, "/backups") : null,
  ]);
  const extras: Extras = { platforms: platforms?.ok ? platforms.data.platforms : null, backups: backups?.ok ? backups.data : null };

  const panel = (await searchParams)?.connection === "1";
  if (panel && view.id === "payment-provider") {
    const status = view.status as PaymentProviderStatus;
    const sections = connectionSections(view.sections, status.routing.primary);
    const payments = status.routing.primary === "stripe" ? await readPayments(gate.session) : null;
    if (sections.length) return <>
      <PaymentsPage searchParams={Promise.resolve({})} />
      <PlatformForm stripe={status.routing.primary === "stripe"} connect={payments?.ok ? payments.data.connect : null} view={{ ...view, title: status.routing.primary === "stripe" ? "Stripe connection" : view.title, sections }} panel status={<>
        <PrimaryPaymentConnection status={status} />
      </>} />
    </>;
  }
  if (panel && view.sections.length && ["media", "email", "hosting", "agentic", "server-events", "api-access"].includes(view.id)) {
    return <>
      {view.id === "email" ? <NotificationsPage />
        : view.id === "server-events" ? <CustomerEventsPage />
        : <AppsPage />}
      <PlatformForm view={view} panel mediaTest={view.id === "media" ? <MediaTest /> : null} currency={gate.session.principal.currency} platforms={extras.platforms} status={before(view, extras, isOwner, true)} />
    </>;
  }

  return (
    <SettingsFrame title={view.title} subtitle={view.hint}>
      {before(view, extras, isOwner)}
      {view.sections.length > 0 && <PlatformForm view={view} panel={panel} />}
    </SettingsFrame>
  );
}
