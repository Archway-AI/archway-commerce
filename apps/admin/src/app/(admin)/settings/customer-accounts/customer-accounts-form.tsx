"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Field, SaveNotice, SelectInput, TextInput, saveVersioned, useHeldVersions, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, Toggle } from "../../../../components/settings-screen.tsx";
import { CopyButton, ShownOnce } from "../../../../components/shown-once.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { EmptyState } from "../../../../components/ui.tsx";
import { ConfirmDialog } from "../apps/apps-ui.tsx";
import type { CustomerAccountClientsResponse, CustomerAccountSettingsResponse } from "../../../../lib/settings-types.ts";
import {
  OPTIONAL_CUSTOMER_CLIENT_SCOPES,
  buildCreateCustomerClientPayload,
  buildUpdateCustomerClientPayload,
  type CustomerAccountClientCreateResponse,
  type CustomerAccountClientUpdateResponse,
  type CustomerClientKind,
} from "./customer-clients-model.ts";

type OAuthClient = CustomerAccountClientsResponse["clients"][number];

const TEXTAREA_CLS = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-fg placeholder:text-muted focus:border-fg focus:outline-none";

export function CustomerAccountsForm({
  settings,
  clients: initialClients,
}: {
  settings: CustomerAccountSettingsResponse;
  clients: CustomerAccountClientsResponse["clients"] | null;
}) {
  const router = useRouter();
  const { held, onVersion } = useHeldVersions({ accounts: settings.version });
  const form = useSettingsForm({ customerAccounts: settings.customerAccounts }, ({ customerAccounts }) =>
    saveVersioned("/customer-account/settings", "PATCH", { customerAccounts, expectedVersion: held.accounts }, "accounts", onVersion));
  const required = form.base.customerAccounts === "REQUIRED";
  const enabled = form.values.customerAccounts !== "DISABLED";
  // Off refuses every sign-in and token refresh in the engine, so turning it off asks first. Turning it on, or any other change, saves at once.
  const [confirmOff, setConfirmOff] = useState(false);
  const turningOff = form.dirty && !enabled;

  const [clients, setClients] = useState<OAuthClient[] | null>(initialClients);
  const [seenClients, setSeenClients] = useState(initialClients);
  if (initialClients !== seenClients) {
    setSeenClients(initialClients);
    setClients(initialClients);
  }

  const [createdSecret, setCreatedSecret] = useState<{ clientId: string; clientSecret: string } | null>(null);
  const [addingOpen, setAddingOpen] = useState(false);
  const [kind, setKind] = useState<CustomerClientKind>("public");
  const [customClientId, setCustomClientId] = useState("");
  const [redirectUrisText, setRedirectUrisText] = useState("");
  const [optionalScopes, setOptionalScopes] = useState<string[]>([]);
  const [addError, setAddError] = useState<string | null>(null);

  const [editingClient, setEditingClient] = useState<OAuthClient | null>(null);
  const [editRedirectsText, setEditRedirectsText] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  const clientAction = useGovernedAction([
    { keyPrefix: "ui-customer-client-create", subject: "registering the storefront client" },
    ...(editingClient
      ? [{ keyPrefix: `ui-customer-client-update-${editingClient.clientId}`, subject: `updating redirects for ${editingClient.clientId}` }]
      : []),
  ]);
  const savingClient = clientAction.busy;

  function openAddDialog() {
    setKind("public");
    setCustomClientId("");
    setRedirectUrisText("");
    setOptionalScopes([]);
    setAddError(null);
    setAddingOpen(true);
  }

  function openEditDialog(client: OAuthClient) {
    setEditingClient(client);
    setEditRedirectsText(client.redirectUris.join("\n"));
    setEditError(null);
  }

  function toggleOptionalScope(scope: string) {
    setOptionalScopes((prev) => (prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope]));
  }

  async function submitNewClient(e: FormEvent) {
    e.preventDefault();
    const built = buildCreateCustomerClientPayload({
      kind,
      redirectUrisText,
      clientId: customClientId,
      optionalScopes,
    });
    if (!built.ok) {
      setAddError(built.error);
      return;
    }
    setAddError(null);
    setCreatedSecret(null);
    const result = await clientAction.run({
      keyPrefix: "ui-customer-client-create",
      fingerprint: JSON.stringify(built.body),
      subject: "registering the storefront client",
      noun: "storefront client",
      call: (idempotencyKey) =>
        callAdminApi<CustomerAccountClientCreateResponse>("/customer-account/clients", {
          method: "POST",
          body: built.body,
          idempotencyKey,
        }),
      ok: null,
    });
    if (!result) return;
    if (result.outcome.kind === "pending" || result.outcome.kind === "unknown") {
      setAddingOpen(false);
      return;
    }
    if (result.outcome.kind !== "done") {
      if (result.outcome.kind === "refused") setAddError(result.outcome.message);
      return;
    }
    const created = result.answer?.data as CustomerAccountClientCreateResponse | undefined;
    if (created) {
      setClients((prev) => [
        ...(prev ?? []),
        {
          clientId: created.clientId,
          redirectUris: created.redirectUris,
          scopes: built.body.scopes,
          public: built.body.public,
          createdAt: new Date().toISOString(),
        },
      ]);
      if (created.clientSecret) {
        setCreatedSecret({ clientId: created.clientId, clientSecret: created.clientSecret });
      }
      clientAction.setFeedback({ kind: "ok", message: `Registered storefront client ${created.clientId}.` });
    } else {
      clientAction.setFeedback({ kind: "ok", message: "Registered storefront client." });
    }
    setAddingOpen(false);
    router.refresh();
  }

  async function submitEditRedirects(e: FormEvent) {
    e.preventDefault();
    if (!editingClient) return;
    const built = buildUpdateCustomerClientPayload(editRedirectsText);
    if (!built.ok) {
      setEditError(built.error);
      return;
    }
    setEditError(null);
    const targetId = editingClient.clientId;
    const result = await clientAction.run({
      keyPrefix: `ui-customer-client-update-${targetId}`,
      fingerprint: JSON.stringify(built.body),
      subject: `updating redirect URIs for ${targetId}`,
      noun: "storefront client",
      call: (idempotencyKey) =>
        callAdminApi<CustomerAccountClientUpdateResponse>(
          `/customer-account/clients/${encodeURIComponent(targetId)}`,
          {
            method: "PATCH",
            body: built.body,
            idempotencyKey,
          },
        ),
      ok: null,
    });
    if (!result) return;
    if (result.outcome.kind === "pending" || result.outcome.kind === "unknown") {
      setEditingClient(null);
      return;
    }
    if (result.outcome.kind !== "done") {
      if (result.outcome.kind === "refused") setEditError(result.outcome.message);
      return;
    }
    const updated = result.answer?.data as CustomerAccountClientUpdateResponse | undefined;
    if (updated) {
      setClients((prev) =>
        prev ? prev.map((item) => (item.clientId === targetId ? { ...item, redirectUris: updated.redirectUris } : item)) : prev,
      );
    }
    clientAction.setFeedback({ kind: "ok", message: `Updated redirect URIs for ${targetId}.` });
    setEditingClient(null);
    router.refresh();
  }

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

      <SectionCard
        title="Storefront connections"
        description="OAuth clients registered to sign customers in to your storefronts."
        actions={
          clients !== null ? (
            <button
              type="button"
              onClick={openAddDialog}
              data-archway-action="cm.customer_account.register_client"
              className={BUTTON_SECONDARY}
            >
              <Plus className="size-3.5" aria-hidden />
              Add storefront client
            </button>
          ) : undefined
        }
      >
        <GovernedFeedback feedback={clientAction.feedback} onStartOver={clientAction.startOver} />
        {createdSecret && (
          <ShownOnce
            label={`Client secret for ${createdSecret.clientId}`}
            value={createdSecret.clientSecret}
            warning="Copy this client secret now. It is shown once and cannot be viewed again."
            codeTestId="customer-client-secret"
            copyLabel="Copy secret"
          />
        )}
        {clients === null ? (
          <p className="text-sm text-muted">We could not load the connected storefronts.</p>
        ) : clients.length === 0 ? (
          <EmptyState
            title="No storefronts connected"
            description="A storefront that signs customers in must be connected before customers can use their accounts there."
          />
        ) : (
          <ul className="divide-y divide-line">
            {clients.map((c) => (
              <li key={c.clientId} className="space-y-2 py-3 first:pt-0 last:pb-0" data-client-id={c.clientId}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-fg">
                        {c.public ? "Public client" : "Confidential client"}
                      </span>
                      <PlainBadge label={c.public ? "Public" : "Confidential"} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs text-muted">Client ID:</span>
                      <code className="break-all font-mono text-xs text-fg" data-testid={`client-id-${c.clientId}`}>
                        {c.clientId}
                      </code>
                      <CopyButton value={c.clientId} label="Copy ID" />
                    </div>
                    <p className="break-all text-xs text-muted">
                      Redirects to <span className="font-mono text-fg">{c.redirectUris.join(", ")}</span>
                    </p>
                    {c.scopes.length > 0 && (
                      <p className="text-xs text-muted">
                        Scopes: <code className="font-mono text-fg">{c.scopes.join(" ")}</code>
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => openEditDialog(c)}
                    aria-label={`Edit redirects for ${c.clientId}`}
                    data-archway-action="cm.customer_account.update_client"
                    className={BUTTON_SECONDARY}
                  >
                    Edit redirects
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <Dialog open={addingOpen} onOpenChange={(open) => { if (!savingClient) setAddingOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add storefront client</DialogTitle>
            <DialogDescription>
              Register an OAuth client for a storefront or app that signs customers in via the Customer Account API.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submitNewClient}>
            <div className="space-y-3 p-4">
              {addError && <p role="alert" className="text-xs text-danger">{addError}</p>}
              <Field id="customer-client-kind" label="Client type">
                <SelectInput
                  id="customer-client-kind"
                  value={kind}
                  onChange={(value) => setKind(value === "confidential" ? "confidential" : "public")}
                  options={[
                    { value: "public", label: "Public client (PKCE — browser or mobile storefront)" },
                    { value: "confidential", label: "Confidential client (server-side — generates a secret)" },
                  ]}
                />
              </Field>
              <Field
                id="customer-client-redirects"
                label="Redirect URIs"
                help="One per line (1 to 20). Use https:// or http://localhost for local development."
              >
                <textarea
                  id="customer-client-redirects"
                  rows={3}
                  value={redirectUrisText}
                  onChange={(e) => setRedirectUrisText(e.target.value)}
                  placeholder={"https://shop.example.com/account/callback\nhttp://localhost:3000/account/callback"}
                  className={TEXTAREA_CLS}
                />
              </Field>
              <Field
                id="customer-client-id"
                label="Custom client ID (optional)"
                help="Leave blank to generate a client ID automatically."
              >
                <TextInput
                  id="customer-client-id"
                  value={customClientId}
                  onChange={setCustomClientId}
                  placeholder="shp_storefront_01"
                  disabled={savingClient}
                />
              </Field>
              <fieldset className="space-y-2 border-t border-line pt-2">
                <legend className="text-xs font-medium text-fg">Additional scopes (optional)</legend>
                <p className="text-xs text-muted">
                  Every client receives <code className="font-mono text-fg">openid email customer-account-api:full</code>.
                </p>
                {OPTIONAL_CUSTOMER_CLIENT_SCOPES.map((item) => (
                  <label key={item.scope} className="flex cursor-pointer items-start gap-2 text-xs text-fg">
                    <input
                      type="checkbox"
                      checked={optionalScopes.includes(item.scope)}
                      onChange={() => toggleOptionalScope(item.scope)}
                      className="mt-0.5 size-4 accent-[var(--color-primary)]"
                    />
                    <span>
                      <span className="font-medium">{item.label}</span>{" "}
                      <code className="font-mono text-muted">({item.scope})</code>
                      <span className="block text-muted">{item.help}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </div>
            <DialogFooter>
              <button type="button" onClick={() => setAddingOpen(false)} disabled={savingClient} className={BUTTON_SECONDARY}>
                Cancel
              </button>
              <button type="submit" disabled={savingClient} data-archway-action="cm.customer_account.register_client" className={BUTTON_PRIMARY}>
                {savingClient ? "Registering…" : "Register client"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editingClient)} onOpenChange={(open) => { if (!savingClient && !open) setEditingClient(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit redirect URIs</DialogTitle>
            <DialogDescription>
              Update the allowed OAuth callback addresses for{" "}
              <code className="font-mono text-fg">{editingClient?.clientId}</code>.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submitEditRedirects}>
            <div className="space-y-3 p-4">
              {editError && <p role="alert" className="text-xs text-danger">{editError}</p>}
              <Field
                id="edit-customer-client-redirects"
                label="Redirect URIs"
                help="One per line (1 to 20). Use https:// or http://localhost for local development."
              >
                <textarea
                  id="edit-customer-client-redirects"
                  rows={4}
                  value={editRedirectsText}
                  onChange={(e) => setEditRedirectsText(e.target.value)}
                  className={TEXTAREA_CLS}
                />
              </Field>
            </div>
            <DialogFooter>
              <button type="button" onClick={() => setEditingClient(null)} disabled={savingClient} className={BUTTON_SECONDARY}>
                Cancel
              </button>
              <button type="submit" disabled={savingClient} data-archway-action="cm.customer_account.update_client" className={BUTTON_PRIMARY}>
                {savingClient ? "Saving…" : "Save redirects"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
