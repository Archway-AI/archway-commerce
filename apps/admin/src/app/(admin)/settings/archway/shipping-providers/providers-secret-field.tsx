"use client";

// One sealed shipping credential: whether it is stored, and a write-only box to replace it. The value is never read back; what was typed leaves the
// page's state the moment it is submitted (or cleared), and only travels in POST /settings/secrets's body.
import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { SaveNotice, saveSettings, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { Pill, inputClass, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { SECRET_MAX, secretStatus, secretSubmission, type SecretSpec } from "./providers-model.ts";

/** What the draft becomes on submit: always gone, except an empty box, which holds nothing and stays open to say why. */
export const draftAfterSubmit = (typed: string): string | null => (typed.trim() ? null : "");

export function SecretField({ spec, isSet, ignored, canWrite }: { spec: SecretSpec; isSet: boolean; ignored: string | undefined; canWrite: boolean }) {
  const router = useRouter();
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const status = secretStatus(isSet, ignored);
  const what = spec.label.toLowerCase();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (draft === null || busy) return;
    const check = secretSubmission(spec.name, draft);
    setDraft(draftAfterSubmit(draft));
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

  const clear = () => { setDraft(null); setProblem(null); };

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
        <button type="button" disabled={busy} onClick={() => { setOutcome(null); setProblem(null); setDraft(""); }} className={secondaryButton} aria-label={`${isSet ? "Replace" : "Add"} ${what}`}>
          {busy ? "Saving…" : isSet ? "Replace" : "Add"}
        </button>
      ) : (
        <form onSubmit={submit} className="space-y-2" noValidate autoComplete="off">
          <label htmlFor={id} className="sr-only">{`New ${what}`}</label>
          <input id={id} type="password" value={draft} maxLength={SECRET_MAX} autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off"
            aria-invalid={problem ? true : undefined} onChange={(e) => setDraft(e.target.value)} className={inputClass} />
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !draft.trim()} data-archway-action="cm.shop.secret_set" className={primaryButton}>Save</button>
            <button type="button" onClick={clear} className={secondaryButton} aria-label={`Clear the typed ${what} without saving`}>Clear</button>
          </div>
        </form>
      ))}
    </div>
  );
}
