"use client";

// Settings > Shipping and delivery > Custom fulfillment services: the shop's FulfillmentServices (Shopify 2026-10), each with its own location.
import Link from "next/link";
import { useState } from "react";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import { DeleteServiceDialog, ServiceDialog } from "./fulfillment-services-dialogs.tsx";
import type { FulfillmentServiceView } from "./fulfillment-services-model.ts";
import { RowMenu } from "./shipping-dialogs.tsx";

export function ServiceRow({ service, canWrite }: { service: FulfillmentServiceView; canWrite: boolean }) {
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <li className="flex items-start justify-between gap-3 px-3 py-2.5" data-service={service.id}>
      <div className="min-w-0 space-y-0.5">
        <p className="flex flex-wrap items-center gap-2 break-words text-sm font-medium text-fg">
          {service.name}
          {!service.active && <StatusBadge label="Inactive" tone="neutral" />}
          {service.managedByApp && <StatusBadge label="Managed by an app" tone="info" />}
        </p>
        <p className="break-all font-mono text-xs text-muted">{service.handle}</p>
        <p className="text-xs text-muted">
          {`Tracking ${service.trackingSupport ? "provided" : "not provided"} · Fulfillment requests ${service.fulfillmentOrdersOptIn ? "accepted" : "off"} · `}
          <Link href={`/settings/locations/${encodeURIComponent(service.locationId)}`} className="underline underline-offset-4">Location</Link>
        </p>
        <p className="break-all text-xs text-muted" data-callback={service.hasCallback ? "set" : "none"}>{`Callback: ${service.hasCallback ? (service.maskedCallbackUrl ?? "Set") : "Not set"}`}</p>
      </div>
      {canWrite && (
        <RowMenu label={`Actions for ${service.name}`} items={[
          { label: "Edit service", onSelect: () => setDialog("edit") },
          { label: "Delete service", destructive: true, onSelect: () => setDialog("delete") },
        ]} />
      )}
      {dialog === "edit" && <ServiceDialog open onOpenChange={close} service={service} />}
      {dialog === "delete" && <DeleteServiceDialog open onOpenChange={close} service={service} />}
    </li>
  );
}

export function FulfillmentServicesCard({ services, canWrite }: { services: readonly FulfillmentServiceView[] | null; canWrite: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <SectionCard id="fulfillment-services" title="Custom fulfillment services"
      description="Third-party warehouses that fulfill orders from their own location. Fulfillment requests are sent to the callback URL."
      actions={canWrite && services !== null ? <button type="button" onClick={() => setAdding(true)} className={secondaryButton}>Add fulfillment service</button> : undefined}>
      {services === null ? (
        <p role="alert" className="text-xs text-muted">Fulfillment services could not be loaded, or your role cannot see them.</p>
      ) : services.length === 0 ? (
        <p className="text-xs text-muted">No fulfillment services yet.</p>
      ) : (
        <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
          {services.map((service) => <ServiceRow key={service.id} service={service} canWrite={canWrite} />)}
        </ul>
      )}
      {adding && <ServiceDialog open onOpenChange={setAdding} />}
    </SectionCard>
  );
}
