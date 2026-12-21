"use client";

// The form that makes an app and the form that edits one (its details and the access it asks for). Making an app opens its page; editing shows
// the page's one contextual save bar (Discard / Save) once something changed.
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Card } from "../../../../components/ui.tsx";
import { appHref, compactScopes, parseUrlLines } from "../../../../lib/apps.ts";
import type { AppKind, AppView, ScopeView } from "../../../../lib/engine-types.ts";
import { appRequest, NoticeBanner, type Notice } from "./apps-ui.tsx";
import { ScopePicker } from "./scope-picker.tsx";
import { INPUT, LABEL } from "../../../../components/form-styles.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";

type Values = { title: string; developerName: string; kind: AppKind; appUrl: string; redirectUrls: string; scopes: string[] };

const sameValues = (a: Values, b: Values) =>
  a.title === b.title &&
  a.developerName === b.developerName &&
  a.appUrl === b.appUrl &&
  a.redirectUrls === b.redirectUrls &&
  [...a.scopes].sort().join(",") === [...b.scopes].sort().join(",");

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

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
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

      <Card title="App details">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="app-title" className={LABEL}>
              App name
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
            <fieldset className="sm:col-span-2">
              <legend className={LABEL}>App type</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ["custom", "Custom app", "Made for this store only. You install it here and get an Admin API access token."],
                    ["oauth", "App with an install screen", "Made by a developer. It sends the owner to an install screen to approve its access."],
                  ] as const
                ).map(([kind, name, hint]) => (
                  <label key={kind} className={`flex cursor-pointer gap-2 rounded-[var(--radius-md)] border p-3 ${values.kind === kind ? "border-primary bg-hover" : "border-line"}`}>
                    <input type="radio" name="app-kind" value={kind} checked={values.kind === kind} onChange={() => set("kind", kind)} className="mt-0.5" />
                    <span>
                      <span className="block text-sm font-medium text-fg">{name}</span>
                      <span className="block text-xs text-muted">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {values.kind === "oauth" && (
            <>
              <div>
                <label htmlFor="app-url" className={LABEL}>
                  App URL
                </label>
                <input id="app-url" className={INPUT} type="url" value={values.appUrl} onChange={(e) => set("appUrl", e.target.value)} placeholder="https://app.example.com" />
              </div>
              <div>
                <label htmlFor="app-redirects" className={LABEL}>
                  Allowed redirection URLs
                </label>
                <textarea
                  id="app-redirects"
                  className={`${INPUT} min-h-20 font-mono text-xs`}
                  value={values.redirectUrls}
                  onChange={(e) => set("redirectUrls", e.target.value)}
                  placeholder={"https://app.example.com/auth/callback"}
                  aria-describedby="app-redirects-hint"
                />
                <p id="app-redirects-hint" className="mt-1 text-xs text-muted">
                  One address per line. The app may send people back only to these.
                </p>
              </div>
            </>
          )}
        </div>
      </Card>

      <Card
        title="API access"
        description={mode === "edit" && app?.installation ? "Changes to the access an installed app asks for take effect when they are applied on the Overview page." : "Choose what the app may read and change. You can change this later."}
      >
        <ScopePicker scopes={scopes} value={values.scopes} onChange={(next) => set("scopes", next)} />
      </Card>

      {mode === "create" && (
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={BUTTON_SECONDARY} onClick={() => router.push("/settings/apps/develop")} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={BUTTON_PRIMARY} disabled={busy}>
            {busy ? "Creating…" : "Create app"}
          </button>
        </div>
      )}
    </form>
  );
}
