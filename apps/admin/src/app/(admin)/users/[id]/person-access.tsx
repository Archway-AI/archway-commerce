"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { SettingsFrame, SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { GovernedFeedback, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { useConfirmedWrite } from "../../../../components/use-confirmed-write.ts";
import type { KeyRecord } from "../../../../lib/engine-types.ts";
import { ROLE_PRESETS, accessBody, choiceOf, customRefusal, type AccessChoice, type Scope } from "../../../../lib/staff-roles.ts";
import { AccessEditor } from "../access-editor.tsx";

export function PersonAccess({ person, protectedReason, storeName }: { person: KeyRecord; storeName?: string | undefined; protectedReason: string }) {
  const router = useRouter();
  const write = useConfirmedWrite();
  const scopes = person.scopes as Scope[];
  const initial = { choice: choiceOf(person.permissionMode ?? "legacy_all", scopes), scopes };
  const [draft, edit] = useState<{ choice: AccessChoice; scopes: Scope[] } | null>(null);
  const values = draft ?? initial;
  const dirty = JSON.stringify(values) !== JSON.stringify(initial);
  const [feedback, report] = useState<ActionFeedback | null>(null);
  const [confirm, ask] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(remove: boolean) {
    if (busy || protectedReason) return;
    const error = !remove && customRefusal(values.choice, values.scopes);
    if (error) return report({ kind: "error", message: error });
    setBusy(true);
    const result = await write<{ revoked?: number; changed?: boolean }>(`/keys/${person.id}/${remove ? "revoke" : "access"}`, {
      method: "POST", body: remove ? {} : accessBody(values.choice, values.scopes),
    });
    setBusy(false);
    ask(false);
    if (result.pending) return report({ kind: "pending", ...result.pending });
    if (!result.ok) return report({ kind: "error", message: result.error ?? "Access could not be confirmed." });
    report({ kind: "ok", message: remove ? (result.data?.revoked === 0 ? "No credentials removed." : "Access removed.") :
      result.data?.changed === false ? "Access unchanged." :
        `Access saved for ${person.display} (${values.choice === "custom" ? "Custom scopes" : ROLE_PRESETS[values.choice].label}).` });
    edit(null);
    router.refresh();
  }
  return <SettingsFrame title={person.display} back={{ label: "People and access", href: "/users" }}
    actions={!protectedReason && <button className={secondaryButton} disabled={busy || dirty} onClick={() => ask(true)}>Remove access</button>}>
    <GovernedFeedback feedback={feedback} />
    {protectedReason && <p className="text-sm">{protectedReason}</p>}
    {person.role === "staff" ? <>
      <SaveBar dirty={dirty} alwaysVisible={!protectedReason} saving={busy} onSave={() => void submit(false)}
        onDiscard={() => edit(null)} action="cm.key.access_set" />
      <AccessEditor detail storeName={storeName} {...values} disabled={busy || !!protectedReason} onChange={(choice, next) => edit({ choice, scopes: next })} />
    </> : <SectionCard title="Access">Owner</SectionCard>}
    <ConfirmDialog open={confirm} onOpenChange={ask} title={`Remove access for ${person.display}?`}
      description="Sign-in and agent keys acting for this person stop working immediately. This cannot be undone."
      danger busy={busy} confirmLabel="Remove access" onConfirm={() => void submit(true)} />
  </SettingsFrame>;
}
