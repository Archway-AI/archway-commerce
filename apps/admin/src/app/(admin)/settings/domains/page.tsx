import type { Metadata } from "next";
import Link from "next/link";
import { CopyButton } from "../../../../components/shown-once.tsx";
import { Globe } from "lucide-react";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DomainsView } from "../../../../lib/settings-types.ts";
import { DomainDiagnostics } from "./domain-diagnostics.tsx";
import { DomainManager } from "./domain-manager.tsx";

export const metadata: Metadata = { title: "Domains" };
export const dynamic = "force-dynamic";

function DnsValue({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="select-all">{value}</code>
      <CopyButton value={value} label={label} />
    </div>
  );
}

export default async function DomainsPage() {
  const gate = await settingsSession("Domains");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<DomainsView>(gate.session, "/domains");
  if (!res.ok) return <SettingsFrame title="Domains"><LoadError what="Domains" /></SettingsFrame>;
  const { domains, shopDomain, verification } = res.data;
  const pending = domains.filter((d) => d.records.length > 0);
  const isOwner = gate.session.principal.role === "owner";

  return (
    <SettingsFrame title="Domains">
      {domains.length === 0 && !shopDomain ? (
        <EmptyNote title="No domains yet">Connect a domain you own below. Once one is connected it shows here.</EmptyNote>
      ) : (
        <section aria-label="Domains" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full table-fixed text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="px-4 py-2 font-medium">Domain</th>
                  <th scope="col" className="w-40 px-4 py-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {domains.map((d) => (
                  <tr key={d.host}>
                    <td className="px-4 py-3">
                      <span className="flex items-start gap-2">
                        <Globe className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
                        <span className="min-w-0">
                          <span className="block break-words font-medium text-fg">{d.host}</span>
                          {d.primary && <span className="mt-1 inline-block"><Pill tone="info">Primary</Pill></span>}
                        </span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right align-top"><Pill tone={d.verified ? "success" : "warning"}>{d.verified ? "Connected" : "Needs DNS setup"}</Pill></td>
                  </tr>
                ))}
                {shopDomain && (
                  <tr>
                    <td className="py-3 pl-10 pr-4">
                      <span className="block break-words text-fg">{shopDomain}</span>
                      <span className="block text-xs text-muted">Store address</span>
                    </td>
                    <td className="px-4 py-3" />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {pending.length > 0 && (
        <SectionCard title="DNS records to add" description="Add these at the company that hosts your DNS, then wait for the records to spread.">
          <div className="space-y-5">
            {pending.map((d) => (
              <div key={d.host}>
                <p className="mb-1.5 break-words text-sm font-medium text-fg">{d.host}</p>
                <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                  <table className="w-full table-fixed text-left text-sm">
                    <thead>
                      <tr className="border-b border-line text-xs text-muted">
                        <th scope="col" className="w-16 py-1.5 pr-3 font-medium">Type</th>
                        <th scope="col" className="py-1.5 pr-3 font-medium">Host name</th>
                        <th scope="col" className="py-1.5 font-medium">Points to</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.challenge && (
                        <tr>
                          <td className="py-2 pr-3 align-top font-mono text-xs">TXT</td>
                          <td className="break-all py-2 pr-3 align-top font-mono text-xs"><DnsValue value={d.challenge.name} label="Copy host" /></td>
                          <td className="break-all py-2 align-top font-mono text-xs"><DnsValue value={d.challenge.value} label="Copy value" /></td>
                        </tr>
                      )}
                      {d.records.map((r) => (
                        <tr key={`${r.type}-${r.name}`}>
                          <td className="py-2 pr-3 align-top font-mono text-xs">{r.type}</td>
                          <td className="break-all py-2 pr-3 align-top font-mono text-xs"><DnsValue value={r.name} label="Copy host" /></td>
                          <td className="break-all py-2 align-top font-mono text-xs">
                            {r.value ? <DnsValue value={r.value} label="Copy value" /> : (
                              <span className="font-sans text-muted">Set the engine public URL in <Link className="underline" href="/settings/archway/hosting">Hosting and URLs</Link></span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </div>
          <p className="mt-4 text-xs text-muted">{verification}</p>
        </SectionCard>
      )}

      <DomainManager domains={domains} isOwner={isOwner} />

      {domains.length > 0 && <DomainDiagnostics domains={domains} />}
    </SettingsFrame>
  );
}
