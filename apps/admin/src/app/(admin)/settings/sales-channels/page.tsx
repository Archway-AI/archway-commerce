import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DomainAddresses } from "../../../../lib/settings-types.ts";
import { RowMenu } from "../apps/row-menu.tsx";

export const metadata: Metadata = { title: "Sales channels" };
export const dynamic = "force-dynamic";

/** The online storefront is the store's only sales channel. */
export default async function SalesChannelsPage() {
  const gate = await settingsSession("Sales channels");
  if (gate.denied) return gate.denied;
  const result = await engineOrgFetch<DomainAddresses>(gate.session, "/domains?view=summary");

  return (
    <SettingsFrame title="Sales channels">
      {!result.ok ? (
        <LoadError what="Sales channels" />
      ) : (
        <section aria-label="Sales channels" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="px-4 py-2 font-medium">App</th>
                  <th scope="col" className="w-12 px-2 py-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="min-w-0 px-4 py-3">
                    <p className="font-medium text-fg">Online Store</p>
                    <p className="break-words text-xs text-muted">{result.data.primary ? `Storefront at ${result.data.primary}` : "Storefront domain: Not set"}</p>
                    <Link href="/settings/sales-channels/preferences" className="text-xs font-medium text-fg underline underline-offset-4">Preferences</Link>
                  </td>
                  <td className="px-2 py-3 text-right align-top">
                    <RowMenu label="More actions for Online Store" items={[{ label: "View domains", href: "/settings/domains" }]} />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}
    </SettingsFrame>
  );
}
