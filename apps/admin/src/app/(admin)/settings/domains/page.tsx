import { Disclosure } from "@archwayai/ui/ui";
import { ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DomainsView } from "../../../../lib/settings-types.ts";
import { DomainDiagnostics } from "./domain-diagnostics.tsx";
import { DomainManager } from "./domain-manager.tsx";

export const metadata: Metadata = { title: "Domains" };
export const dynamic = "force-dynamic";

export default async function DomainsPage() {
  const gate = await settingsSession("Domains");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<DomainsView>(gate.session, "/domains");
  if (!res.ok) return <SettingsFrame title="Domains" wide><LoadError what="Domains" /></SettingsFrame>;
  const { domains, shopDomain } = res.data;

  const isOwner = gate.session.principal.role === "owner";

  return (
    <SettingsFrame title="Domains" wide>
      {domains.length === 0 ? (
        <EmptyNote title="No domains yet">Connect a domain you own, or ask your platform operator to. Once one is connected it shows here.</EmptyNote>
      ) : (
        <section aria-label="Domains" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full table-fixed text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="px-4 py-2 font-medium">Domain</th>
                  <th scope="col" className="w-32 sm:w-1/5 px-2 sm:px-4 py-2 font-medium">Status</th><th className="w-7 sm:w-[16%]"><span className="sr-only">Primary domain</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {domains.map((d) => (
                  <tr key={d.host}>
                    <td className="px-4 py-3">
                      <Link className="block break-words font-medium text-fg hover:underline [text-wrap:balance]" href={`/settings/domains/${encodeURIComponent(d.host)}`}>{d.host}</Link>
                      {d.primary && <span className="rounded bg-surface-strong px-2 py-1 text-xs sm:hidden">Primary</span>}
                    </td>
                    <td className="px-2 py-3 sm:px-4">
                      <Pill tone={d.verified ? "success" : "warning"}>{d.verified ? "Connected" : "Waiting for DNS"}</Pill>
                      {d.verified && !d.verifiedAt && <div className="mt-1"><Pill tone="warning">Check time not known</Pill></div>}
                    </td>
                    <td className="pr-3">
                      <div className="flex items-center justify-between gap-3">
                        {d.primary && <span className="hidden rounded bg-surface-strong px-2 py-0.5 text-xs text-muted sm:block">Primary</span>}
                        <ChevronRight aria-hidden className="ml-auto size-4 shrink-0 text-muted" />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {shopDomain && <SectionCard>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div>
            <h2 className="font-medium">Store address</h2>
            <p className="text-[13px] text-muted">Your store is always reachable here.</p>
          </div>
          <p className="break-all font-mono text-[13px]">{shopDomain}</p>
        </div>
      </SectionCard>}
      <DomainManager domains={[]} isOwner={isOwner} connectOnly />
      {domains.length > 1 && <Disclosure summary="For developers"><DomainDiagnostics domains={domains} /></Disclosure>}
    </SettingsFrame>
  );
}
