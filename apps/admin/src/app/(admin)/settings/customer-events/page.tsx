import { ChevronRight } from "lucide-react";
import { eventLabel } from "./event-label.ts";
import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { formatRelativeDate } from "../../../../lib/apps.ts";
import type { CustomerEventsView, CustomPixel, CustomPixelsResponse } from "../../../../lib/settings-types.ts";
import Link from "next/link";
import { Button } from "../../../../components/ui/button.tsx";

export const metadata: Metadata = { title: "Events and pixels" };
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
  const extra = [p.privacy.marketing && "marketing", p.privacy.preferences && "preferences", p.privacy.saleOfData && "sale of data"].filter(value => typeof value === "string");
  return `Needs ${new Intl.ListFormat("en").format(["analytics", ...extra])} consent`;
}

export default async function CustomerEventsPage() {
  const gate = await settingsSession("Events and pixels");
  if (gate.denied) return gate.denied;
  const [res, custom] = await Promise.all([
    engineOrgFetch<CustomerEventsView>(gate.session, "/customer-events"),
    engineOrgFetch<CustomPixelsResponse>(gate.session, "/custom-pixels"),
  ]);
  if (!res.ok) return <SettingsFrame title="Events and pixels"><LoadError what="Events and pixels" /></SettingsFrame>;
  const { pixels, assumeConsent, customPixels, events } = res.data;
  const owner = gate.session.principal.role === "owner";
  const zone = gate.session.principal.timezone;

  return (
    <SettingsFrame title="Events and pixels" actions={customPixels.supported && owner && custom.ok && custom.data.pixels.length < custom.data.limit ? <Button asChild variant="default"><Link href="/settings/customer-events/pixels/new" prefetch={false}>Add custom pixel</Link></Button> : undefined}>
      {assumeConsent && <div role="status" className="banner banner-warn text-sm">This test setup counts a missing consent answer as granted. A live store never does.</div>}
      {!customPixels.supported && <p className="text-xs text-muted">{customPixels.note}</p>}
      {customPixels.supported && (
        <SectionCard
          title="Custom pixels"
          description={custom.ok && custom.data.pixels.length > 0
            ? "Only an owner can add or change a pixel. Each pixel can reach only its allowed domains."
            : "Only an owner can add or change a pixel."}
          info="Custom code runs on the checkout and thank-you pages in a sandbox. It cannot read the page, the payment form or cookies. A pixel receives checkout events only once the shopper gives the required consent."
        >
          {!custom.ok ? (
            <LoadError what="Custom pixels" />
          ) : custom.data.pixels.length === 0 ? (
            <p className="text-sm text-muted">No custom pixels.{owner ? "" : " Only an owner can add one."}</p>
          ) : (
            <div className="settings-rows overflow-hidden">
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-line text-xs text-dim">
                      <th scope="col" className="px-2 py-2 font-normal sm:px-4">Pixel</th>
                      <th scope="col" className="px-2 py-2 font-normal sm:w-[19%] sm:px-4">Type</th>
                      <th scope="col" className="w-32 px-2 py-2 font-normal sm:w-[18%] sm:px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {custom.data.pixels.map((p) => (
                      <tr key={p.id}>
                        <td className="min-w-0 px-2 py-3 sm:px-4">
                          {owner ? <Link href={`/settings/customer-events/pixels/${p.id}`} prefetch={false} className="font-medium text-fg underline-offset-4 hover:underline">{p.name}</Link> : <p className="font-medium text-fg">{p.name}</p>}
                          <p className="text-[13px] text-muted">{customDataLabel(p)}</p>
                          <p className="wrap-anywhere text-xs text-muted">
                            {p.kind === "gtm" && p.gtm?.containerId && `${p.gtm.containerId} · `}
                            {p.allowedDomains.length ? `Reaches ${p.allowedDomains.join(", ")}` : "No other domains"}
                          </p>
                        </td>
                        <td className="min-w-20 px-2 py-3 [overflow-wrap:normal] sm:px-4">{p.kind === "gtm" ? "Google Tag Manager" : "Custom code"}</td>
                        <td className="px-2 py-3 sm:px-4">
                          <div className="flex items-center justify-between gap-1 whitespace-nowrap">
                            <Pill tone={p.status === "connected" ? "success" : "neutral"}>{p.status === "connected" ? "Connected" : "Not connected"}</Pill>
                            {owner && <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />}
                          </div>
                        </td>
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
      <SectionCard title="Browser events, last 7 days">
        {events.length === 0 ? (
          <p className="text-sm text-muted">No events received in the last 7 days.</p>
        ) : (
          <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-dim"><tr><th scope="col" className="px-4 py-2 font-normal">Event</th><th scope="col" className="px-4 py-2 text-right font-normal">Received</th></tr></thead>
              <tbody>{events.map(event => (
                <tr key={event.name} className="border-t border-line">
                  <td className="px-4 py-3 wrap-anywhere">{eventLabel(event.name)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{event.count.toLocaleString("en-US")}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>

        )}
      </SectionCard>
      <p className="text-xs text-muted">Events are received by the store. The pixel simulator does not send live events.</p>
      <SectionCard
        title="Provider pixels"
        description="Each pixel lists the consent it needs before it can receive events."
        info="A provider pixel receives shopper activity, such as viewing a product or adding it to the cart, only after the shopper has given the consent it needs."
      >
        {pixels.length === 0 ? (
          <p className="text-sm text-muted">No pixels are connected to this store.</p>
        ) : (
          <div className="settings-rows overflow-hidden">
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-dim">
                    <th scope="col" className="px-4 py-2 font-normal">Pixels</th>
                    <th scope="col" className="px-4 py-2 font-normal">Status</th>
                    <th scope="col" className="hidden px-4 py-2 font-normal sm:table-cell">Data</th>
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
                          {p.events7d == null ? "Event count for the last 7 days is unknown." : `${p.events7d} ${p.events7d === 1 ? "event" : "events"} in the last 7 days.`} {p.lastEventAt ? `Last event ${formatRelativeDate(p.lastEventAt, new Date(), zone)}.` : "Last event not known."}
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
    </SettingsFrame>
  );
}
