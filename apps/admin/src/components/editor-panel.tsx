"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { LeaveGuard, requestLeave } from "./save-bar.tsx";

export function EditorPanel({ title, back, dirty = false, busy = false, children, footer }: {
  title: string;
  back: string;
  dirty?: boolean;
  busy?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const router = useRouter();
  return (
    <SidePanel title={title} onClose={() => { if (!busy) requestLeave(() => router.push(back)); }} footer={footer}>
      <LeaveGuard dirty={dirty} />
      <div className="space-y-4">{children}</div>
    </SidePanel>
  );
}
