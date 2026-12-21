"use client";

// Send test (Email delivery) and Test connection (Media): one request, and the answer in plain words.
import { NoticeBanner, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";

type Check = "email" | "media";
const CHECKS = {
  email: { path: "/settings-pages/email/test-send", label: "Send test email", done: (b: { sent?: boolean; to?: string }) => (b.sent ? `Test email sent to ${b.to}.` : "Email is set to write to the log, so nothing was sent.") },
  media: { path: "/settings-pages/media/test-connection", label: "Test connection", done: (b: { deleted?: boolean }) => (b.deleted === false ? "Connected. A test file was stored; this storage cannot delete it, so it stays." : "Connected. A test file was stored and deleted.") },
} as const;

export function CheckButton({ check, disabled }: { check: Check; disabled?: boolean }) {
  const write = useSettingsWrite();
  const { path, label, done } = CHECKS[check];
  async function run() {
    const result = await write.run<{ sent?: boolean; to?: string; deleted?: boolean }>(path, {});
    if (result.kind === "ok") write.setNotice({ kind: "ok", message: done(result.data ?? {}) });
  }
  return (
    <div className="space-y-2">
      <button type="button" onClick={run} disabled={write.busy || disabled} className={secondaryButton}>{write.busy ? "Checking…" : label}</button>
      <NoticeBanner notice={write.notice} />
    </div>
  );
}
