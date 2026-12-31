"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { SubscriptionContractActions } from "./subscription-actions.tsx";

export function ContractPanel({ title, children, ...contract }: {
  title: string;
  children: ReactNode;
  contractId: string;
  status: string;
  principalName: string;
}) {
  const router = useRouter();
  const [confirmCancel, setConfirmCancel] = useState(false);
  function close() {
    if (confirmCancel) setConfirmCancel(false);
    else router.push("/subscriptions");
  }
  return (
    <SidePanel title={title} onClose={close} footer={<div className="flex flex-wrap items-center gap-2">
      <button type="button" className="rounded border border-line px-3 py-1 text-[13px] font-medium" onClick={close}>Done</button>
      <SubscriptionContractActions {...contract} confirmCancel={confirmCancel} setConfirmCancel={setConfirmCancel} />
    </div>}>
      <div className="space-y-5 text-sm">{children}</div>
    </SidePanel>
  );
}
