"use client";

import Link from "next/link";
import { useFrameSlots } from "../../../components/frame-page.tsx";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useEffect, useState, type ReactNode } from "react";

type Result = { keptId: string; keptName: string; removedName: string; moved: string[] };
export const AnnounceMerge = createContext<((result: Result) => void) | null>(null);

export function CustomerResults({ children }: { children: ReactNode }) {
  const [result, setResult] = useState<Result | null>(null);
  const path = usePathname();
  const router = useRouter();
  const { setNotice, isShadowStore } = useFrameSlots();
  const useNotice = Boolean(setNotice && !isShadowStore);
  useEffect(() => {
    if (!result || !useNotice || path !== "/customers" || !setNotice) return;
    setNotice({
      lead: "Customers merged",
      onDismiss: () => setResult(null),
      text: `Kept ${result.keptName}.`,
      action: { label: "Open customer", onSelect: () => router.push(`/customers/${result.keptId}`) },
    });
    return () => setNotice(null);
  }, [path, result, router, setNotice, useNotice]);
  useEffect(() => () => {
    if (path === "/customers") setResult(null);
  }, [path]);
  return (
    <AnnounceMerge.Provider value={setResult}>
      {path === "/customers" && result && !useNotice && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
          <strong>Customers merged</strong>
          <span>Kept {result.keptName}.</span>
          <Link className="ml-auto rounded border border-line bg-surface px-3 py-1.5" href={`/customers/${result.keptId}`}>Open customer</Link>
          <button type="button" onClick={() => setResult(null)}>Dismiss</button>
        </div>
      )}
      {children}
    </AnnounceMerge.Provider>
  );
}
