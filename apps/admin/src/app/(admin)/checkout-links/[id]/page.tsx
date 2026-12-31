import type { ProductListResponse } from "../../../../lib/engine-types.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { CopyButton } from "../../../../components/shown-once.tsx";
import { Card } from "../../../../components/ui.tsx";
import { buyUrl, linkStatus, usesLabel, type CheckoutLinkView } from "../../../../lib/checkout-links.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { safeTimeZone } from "../../../../lib/relative.ts";
import { formatDateTime } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { LinkForm } from "../link-form.tsx";
import { LinkStatusBadge, storefrontHost } from "../link-info.tsx";

export const metadata: Metadata = { title: "Checkout link" };
export const dynamic = "force-dynamic";

export default async function CheckoutLinkDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  if (session.principal.role === "agent") notFound();
  const { id } = await params;

  const [res, host] = await Promise.all([engineOrgFetch<CheckoutLinkView>(session, `/checkout-links/${encodeURIComponent(id)}`), storefrontHost(session)]);
  if (!res.ok && (res.status === 404 || res.status === 400)) notFound();
  const back = [{ label: "Checkout links", href: "/checkout-links" }];
  if (!res.ok) {
    return (
      <Page title="Checkout link" breadcrumb={back}>
        <div role="alert" className="banner banner-err">We couldn&rsquo;t load this checkout link. Reload the page to try again.</div>
      </Page>
    );
  }

  const link = res.data;
  const url = buyUrl(link.slug, host);
  const tz = session.principal.timezone ?? undefined;
  const percent = link.maxUses ? Math.min(100, Math.round((link.usesCount / link.maxUses) * 100)) : null;
  const catalog = await engineOrgFetch<ProductListResponse>(session, "/products?first=100");
  return (
    <Page title={link.title} breadcrumb={back} badges={<LinkStatusBadge status={linkStatus(link)} />}>
      <div className="max-w-3xl space-y-4">
        <Card title="Share this link">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="break-all font-mono text-[13px] text-fg" data-testid="buy-url">{url}</p>
            </div>
            <CopyButton value={url} label="Copy link" />
          </div>
          <div className="mt-4 border-t border-line pt-4" data-testid="uses-summary">
            <div className="flex items-baseline justify-between text-[13px]">
              <span className="text-muted">Uses</span>
              <span className="tabular-nums text-fg">{usesLabel(link)}</span>
            </div>
            {percent !== null && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-strong" role="progressbar" aria-label="Uses" aria-valuemin={0} aria-valuemax={link.maxUses ?? 0} aria-valuenow={link.usesCount}>
                <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
              </div>
            )}
            <p className="mt-2 text-xs text-muted">
              Created {formatDateTime(link.createdAt, tz)}{link.expiresAt ? ` · Expires ${formatDateTime(link.expiresAt, tz)}` : ""} ({safeTimeZone(tz)})
            </p>
          </div>
        </Card>
        <LinkForm products={catalog.ok ? catalog.data.products : []} next={catalog.ok ? catalog.data.pageInfo.nextCursor : null} unavailable={!catalog.ok} mode="edit" link={link} />
      </div>
    </Page>
  );
}
