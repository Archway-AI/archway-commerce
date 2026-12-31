"use client";

// Send test (Email delivery) and Test connection (Media): one request, and the answer in plain words.
import { useRef } from "react";
import { unknownOutcomeMessage } from "../../../../../lib/settings-write.ts";
import { NoticeBanner, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";

type Check = "email" | "media";
const CHECKS = {
  email: { path: "/settings-pages/email/test-send", label: "Send test email" },
  media: { path: "/settings-pages/media/test-connection", label: "Test connection" },
} as const;

type Reply = { sent?: boolean; provider?: string; to?: string; ok?: boolean; deleted?: boolean };
const UNCONFIRMED = "The test email may have been sent. Check the inbox before trying again.";

export function checkResult(check: Check, reply: Reply) {
  if (check === "email") {
    if (reply.sent && reply.to) return { kind: "ok", message: `Test email sent to ${reply.to}.` } as const;
    if (reply.sent === false && reply.provider === "log") return { kind: "ok", message: "Email is set to write to the log, so nothing was sent." } as const;
    return { kind: "error", message: UNCONFIRMED } as const;
  }
  if (!reply.ok || typeof reply.deleted !== "boolean") return { kind: "error", message: "The storage test was not confirmed." } as const;
  return { kind: "ok", message: reply.deleted ? "Connected. A test file was stored and deleted." : "Connected. A test file was stored. This storage cannot delete it, so it stays." } as const;
}

export function CheckButton({ check, disabled }: { check: Check; disabled?: boolean }) {
  const write = useSettingsWrite();
  const sending = useRef(false);
  const { path, label } = CHECKS[check];
  async function run() {
    if (sending.current) return;
    sending.current = true;
    try {
      const result = await write.run<Reply>(path, {});
      if (result.kind === "ok") write.setNotice(checkResult(check, result.data ?? {}));
      if (check === "email" && result.kind === "error" && result.message === unknownOutcomeMessage(false)) {
        write.setNotice({ kind: "error", message: UNCONFIRMED });
      }
    } finally { sending.current = false; }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" onClick={run} disabled={write.busy || disabled} className={secondaryButton}>{write.busy ? "Checking…" : label}</button>
      {write.notice?.kind === "error" && write.notice.message === UNCONFIRMED
        ? <><p role="alert" className="flex items-center gap-2 text-xs text-muted"><span className="size-1.5 rounded-full bg-warning" />Delivery unconfirmed</p>
          <p className="w-full text-xs text-muted">{UNCONFIRMED}</p></>
        : <NoticeBanner notice={write.notice} />}
    </div>
  );
}
