"use client";

// The form that makes an app and the form that edits one (its details and the access it asks for). Making an app opens its page; editing shows
// the page's one contextual save bar (Discard / Save) once something changed.
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Card } from "../../../../components/ui.tsx";
import { appHref, compactScopes, parseUrlLines } from "../../../../lib/apps.ts";
import type { AppKind, AppView, ScopeView } from "../../../../lib/engine-types.ts";
import { appRequest, NoticeBanner, type Notice } from "./apps-ui.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";
import { ScopePicker } from "./scope-picker.tsx";
import { INPUT } from "../../../../components/form-styles.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { EditorPanel } from "../../../../components/editor-panel.tsx";
import { requestLeave, SaveBar } from "../../../../components/save-bar.tsx";

const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";

type Values = { title: string; developerName: string; kind: AppKind; appUrl: string; redirectUrls: string; scopes: string[] };

const sameValues = (a: Values, b: Values) =>
  a.kind === b.kind &&
  a.title === b.title &&
  a.developerName === b.developerName &&
  a.appUrl === b.appUrl &&
  a.redirectUrls === b.redirectUrls &&
  [...a.scopes].sort().join(",") === [...b.scopes].sort().join(",");

function FormSection({ plain, ...props }: React.ComponentProps<typeof Card> & { plain: boolean }) {
  return plain ? <>{props.children}</> : <Card {...props} />;
}

export function AppForm({
  mode,
  app,
  scopes,
  defaultDeveloper,
}: {
  mode: "create" | "edit";
  app?: AppView | undefined;
  scopes: ScopeView[];
  defaultDeveloper: string;
}) {
  const router = useRouter();
  const initial: Values = {
    title: app?.title ?? "",
    developerName: app ? (app.developerName ?? "") : defaultDeveloper,
    kind: app?.kind ?? "custom",
    appUrl: app?.appUrl ?? "",
    redirectUrls: (app?.redirectUrls ?? []).join("\n"),
    scopes: app?.requestedScopes ?? [],
  };
  const [values, setValues] = useState<Values>(initial);
  const [baseline, setBaseline] = useState<Values>(initial);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const dirty = mode === "create" ? true : !sameValues(values, baseline);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => setValues((v) => ({ ...v, [key]: value }));

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    setNotice(null);
    if (!values.title.trim()) {
      setTitleError("Enter a name for the app.");
      return;
    }
    setTitleError(null);
    setBusy(true);
    const common = {
      title: values.title.trim(),
      developerName: values.developerName.trim() || null,
      appUrl: values.appUrl.trim() || null,
      scopes: compactScopes(values.scopes, scopes),
      ...(values.kind === "oauth" ? { redirectUrls: parseUrlLines(values.redirectUrls) } : {}),
    };
    if (mode === "create") {
      const res = await appRequest<{ app: AppView }>("/apps", { method: "POST", body: { ...common, kind: values.kind } });
      setBusy(false);
      if (!res.ok) return setNotice(res.notice);
      router.push(appHref(res.data.app));
      return;
    }
    const res = await appRequest<{ app: AppView }>(`/apps/${encodeURIComponent(app!.id)}`, { method: "PATCH", body: { ...common, expectedVersion: app!.version } });
    setBusy(false);
    if (!res.ok) return setNotice(res.notice);
    setBaseline({ ...values, scopes: common.scopes });
    setValues((v) => ({ ...v, scopes: common.scopes }));
    setNotice({ kind: "ok", message: "App saved." });
    router.refresh();
  }

  const fields = (
    <form id="app-settings" onSubmit={submit} className="space-y-4" noValidate>
      {mode === "edit" && (
        <SaveBar
          dirty={dirty}
          saving={busy}
          action="cm.app.update"
          onSave={() => void submit()}
          onDiscard={() => { setValues(baseline); setNotice(null); setTitleError(null); }}
        />
      )}
      <NoticeBanner notice={notice} />

      <FormSection plain={mode === "create"} title="App details">
        <div className="grid gap-4">
          <div>
            <label htmlFor="app-title" className={LABEL}>
              Name
            </label>
            <input
              id="app-title"
              className={INPUT}
              value={values.title}
              onChange={(e) => set("title", e.target.value)}
              maxLength={200}
              aria-invalid={titleError ? true : undefined}
              aria-describedby={titleError ? "app-title-error" : undefined}
              placeholder="Stock sync"
            />
            {titleError && (
              <p id="app-title-error" className="mt-1 text-xs text-danger">
                {titleError}
              </p>
            )}
          </div>
          <div>
            <label htmlFor="app-developer" className={LABEL}>
              Developer
            </label>
            <input id="app-developer" className={INPUT} value={values.developerName} onChange={(e) => set("developerName", e.target.value)} maxLength={500} />
          </div>

          {mode === "create" && (
            <fieldset>
              <legend className={LABEL}>App type</legend>
              <SettingsSelect aria-label="App type" value={values.kind} onValueChange={value => set("kind", value === "oauth" ? "oauth" : "custom")}>
                <option value="custom">Custom app</option>
                <option value="oauth">App with an install screen</option>
              </SettingsSelect>
              <p className="text-[13px] text-muted">{values.kind === "custom" ? "Made for this store only. You install it here and get an Admin API access token." : "The owner approves access on the app’s install screen."}</p>
            </fieldset>
          )}

          {values.kind === "oauth" && (
            <>
              <div>
                <label htmlFor="app-url" className={LABEL}>
                  App address
                </label>
                <input id="app-url" className={INPUT} type="url" value={values.appUrl} onChange={(e) => set("appUrl", e.target.value)} placeholder="https://app.example.com" />
              </div>
              <div>
                <h3 className="mb-2 text-sm font-medium">For developers</h3>
                <label htmlFor="app-redirects" className={LABEL}>
                  Allowed return address
                </label>
                <textarea
                  id="app-redirects"
                  rows={values.redirectUrls.includes("\n") ? 3 : 1}
                  className={`${INPUT} block resize-y text-sm`}
                  value={values.redirectUrls}
                  onChange={(e) => set("redirectUrls", e.target.value)}
                  placeholder={"https://app.example.com/auth/callback"}
                  aria-describedby="app-redirects-hint"
                />
                <p id="app-redirects-hint" className="mt-1 text-[13px] text-muted">
                  One address per line. The app may send people back only to these.
                </p>
              </div>
            </>
          )}
        </div>
      </FormSection>

      <FormSection plain={mode === "create"}
        title="API access"
        description={mode === "edit" && app?.installation ? "Changes to the access an installed app asks for take effect when they are applied on the Overview page." : "Choose what the app may read and change. You can change this later."}
      >
        <ScopePicker compact={mode === "create"} scopes={scopes} value={values.scopes} onChange={(next) => set("scopes", next)} />
      </FormSection>

    </form>
  );
  return mode === "create" ? (
    <EditorPanel title="Create app" back="/settings/apps/develop" dirty={!sameValues(values, baseline)} busy={busy} footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <button type="button" className={BUTTON_SECONDARY} onClick={() => requestLeave(() => router.push("/settings/apps/develop"))} disabled={busy}>
            Cancel
          </button>
          <button type="submit" form="app-settings" className={BUTTON_PRIMARY} disabled={busy}>
            {busy ? "Creating…" : "Create app"}
          </button>
        </div>
      }>
      {fields}
    </EditorPanel>
  ) : fields;
}
