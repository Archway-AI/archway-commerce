"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { invWrite, type InvWriteResult } from "../../lib/inv/client.ts";
import { noticeFrom, type Notice } from "./notices.tsx";

/**
 * Runs one governed write with a busy flag and a notice. On success it refreshes the server data and returns the result,
 * so a dialog can close; on approval-needed, conflict or error it returns the result and leaves the screen as it was.
 */
export function useInvWrite() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const run = useCallback(
    async <T,>(path: string, options: { method?: string; body?: unknown } = {}, success?: string): Promise<InvWriteResult<T>> => {
      setBusy(true);
      setNotice(null);
      try {
        const result = await invWrite<T>(path, options);
        const next = noticeFrom(result);
        if (next) setNotice(next);
        else if (success) setNotice({ kind: "ok", message: success });
        if (result.kind === "ok") router.refresh();
        return result;
      } finally {
        setBusy(false);
      }
    },
    [router],
  );

  return { run, busy, notice, setNotice };
}
