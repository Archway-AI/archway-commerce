"use client";

import Link from "next/link";
import { useState } from "react";
import { EmptyState } from "../../../../components/ui.tsx";
import { SaveNotice, saveVersioned, useHeldVersions, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, Toggle } from "../../../../components/settings-screen.tsx";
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
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={() => (turningOff ? setConfirmOff(true) : void form.submit())} onDiscard={form.discard} action="cm.customer_account.settings_update" />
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
        <Toggle id="show-sign-in-links" checked={enabled} onChange={(on) => form.set("customerAccounts", !on ? "DISABLED" : required ? "REQUIRED" : "OPTIONAL")} label="Show sign-in links" />
        <p className="text-xs text-muted">Show sign-in links in the header of online store and at checkout</p>
        <p className="text-xs text-muted">When this is off, customers cannot sign in or see their orders, and everyone checks out as a guest.</p>
        {required && (
          <p className="text-xs text-muted">
            Customers must sign in to check out. That is set in <Link href="/settings/checkout" className="font-medium text-fg underline underline-offset-4">Checkout</Link>. Turning sign-in links off also lets customers check out as guests.
          </p>
        )}
      </SectionCard>

      <SectionCard title="Customer accounts" info="How customers sign in and where they see their orders">
        <SummaryList>
          <SummaryRow label="Authentication" value="Customers sign in with a one-time code sent to their email. They do not need a password." />
          <SummaryRow
            label="Order status page"
            value="Customize branding and blocks shown on the customer order status page."
            href="/settings/checkout/theme?page=order-status"
          />
        </SummaryList>
      </SectionCard>

      {/* Storefront connections stay here until API and MCP access supports them. */}
      <SectionCard title="Storefront connections" description="Storefronts that can sign your customers in.">
        {clients === null ? (
          <p className="text-sm text-muted">We could not load the connected storefronts.</p>
        ) : clients.length === 0 ? (
          <EmptyState title="No storefronts connected" description="A storefront that signs customers in must be connected before customers can use their accounts there." />
        ) : (
          <ul className="divide-y divide-line">
            {clients.map((c) => (
              <li key={c.clientId} className="py-3 first:pt-0 last:pb-0">
                <p className="text-sm font-medium text-fg">{c.public ? "Public client" : "Confidential client"}</p>
                <p className="mt-0.5 break-all text-xs text-muted">Redirects to {c.redirectUris.join(", ")}</p>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}
