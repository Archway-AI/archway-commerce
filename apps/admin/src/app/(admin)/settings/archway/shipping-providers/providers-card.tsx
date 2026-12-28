"use client";

// Settings > Archway Commerce > Shipping providers: the shop's own carrier tracking (ShipEngine, EasyPost) and 3PL (ShipBob, ShipStation) accounts.
// Plain settings save together through PATCH /settings; each sealed credential is write-only (providers-secret-field.tsx). Inbound webhook addresses
// are shown ready to copy and never carry a token.
import Link from "next/link";
import type { ReactNode } from "react";
import { CopyButton } from "../../../../../components/shown-once.tsx";
import { Field, SaveNotice, SelectInput, TextInput, saveSettings, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { SectionCard, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import {
  SECRETS, SHIPPING_METHOD_MAX, TRACKING_LABELS, formFrom, insecureOrigin, providerSettingsPatch, trackingOptions, validateProviderForm, webhookEndpoint,
  type ProviderForm, type ProvidersView, type WebhookProvider,
} from "./providers-model.ts";
import { SecretField } from "./providers-secret-field.tsx";

/** A provider's inbound webhook address. Copy-ready only with the engine's public origin; otherwise it says where to set that. */
export function WebhookEndpoint({ view, provider, note }: { view: ProvidersView; provider: WebhookProvider; note?: ReactNode }) {
  if (!view.orgId) return null;
  const url = webhookEndpoint(view.origin, provider, view.orgId);
  return (
    <div className="space-y-1" data-webhook={provider}>
      <p className="text-xs font-medium text-fg">Webhook URL</p>
      {insecureOrigin(view.origin) && (
        <p role="note" className="text-xs text-warning" data-insecure-origin>
          This address uses plain http. Configure HTTPS for the engine public URL before using ?token= webhooks in production: the token would be sent unencrypted.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 break-all rounded-[var(--radius-sm)] bg-hover px-2 py-1 font-mono text-xs text-fg">{url}</code>
        {view.origin && <CopyButton value={url} label="Copy URL" />}
      </div>
      {!view.origin && (
        <p className="text-xs text-muted">Set the engine public URL in <Link href="/settings/archway/hosting" className="underline underline-offset-4">Hosting and URLs</Link> to get the full address.</p>
      )}
      {note && <p className="text-xs text-muted">{note}</p>}
    </div>
  );
}

function Secrets({ view, provider, canWrite }: { view: ProvidersView; provider: WebhookProvider; canWrite: boolean }) {
  return (
    <div className="divide-y divide-line">
      {SECRETS[provider].map((spec) => <SecretField provider={provider} key={spec.name} spec={spec} isSet={view.secrets[spec.name] ?? false} ignored={view.ignored[spec.name]} canWrite={canWrite} />)}
    </div>
  );
}

function Provider({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-[var(--radius-md)] border border-line p-3">
      <div>
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        <p className="mt-0.5 text-xs text-muted">{description}</p>
      </div>
      {children}
    </div>
  );
}

export function ProvidersCard({ view, canWrite }: { view: ProvidersView; canWrite: boolean }) {
  const form = useSettingsForm<ProviderForm>(formFrom(view), async (current, changed) => {
    const fields = validateProviderForm(current);
    if (Object.keys(fields).length) return { kind: "error", message: "Fix the highlighted fields.", fields };
    const body = providerSettingsPatch(current, changed);
    return body ? saveSettings("/settings", "PATCH", body) : { kind: "saved" };
  });
  const tracking = form.values["shipping.trackingProvider"];
  const text = (name: keyof ProviderForm, label: string, help: string, placeholder?: string) => {
    const id = `provider-${name.replace(".", "-")}`;
    return (
      <Field id={id} label={label} help={help} error={form.fieldErrors[name]}>
        <TextInput id={id} value={form.values[name]} placeholder={placeholder} disabled={!canWrite || form.busy} error={form.fieldErrors[name]} onChange={(v) => form.set(name, v)} />
      </Field>
    );
  };

  return (
    <SectionCard id="shipping-providers" title="Carrier tracking and 3PL accounts" description="Connect your own carrier tracking and 3PL accounts. Credentials are stored encrypted and are never shown again.">
      {!canWrite && <p role="status" className="text-xs text-muted">You can see which providers are set up. Only a store owner or staff member can change them.</p>}
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <p className="text-sm">Live rate provider: {view.rateProvider ? TRACKING_LABELS[view.rateProvider] : "Not specified"}. Changing tracking does not change rate quotes.</p>
      <Provider title="Carrier tracking" description="Shipment tracking updates from ShipEngine or EasyPost, polled with your API key and pushed to the webhook URL.">
        <Field id="provider-tracking" label="Tracking provider" error={form.fieldErrors["shipping.trackingProvider"]}>
          {canWrite
            ? <SelectInput id="provider-tracking" value={tracking} options={trackingOptions(view.trackingProvider)} onChange={(v) => form.set("shipping.trackingProvider", v)} />
            : <p id="provider-tracking" className="text-sm text-fg">{TRACKING_LABELS[view.trackingProvider]}</p>}
        </Field>
        {tracking === "archway_shipping" && (
          <p className="text-xs text-muted">Archway Shipping reports tracking for you, with no credentials to add. Manage it in <Link href="/settings/shipping" className="underline underline-offset-4">Shipping and delivery</Link>.</p>
        )}
        {tracking === "shipengine" && (
          <>
            <Secrets view={view} provider="shipengine" canWrite={canWrite} />
            <WebhookEndpoint view={view} provider="shipengine" note="Direct RSA-SHA256 verification is not supported yet: send ShipEngine through a relay that signs the raw body with your webhook signing secret." />
          </>
        )}
        {tracking === "easypost" && (
          <>
            <Secrets view={view} provider="easypost" canWrite={canWrite} />
            <WebhookEndpoint view={view} provider="easypost" />
          </>
        )}
      </Provider>

      <Provider title="ShipBob" description="Fulfillments with the provider shipbob go to ShipBob with your API token. ShipBob's shipment updates come back to the webhook URL.">
        <Secrets view={view} provider="shipbob" canWrite={canWrite} />
        <div className="grid gap-3 sm:grid-cols-2">
          {text("shipping.shipbobChannelId", "Channel ID", "Only when your token reaches more than one channel. Letters, digits, hyphens and underscores.")}
          {text("shipping.shipbobShippingMethod", "Shipping method", `The method new orders ask for, up to ${SHIPPING_METHOD_MAX} characters. Standard when empty.`, "Standard")}
        </div>
        <WebhookEndpoint view={view} provider="shipbob" />
      </Provider>

      <Provider title="ShipStation" description="Fulfillments with the provider shipstation go to ShipStation with your API key and secret. SHIP_NOTIFY updates come back to the webhook URL.">
        <Secrets view={view} provider="shipstation" canWrite={canWrite} />
        <WebhookEndpoint view={view} provider="shipstation" note={
          <>Two separate secrets verify a delivery, and neither is accepted in place of the other. ShipStation&rsquo;s native webhook adds <code className="font-mono">?token=</code> with your callback token to this URL. A signing relay instead signs the raw body with the relay signing secret in <code className="font-mono">x-archway-shipping-signature</code>.</>
        } />
      </Provider>

      {canWrite && form.dirty && (
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={form.busy} onClick={form.discard} className={secondaryButton}>Discard</button>
          <button type="button" disabled={form.busy} onClick={() => void form.submit()} data-archway-action="cm.shop.settings_update" className={primaryButton}>{form.busy ? "Saving…" : "Save"}</button>
        </div>
      )}
    </SectionCard>
  );
}
