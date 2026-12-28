"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FooterTarget = createContext<HTMLDivElement | null>(null);

export function DecisionActions({ children }: { children: ReactNode }) {
  const footer = useContext(FooterTarget);
  return footer ? createPortal(children, footer) : children;
}

export function ReviewPanel({ id, title, closeHref, footer, pending, children }: {
  id: string; title: string; closeHref: string; footer: ReactNode; pending: boolean; children: ReactNode;
}) {
  const router = useRouter();
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  return (
    <SidePanel footer={pending ? <div ref={setTarget} /> : footer} recordKey={id} title={title} onClose={() => router.replace(closeHref, { scroll: false })}>
      <FooterTarget.Provider value={target}>{children}</FooterTarget.Provider>
    </SidePanel>
  );
}
