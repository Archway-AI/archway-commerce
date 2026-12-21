"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { settingsWrite, type SettingsRetry, type SettingsWriteResult, type UserError } from "../lib/settings-write.ts";

export type SettingsNotice =
  | { kind: "ok"; message: string }
  | { kind: "pending"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

/** The plain-language notice for a write result, or null for a success that needs none. */
export function noticeFrom(result: SettingsWriteResult<unknown>): SettingsNotice | null {
  switch (result.kind) {
    case "ok": return null;
    case "pending": return { kind: "pending", message: "Needs approval from an owner. Nothing has changed yet." };
    case "conflict": return { kind: "conflict", message: result.message };
    case "error": return { kind: "error", message: result.message };
  }
}

/**
 * Runs one governed write with a busy flag, a notice and the engine's field errors. On success it refreshes the server data and returns the result,
 * so a dialog can close or the screen can move on; on approval-needed, conflict or error it returns the result and leaves the screen as it was.
 */
export function useSettingsWrite(retry?: SettingsRetry) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<SettingsNotice | null>(null);
  const [errors, setErrors] = useState<UserError[]>([]);

  const run = useCallback(
    async <T,>(path: string, options: { method?: string; body?: unknown } = {}, success?: string): Promise<SettingsWriteResult<T>> => {
      setBusy(true);
      setNotice(null);
      setErrors([]);
      try {
        const result = await settingsWrite<T>(path, options, retry);
        const next = noticeFrom(result);
        if (next) setNotice(next);
        else if (success) setNotice({ kind: "ok", message: success });
        if (result.kind === "error") setErrors(result.userErrors);
        if (result.kind === "ok") router.refresh();
        return result;
      } finally {
        setBusy(false);
      }
    },
    [router, retry],
  );

  return { run, busy, notice, setNotice, errors };
}
