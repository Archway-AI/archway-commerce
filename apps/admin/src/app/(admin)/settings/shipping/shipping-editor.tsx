"use client";

import { useId, useState, type ReactNode } from "react";
import { SidePanel } from "@archwayai/ui/ui";
import { Button } from "../../../../components/ui/button.tsx";
import { LeaveGuard, requestLeave } from "../../../../components/save-bar.tsx";

export function ShippingEditor({ title, action, submitLabel, busy, pending, onSubmit, onOpenChange, children, notice, noValidate }: {
  title: string; action: string; submitLabel: string; busy: boolean; pending: boolean;
  onSubmit: () => void; onOpenChange: (open: boolean) => void; children: ReactNode; notice: ReactNode; noValidate?: boolean;
}) {
  const id = useId();
  const [changed, setChanged] = useState(false);
  const close = () => { if (!busy) requestLeave(() => onOpenChange(false)); };
  return (
    <SidePanel title={title} onClose={close} footer={pending ? <Button onClick={close}>Done</Button> :
      <div className="flex w-full flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="submit" form={id} data-archway-action={action} disabled={busy}>{submitLabel}</Button>
      </div>}>
      <LeaveGuard dirty={changed && !pending} />
      {notice}
      {!pending && <form id={id} noValidate={noValidate} className="space-y-4" onChange={() => setChanged(true)}
        onSubmit={event => { event.preventDefault(); if (!busy) onSubmit(); }}>
        {children}
      </form>}
    </SidePanel>
  );
}
