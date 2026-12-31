"use client";

import { expandDetails } from "../../../../components/expand-details.ts";
import { Disclosure } from "@archwayai/ui/ui";
import { ShippingEditor } from "./shipping-editor.tsx";

// Add, edit and delete a custom fulfillment service. Each runs one governed write through the server action; a write that waits for an owner keeps the
// dialog open with a link to the approval request, and a refusal keeps it open with the engine's words.
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CheckboxRow, Field, SaveNotice, TextInput, type SaveOutcome } from "../../../../components/settings-kit.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { fulfillmentServiceAction } from "./fulfillment-services-actions.ts";
import {
  CALLBACK_MAX, EMPTY_SERVICE_FORM, NAME_MAX, createBody, serviceFormFor, updateBody, validateServiceForm,
  type FulfillmentServiceView, type ServiceForm,
} from "./fulfillment-services-model.ts";

export function useShippingWrite<Op>(onDone: () => void, send: (op: Op) => Promise<SaveOutcome>) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  async function run(op: Op) {
    setBusy(true);
    setOutcome(null);
    try {
      const result = await send(op).catch((): SaveOutcome => ({ kind: "error", message: "The store did not confirm the change, and it may have been saved. Reload the page to check before you try again.", fields: {} }));
      setOutcome(result);
      if (result.kind === "saved") { router.refresh(); onDone(); }
    } finally {
      setBusy(false);
    }
  }
  return { busy, outcome, run, reload: () => router.refresh() };
}

export function ActionDialog({ confirmation, open, onOpenChange, title, action, submitLabel, busyLabel, busy, outcome, onReload, danger, onSubmit, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; action: string; submitLabel: string; busyLabel: string; busy: boolean;
  confirmation?: boolean; outcome: SaveOutcome | null; onReload: () => void; danger?: boolean; onSubmit: () => void; children: ReactNode;
}) {
  const pending = outcome?.kind === "approval";
  if (!danger && !confirmation) {
    return open ? <ShippingEditor title={title} action={action} submitLabel={busy ? (busyLabel ?? "Saving…") : submitLabel}
      busy={busy} pending={pending} onSubmit={onSubmit} onOpenChange={onOpenChange}
      noValidate notice={<SaveNotice outcome={outcome?.kind === "saved" ? null : outcome} onReload={onReload} />}>
      {children}
    </ShippingEditor> : null;
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); if (!busy && !pending) onSubmit(); }}>
          <div className="space-y-3">
            <SaveNotice outcome={outcome?.kind === "saved" ? null : outcome} onReload={onReload} />
            {!pending && children}
          </div>
          <DialogFooter className="flex-wrap">
            {pending ? <Button type="button" onClick={() => onOpenChange(false)}>Done</Button> : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="submit" variant={danger ? "destructive" : "default"} data-archway-action={action} disabled={busy}>{busy ? busyLabel : submitLabel}</Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Create a service, or edit one. The edit form never holds the current callback: it stays as it is unless the reader types a new one or removes it. */
export function ServiceDialog({ open, onOpenChange, service }: { open: boolean; onOpenChange: (open: boolean) => void; service?: FulfillmentServiceView | undefined }) {
  const id = useId();
  const close = () => onOpenChange(false);
  const write = useShippingWrite(close, fulfillmentServiceAction);
  const [form, setForm] = useState<ServiceForm>(service ? serviceFormFor(service) : EMPTY_SERVICE_FORM);
  const [errors, setErrors] = useState<Partial<Record<keyof ServiceForm, string>>>({});
  // One key per distinct request, so sending the same service again after a lost answer is not applied twice.
  const key = useRef<{ request: string; key: string } | null>(null);
  const set = <K extends keyof ServiceForm>(name: K, value: ServiceForm[K]) => { setForm((f) => ({ ...f, [name]: value })); setErrors((e) => ({ ...e, [name]: undefined })); };
  const engineErrors = write.outcome?.kind === "error" ? write.outcome.fields : {};
  const errorOf = (name: keyof ServiceForm) => errors[name] ?? engineErrors[name];

  function submit() {
    const found = validateServiceForm(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    if (service) {
      if (!updateBody(service, form)) return close();
      return void write.run({ kind: "update", service, form });
    }
    const request = JSON.stringify(createBody(form));
    if (key.current?.request !== request) key.current = { request, key: crypto.randomUUID() };
    void write.run({ kind: "create", form, idempotencyKey: key.current.key });
  }

  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title={service ? "Edit fulfillment service" : "Add fulfillment service"}
      action={service ? "cm.fulfillment_service.update" : "cm.fulfillment_service.create"} submitLabel={service ? "Save" : "Add service"} busyLabel="Saving…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} onSubmit={submit}>
      <Field id={`${id}-name`} label="Name" help={service ? `Handle ${service.handle} stays the same when you rename.` : "The handle is made from the name."} error={errorOf("name")}>
        <TextInput id={`${id}-name`} value={form.name} placeholder="Acme Fulfillment" error={errorOf("name")} onChange={(v) => set("name", v.slice(0, NAME_MAX + 1))} />
      </Field>
      <CheckboxRow id={`${id}-tracking`} checked={form.trackingSupport} onChange={(v) => set("trackingSupport", v)} label="Tracks shipments" help="The service adds tracking to the fulfillments it creates." />
      <CheckboxRow id={`${id}-optin`} checked={form.fulfillmentOrdersOptIn} onChange={(v) => set("fulfillmentOrdersOptIn", v)} label="Accepts fulfillment requests" help="Orders at its location can be submitted to it." />
      <Disclosure summary="For developers" openOnError ref={expandDetails(!!errorOf("callbackUrl"))}>
        <div className="space-y-3">
          <Field id={`${id}-callback`} label={service ? "New fulfillment request address" : "Fulfillment request address"}
            help={service
              ? `${service.hasCallback ? `Current: ${service.maskedCallbackUrl ?? "set"}.` : "Not set."} Leave blank to keep the current callback URL. An https address without a user name or password.`
              : "Where fulfillment requests are sent. An https address without a user name or password."}
            error={errorOf("callbackUrl")}>
            <TextInput id={`${id}-callback`} type="url" value={form.callbackUrl}
              placeholder={service ? "Leave blank to keep the current callback URL" : "https://3pl.example.com/archway"} error={errorOf("callbackUrl")}
              onChange={(v) => set("callbackUrl", v.slice(0, CALLBACK_MAX + 1))} />
          </Field>
          {service?.hasCallback && !form.callbackUrl.trim() && (
            <CheckboxRow id={`${id}-remove-callback`} checked={form.removeCallback} onChange={(v) => set("removeCallback", v)} label="Remove the callback URL"
              help="Fulfillment requests are no longer sent to this service." />
          )}
        </div>
      </Disclosure>
    </ActionDialog>
  );
}

/** Deletes a service after a confirmation. Its location is deactivated with it. */
export function DeleteServiceDialog({ open, onOpenChange, service }: { open: boolean; onOpenChange: (open: boolean) => void; service: FulfillmentServiceView }) {
  const write = useShippingWrite(() => onOpenChange(false), fulfillmentServiceAction);
  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title="Delete fulfillment service" action="cm.fulfillment_service.delete" submitLabel="Delete" busyLabel="Deleting…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} danger onSubmit={() => void write.run({ kind: "delete", id: service.id })}>
      <p className="text-sm">{`Delete ${service.name}? Its location is deactivated and orders can no longer be submitted to it.`}</p>
    </ActionDialog>
  );
}
