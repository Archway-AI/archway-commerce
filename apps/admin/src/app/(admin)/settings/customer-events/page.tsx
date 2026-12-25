import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { formatRelativeDate } from "../../../../lib/apps.ts";
import type { CustomerEventsView, CustomPixel, CustomPixelsResponse } from "../../../../lib/settings-types.ts";
import Link from "next/link";
import { Button } from "../../../../components/ui/button.tsx";

export const metadata: Metadata = { title: "Customer events" };
export const dynamic = "force-dynamic";

type Pixel = CustomerEventsView["pixels"][number];

/** The Data column: what a shopper has to agree to before this pixel receives anything. */
function dataLabel(p: Pixel): string {
  if (p.privacy.analytics && p.privacy.marketing) return "Needs analytics and marketing consent";
  if (p.privacy.analytics) return "Needs analytics consent";
  if (p.privacy.marketing) return "Needs marketing consent";
  return "Always on";
}

/** What a shopper must agree to before a custom pixel loads: analytics always, and each purpose it asks for. */
function customDataLabel(p: CustomPixel): string {
  const extra = [p.privacy.marketing && "marketing", p.privacy.preferences && "preferences", p.privacy.saleOfData && "sale of data"].filter(Boolean);
  return extra.length ? `Needs analytics, ${extra.join(", ")} consent` : "Needs analytics consent";
}

export default async function CustomerEventsPage() {
  const gate = await settingsSession("Customer events");
  if (gate.denied) return gate.denied;
  const [res, custom] = await Promise.all([
    engineOrgFetch<CustomerEventsView>(gate.session, "/customer-events"),
    engineOrgFetch<CustomPixelsResponse>(gate.session, "/custom-pixels"),
  ]);
  if (!res.ok) return <SettingsFrame title="Customer events"><LoadError what="Customer events" /></SettingsFrame>;
  const { pixels, assumeConsent, customPixels, events } = res.data;
  const owner = gate.session.principal.role === "owner";
  const zone = gate.session.principal.timezone;

  return (
    <SettingsFrame title="Customer events">
      {assumeConsent && <div role="status" className="banner banner-warn text-sm">This test setup counts a missing consent answer as granted. A live store never does.</div>}
      <SectionCard title="Pixels" info="A pixel receives what shoppers do on your store, such as viewing a product or adding it to the cart. It only receives it after the shopper has given the consent it needs.">
        {pixels.length === 0 ? (
          <p className="text-sm text-muted">No pixels are connected to this store.</p>
        ) : (
          <div className="-mx-4 -mb-4 overflow-hidden border-t border-line">
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th scope="col" className="px-4 py-2 font-medium">Pixels</th>
                    <th scope="col" className="px-4 py-2 font-medium">Status</th>
                    <th scope="col" className="hidden px-4 py-2 font-medium sm:table-cell">Data</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pixels.map((p) => (
                    <tr key={p.id}>
                      <td className="min-w-0 px-4 py-3">
                        <p className="font-medium text-fg">{p.name}</p>
                        <p className="text-xs text-muted sm:hidden">{dataLabel(p)}</p>
                        <p className="break-words text-xs text-muted">{p.privacy.note}</p>
                        <p className="text-xs text-muted">
                          {p.events7d ?? 0} {p.events7d === 1 ? "event" : "events"} in the last 7 days. {p.lastEventAt ? `Last event ${formatRelativeDate(p.lastEventAt, new Date(), zone)}.` : "No events yet."}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 align-top"><Pill tone={p.status === "connected" ? "success" : "neutral"}>{p.status === "connected" ? "Connected" : "Not connected"}</Pill></td>
                      <td className="hidden px-4 py-3 align-top text-sm text-fg sm:table-cell">{dataLabel(p)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </SectionCard>
      {!customPixels.supported && <p className="text-xs text-muted">{customPixels.note}</p>}
      {customPixels.supported && (
        <SectionCard
          title="Custom pixels"
          info="Code you add here runs on the checkout and thank-you pages, each pixel in its own sandbox: it cannot read the page, its payment form or its cookies, and it can only reach the domains you list. It receives the checkout events once the shopper has given the consent it needs."
          actions={owner && custom.ok && custom.data.pixels.length < custom.data.limit ? <Button asChild variant="secondary"><Link href="/settings/customer-events/pixels/new" prefetch={false}>Add custom pixel</Link></Button> : undefined}
        >
          {!custom.ok ? (
            <LoadError what="Custom pixels" />
          ) : custom.data.pixels.length === 0 ? (
            <p className="text-sm text-muted">No custom pixels.{owner ? "" : " Only an owner can add one."}</p>
          ) : (
            <div className="-mx-4 -mb-4 overflow-hidden border-t border-line">
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-line text-xs text-muted">
                      <th scope="col" className="px-4 py-2 font-medium">Pixel</th>
                      <th scope="col" className="px-4 py-2 font-medium">Status</th>
                      <th scope="col" className="hidden px-4 py-2 font-medium sm:table-cell">Data</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {custom.data.pixels.map((p) => (
                      <tr key={p.id}>
                        <td className="min-w-0 px-4 py-3">
                          {owner ? <Link href={`/settings/customer-events/pixels/${p.id}`} prefetch={false} className="font-medium text-fg underline-offset-4 hover:underline">{p.name}</Link> : <p className="font-medium text-fg">{p.name}</p>}
                          <p className="text-xs text-muted">{p.kind === "gtm" ? `Google Tag Manager ${p.gtm?.containerId ?? ""}` : "Custom code"}{p.allowedDomains.length ? ` · reaches ${p.allowedDomains.join(", ")}` : " · reaches no other domain"}</p>
                          <p className="text-xs text-muted sm:hidden">{customDataLabel(p)}</p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 align-top"><Pill tone={p.status === "connected" ? "success" : "neutral"}>{p.status === "connected" ? "Connected" : "Not connected"}</Pill></td>
                        <td className="hidden px-4 py-3 align-top text-sm text-fg sm:table-cell">{customDataLabel(p)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </SectionCard>
      )}
      {customPixels.supported && !owner && <p className="text-xs text-muted">Only an owner can add, change, connect or delete a custom pixel.</p>}
      <SectionCard title="Browser events" description="Events received in the last 7 days.">
        {events.length === 0 ? (
          <p className="text-sm text-muted">No events received yet.</p>
        ) : (
          <dl className="divide-y divide-line text-sm">
            {events.map(event => (
              <div key={event.name} className="flex items-center justify-between gap-3 py-2">
                <dt className="break-all">{event.name}</dt>
                <dd className="tabular-nums">{event.count}</dd>
              </div>
            ))}
          </dl>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
