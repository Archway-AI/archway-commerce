"use client";

// One sealed shipping credential: whether it is stored, and a write-only box to replace it. The value is never read back; what was typed leaves the
// page's state the moment it is submitted (or cleared), and only travels in POST /settings/secrets's body.
import { SidePanel } from "@archwayai/ui/ui";
import { LeaveGuard } from "../../../../../components/save-bar.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { Field, SelectInput, SaveNotice, saveSettings, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { Pill, inputClass, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { SECRET_MAX, secretStatus, secretSubmission, type SecretSpec } from "./providers-model.ts";

/** What the draft becomes on submit: always gone, except an empty box, which holds nothing and stays open to say why. */
export const draftAfterSubmit = (typed: string): string | null => (typed.trim() ? null : "");

export function SecretField({ provider, spec, isSet, ignored, canWrite }: { provider?: string; spec: SecretSpec; isSet: boolean; ignored: string | undefined; canWrite: boolean }) {
  const router = useRouter();
  const id = useId();
  const easyPost = spec.name === "shipping.easypostApiKey";
  const [mode, setMode] = useState<"test" | "live">("test");
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const status = secretStatus(isSet, ignored);
  const providerName = ({ shipengine: "ShipEngine", easypost: "EasyPost", shipbob: "ShipBob", shipstation: "ShipStation" } as Record<string, string>)[provider ?? ""] ?? provider ?? "Provider";
  const what = spec.label.toLowerCase();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (draft === null || busy) return;
    const check = secretSubmission(spec.name, draft, easyPost ? mode : undefined);
    setDraft(check.ok ? draftAfterSubmit(draft) : "");
    if (!check.ok) return setProblem(check.error);
    setProblem(null);
    setOutcome(null);
    setBusy(true);
    try {
      const result = await saveSettings("/settings/secrets", "POST", check.body, crypto.randomUUID());
      setOutcome(result);
      if (result.kind === "saved") router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const [discard, setDiscard] = useState(false);
  const clear = () => { setDiscard(false); setDraft(null); setProblem(null); };

  return (
    <div className="space-y-1.5 py-2.5 first:pt-0 last:pb-0" data-secret={spec.name}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-fg">{spec.label}</span>
        <Pill tone={status.tone}>{status.label}</Pill>
      </div>
      {spec.help && <p className="text-xs text-muted">{spec.help}</p>}
      {outcome?.kind === "saved"
        ? <div role="status" className="banner banner-ok"><p className="font-medium text-fg">Saved. It is stored encrypted and is not shown again.</p></div>
        : <SaveNotice outcome={outcome} onReload={() => router.refresh()} />}
      {problem && <p role="alert" className="text-xs text-danger">{problem}</p>}
      {canWrite && (draft === null ? (
        <button type="button" disabled={busy} onClick={() => { setOutcome(null); setProblem(null); setMode("test"); setDraft(""); }} className={secondaryButton} aria-label={`${isSet ? "Replace" : "Add"} ${what}`}>
          {busy ? "Saving…" : isSet ? "Replace" : "Add"}
        </button>
      ) : (
        <>
          <LeaveGuard dirty={!!draft} />
          <SidePanel title={`${providerName} connection`} onClose={() => draft ? setDiscard(true) : clear()}
            footer={<div className="flex w-full justify-end gap-2">
              <button type="button" onClick={clear} className={secondaryButton} aria-label={`Clear the typed ${what} without saving`}>Cancel</button>
              <button type="submit" form={`${id}-form`} disabled={busy || !draft.trim()} data-archway-action="cm.shop.secret_set" className={`${primaryButton} font-medium!`}>Save connection</button>
            </div>}>
            <form id={`${id}-form`} onSubmit={submit} className="space-y-2" noValidate autoComplete="off">
              {easyPost && <>
                <Field id={id + "-mode"} label="Mode">
                  <SelectInput id={id + "-mode"} value={mode} options={[{ label: "Test", value: "test" }, { label: "Live", value: "live" }]}
                    onChange={next => { setMode(next === "live" ? "live" : "test"); setProblem(null); }} />
                </Field>
                <h3 className="pt-2 text-sm font-medium">For developers</h3>
              </>}
              <label htmlFor={id} className="block text-[13px] font-medium">{spec.label}</label>
              <input id={id} type="password" value={draft} maxLength={SECRET_MAX} autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off"
                aria-invalid={problem ? true : undefined} onChange={(e) => setDraft(e.target.value)} className={inputClass} />
              {problem && <p role="alert" className="text-xs text-danger">{problem}</p>}
              {spec.help && <p className="text-xs text-muted">{spec.help}</p>}
              {easyPost && <button type="submit" data-archway-action="cm.shop.secret_set" disabled={busy || !draft.trim()} className={`${secondaryButton} mt-2 w-full justify-center`}>{isSet ? "Replace key" : "Add key"}</button>}
              {easyPost && <p className="text-[13px] text-muted">Use a key for the selected mode.</p>}
              <p className="text-xs text-muted">Saving changes only this credential. It does not fund the postage wallet.</p>
            </form>
          </SidePanel>
          <ConfirmDialog open={discard} onOpenChange={setDiscard} title="Discard credential?" description="The replacement will be cleared without saving." confirmLabel="Discard" danger onConfirm={clear} />
        </>
      ))}
    </div>
  );
}
