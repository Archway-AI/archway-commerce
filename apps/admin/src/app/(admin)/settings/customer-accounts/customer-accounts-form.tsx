"use client";

import { Disclosure } from "@archwayai/ui/ui";
import Link from "next/link";
import { useState } from "react";
import { EmptyState } from "../../../../components/ui.tsx";
import { CheckboxRow, SaveNotice, saveVersioned, useHeldVersions, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { ConfirmDialog } from "../apps/apps-ui.tsx";
import type { CustomerAccountClientsResponse, CustomerAccountSettingsResponse } from "../../../../lib/settings-types.ts";

export function CustomerAccountsForm({ settings, clients }: { settings: CustomerAccountSettingsResponse; clients: CustomerAccountClientsResponse["clients"] | null }) {
  const { held, onVersion } = useHeldVersions({ accounts: settings.version });
  const form = useSettingsForm({ customerAccounts: settings.customerAccounts }, ({ customerAccounts }) =>
    saveVersioned("/customer-account/settings", "PATCH", { customerAccounts, expectedVersion: held.accounts }, "accounts", onVersion));
  const required = form.base.customerAccounts === "REQUIRED";
  const enabled = form.values.customerAccounts !== "DISABLED";
  // Off refuses every sign-in and token refresh in the engine, so turning it off asks first. Turning it on, or any other change, saves at once.
  const [confirmOff, setConfirmOff] = useState(false);
  const turningOff = form.dirty && !enabled;
  return (
    <div className="space-y-4">
      <SaveBar alwaysVisible dirty={form.dirty} saving={form.busy} onSave={() => (turningOff ? setConfirmOff(true) : void form.submit())} onDiscard={form.discard} action="cm.customer_account.settings_update" />
      <ConfirmDialog
        open={confirmOff}
        onOpenChange={setConfirmOff}
        title="Turn off sign-in links?"
        description="Customers cannot sign in or see their orders, and everyone checks out as a guest."
        confirmLabel="Turn off"
        destructive
        busy={form.busy}
        onConfirm={() => { setConfirmOff(false); void form.submit(); }}
      />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <SectionCard title="Sign-in links">
        <CheckboxRow id="show-sign-in-links" checked={enabled} onChange={(on) => form.set("customerAccounts", !on ? "DISABLED" : required ? "REQUIRED" : "OPTIONAL")} label="Show sign-in links" help="When off, customers cannot sign in or see orders. Everyone checks out as a guest." />
        {!required && <p className="flex items-center justify-between gap-3 text-[13px]">
          <span className="text-muted">Whether customers must sign in is set in Checkout.</span>
          <Link href="/settings/checkout" className="shrink-0 font-medium underline">Checkout</Link>
        </p>}
        {required && (
          <p className="text-xs text-muted">
            Customers must sign in to check out. That is set in <Link href="/settings/checkout" className="font-medium text-fg underline underline-offset-4">Checkout</Link>. Turning sign-in links off also lets customers check out as guests.
          </p>
        )}
      </SectionCard>

      <SectionCard title="Order status page">
        <SummaryList>
          <SummaryRow label="Sign-in method" value="Customers get a code by email." aside={<span className="text-sm text-fg">Email code</span>} />
          <SummaryRow
            label="Order status page"
            value="Customize branding and blocks"
            href="/settings/checkout/theme?page=order-status"
          />
        </SummaryList>
      </SectionCard>

      {/* Storefront connections stay here until API and MCP access supports them. */}
      <SectionCard title="Storefront connections" description="Storefronts that can sign your customers in">
        {clients === null ? (
          <p className="text-sm text-muted">We could not load the connected storefronts.</p>
        ) : clients.length === 0 ? (
          <EmptyState title="No storefronts connected" description="A storefront that signs customers in must be connected before customers can use their accounts there." />
        ) : (
          <div className="settings-rows">
          <div className="min-w-0 max-w-full overflow-x-auto">
          <table className="w-full text-left text-sm [&_th]:font-normal [&_th]:px-4 [&_th]:py-2 [&_td]:px-4 [&_td]:py-3">
            <thead><tr className="h-9 border-b border-line text-xs text-dim"><th>Storefront</th><th>Type</th><th>Status</th></tr></thead>
            <tbody>{clients.map(c => <tr key={c.clientId} className="border-t border-line">
              <td className="py-3">—</td><td>{c.public ? "Public client" : "Confidential client"}</td><td>—</td>
            </tr>)}</tbody>
          </table>
          </div>
          <Disclosure className="border-t border-line px-4 py-2" summary="For developers">
          <ul className="divide-y divide-line">
            {clients.map((c) => (
              <li key={c.clientId} className="py-3 first:pt-0 last:pb-0">
                <span className="text-sm">
                  {c.public ? "Public client" : "Confidential client"} · {c.clientId}
                </span>
                  <p className="mt-2 text-xs font-medium">Registered redirects</p>
                  <ul className="space-y-1 text-xs text-muted">
                    {c.redirectUris.map(uri => <li key={uri} className="break-all">{uri}</li>)}
                  </ul>
                  {!c.redirectUris.length && <p className="text-sm">No redirects registered.</p>}

              </li>
            ))}
          </ul>
          </Disclosure>
          </div>
        )}
      </SectionCard>
    </div>
  );
}
