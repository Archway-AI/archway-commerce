"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

type VersionCtx = {
  version: number;
  setVersion: (next: number) => void;
};

const RecordVersionContext = createContext<VersionCtx | null>(null);

export function RecordVersionProvider({
  initialVersion,
  syncOnRefresh = true,
  children,
}: {
  initialVersion: number;
  syncOnRefresh?: boolean;
  children: ReactNode;
}) {
  const [version, setVersion] = useState(initialVersion);
  const [seen, setSeen] = useState(initialVersion);
  if (syncOnRefresh && initialVersion !== seen) {
    setSeen(initialVersion);
    setVersion((cur) => Math.max(cur, initialVersion));
  }
  return <RecordVersionContext.Provider value={{ version, setVersion }}>{children}</RecordVersionContext.Provider>;
}

/** Uses the shared RecordVersionProvider when present, otherwise local state synced with initialVersion. */
export function useRecordVersion(initialVersion: number): [number, (next: number) => void] {
  const ctx = useContext(RecordVersionContext);
  const [local, setLocal] = useState(initialVersion);
  const [seen, setSeen] = useState(initialVersion);
  if (initialVersion !== seen) {
    setSeen(initialVersion);
    setLocal((cur) => Math.max(cur, initialVersion));
  }
  if (ctx) return [ctx.version, ctx.setVersion];
  return [local, setLocal];
}
