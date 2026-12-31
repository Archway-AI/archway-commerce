import { TriangleAlert } from "lucide-react";
import { CopyButton } from "../../../../../components/shown-once.tsx";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SectionCard, Pill, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { DomainsView } from "../../../../../lib/settings-types.ts";
import { DomainDiagnostics } from "../domain-diagnostics.tsx";
import { DomainManager } from "../domain-manager.tsx";


export default async function DomainPage({ params }: { params: Promise<{ host: string }> }) {
  const gate = await settingsSession("Domains");
  if (gate.denied) return gate.denied;
  const { host } = await params;
  const res = await engineOrgFetch<DomainsView>(gate.session, "/domains");
  const back = { href: "/settings/domains", label: "Domains" };
  if (!res.ok) return <SettingsFrame title="Domain" back={back}><LoadError what="Domain" /></SettingsFrame>;
  const domain = res.data.domains.find(d => d.host === host);
  if (!domain) return <SettingsFrame title="Domain" back={back}><p role="alert">This domain is no longer listed.</p></SettingsFrame>;
  const records = domain.challenge ? [...domain.records, domain.challenge] : domain.records;
  const checked = domain.verified ? domain.verifiedAt : domain.checkedAt;
  return <SettingsFrame title={host} back={back}>
      <div role="status" className="flex flex-wrap items-center gap-2.5 rounded-lg border border-line bg-surface-subtle px-4 py-3 text-sm">
        {domain.verified ? (
          <>
            <Pill tone="success">Connected</Pill>
            {!checked && <Pill tone="warning">Check time not known</Pill>}
          </>
        ) : (
          <span className="flex items-center gap-2.5 font-medium"><TriangleAlert aria-hidden className="size-4 text-warning" />Waiting for the records</span>
        )}
        {checked && <time className="text-[13px] text-muted" dateTime={checked}>Last checked at {new Date(checked).toISOString().slice(11, 16)} UTC · {new Date(checked).toUTCString().slice(5, 16)}</time>}
        {domain.primary && <span>This is the primary domain.</span>}
        {!domain.removable && <span>This address is in use and cannot be removed here.</span>}
      </div>
      {records.length > 0 && (
        <SectionCard title="DNS records to add" description={
          <>Add these where your DNS is hosted, then wait for them to spread.{!domain.verified && " An unverified domain does not serve this store."}</>
        }>
          <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
            <table className="w-full table-fixed text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="w-[4.5rem] py-2 pl-2 font-medium sm:w-24 sm:pl-4">Type</th>
                  <th scope="col" className="w-[29%] py-2 font-medium">Host name</th>
                  <th scope="col" className="py-2 font-medium">Points to</th>
                  <th scope="col" className="w-16 sm:w-24"><span className="sr-only">Copy</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {records.map((r) => (
                  <tr key={`${r.type}-${r.name}`}>
                    <td className="py-3 pl-2 sm:pl-4">{r.type}</td>
                    <td className="break-words py-3 pr-2 font-mono text-[13px]">{r.name}</td>
                    <td className="break-words py-3 font-mono text-[13px]">{r.value ?? <span className="font-sans text-muted">Ask your platform operator</span>}</td>
                    <td className="pr-2 text-right sm:pr-4">{r.value && <CopyButton textLink text="Copy" value={r.value} label={`Copy ${r.type} value for ${r.name}`} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}
      <DomainManager detail domains={[domain]} isOwner={gate.session.principal.role === "owner"} />
      <DomainDiagnostics domains={[domain]} />
    </SettingsFrame>;
}
