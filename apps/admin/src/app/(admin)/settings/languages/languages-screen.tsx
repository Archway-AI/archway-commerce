"use client";

// Settings > Languages: one table of the store's languages across its markets. Adding a language, changing which markets use it and removing it
// update each affected market immediately.
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { saveSettings, type SaveOutcome } from "../../../../components/settings-kit.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { EmptyState } from "../../../../components/ui.tsx";
import { RowMenu, type RowMenuItem } from "../apps/row-menu.tsx";
import { buildRows, languageName, marketCount, MAX_LANGUAGES_PER_MARKET, pickerOptions, webPresenceAfter, type LanguageRow, type MarketLanguages } from "./languages-model.ts";
import { translatePath } from "./[locale]/translate-model.ts";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

type Notice = { kind: "ok" | "pending" | "error"; message: string };
type DialogState = { mode: "add" } | { mode: "manage"; code: string } | null;


/** Saves the language to or from each market in turn. Stops at the first market that does not take it and says which ones did. */
async function applyToMarkets(markets: readonly MarketLanguages[], code: string, wanted: ReadonlySet<string>): Promise<{ notice: Notice; changed: boolean }> {
  const done: string[] = [];
  const pending: string[] = [];
  function failed(message: string) {
    const saved = done.length ? ` It was saved for ${done.join(", ")}.` : "";
    const approval = pending.length ? ` Waiting for owner approval for ${pending.join(", ")}.` : "";
    return { notice: { kind: "error" as const, message: message + saved + approval }, changed: done.length > 0 };
  }
  for (const market of markets) {
    const next = webPresenceAfter(market, code, wanted.has(market.uuid));
    if (!next) continue;
    if (next.alternateLocales.length + 1 > MAX_LANGUAGES_PER_MARKET) {
      return failed(`${market.name} already has ${MAX_LANGUAGES_PER_MARKET} languages. Remove one first.`);
    }
    const outcome: SaveOutcome = await saveSettings(`/markets/${market.uuid}`, "PATCH", { expectedVersion: market.version, webPresence: next });
    if (outcome.kind === "saved") { done.push(market.name); continue; }
    if (outcome.kind === "approval") { pending.push(market.name); continue; }
    const reason = outcome.kind === "conflict" ? `${market.name} changed since you opened this page. Reload the page and try again.` : outcome.message;
    return failed(reason);
  }
  if (pending.length) {
    const saved = done.length ? ` Saved for ${done.join(", ")}.` : " Nothing has changed yet.";
    return { notice: { kind: "pending", message: `Needs approval from an owner for ${pending.join(", ")}.${saved}` }, changed: done.length > 0 };
  }
  return { notice: { kind: "ok", message: "" }, changed: done.length > 0 };
}

function LanguageDialog({ state, markets, rows, onClose, onDone }: {
  state: Exclude<DialogState, null>;
  markets: readonly MarketLanguages[];
  rows: readonly LanguageRow[];
  onClose: () => void;
  onDone: (notice: Notice) => void;
}) {
  const manage = state.mode === "manage";
  const current = manage ? rows.find((r) => r.code === state.code) : undefined;
  const options = pickerOptions(new Set(rows.map((r) => r.code)));
  const [code, setCode] = useState(manage ? state.code : "");
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(current ? current.markets.map((m) => m.uuid) : markets.length === 1 ? markets.map((m) => m.uuid) : []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = languageName(code);
  const unchanged = manage && current !== undefined && current.markets.length === chosen.size && current.markets.every((m) => chosen.has(m.uuid));

  async function submit() {
    if (!code || chosen.size === 0) return;
    setBusy(true);
    setError(null);
    const result = await applyToMarkets(markets, code, chosen);
    setBusy(false);
    if (result.notice.kind === "error" && !result.changed) { setError(result.notice.message); return; }
    onDone(result.notice.kind === "ok" ? { kind: "ok", message: manage ? `${name} was updated.` : `${name} was added.` } : result.notice);
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-[30rem]">
        <DialogHeader>
          <DialogTitle>{manage ? `Manage markets for ${name}` : "Add language"}</DialogTitle>
          <DialogDescription>{manage ? "Choose markets to show this language." : "Choose a language and the markets where shoppers can use it."} Each market can show up to {MAX_LANGUAGES_PER_MARKET} languages.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {!manage && (
            <div>
              <label htmlFor="language-code" className="mb-1 block text-xs font-medium text-fg">Language</label>
              <SettingsSelect id="language-code" value={code} disabled={busy} onValueChange={(selected) => setCode(selected)}>
                <option value="">Select a language</option>
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </SettingsSelect>
            </div>
          )}
          <fieldset className="space-y-2.5">
            <legend className="sr-only">Markets</legend>
            {[...markets].sort((a, b) => a.name.localeCompare(b.name)).map((market) => {
              const isDefault = market.defaultLocale === code;
              return (
                <label key={market.uuid} className="flex items-start gap-2.5 text-sm text-fg">
                  <SharedCheckbox
                    className="mt-0.5 h-4 w-4 accent-[var(--ds-primary,currentColor)]"
                    checked={isDefault || chosen.has(market.uuid)}
                    disabled={busy || isDefault}
                    onCheckedChange={selectedValue => setChosen((prev) => { const next = new Set(prev); if (selectedValue === true) next.add(market.uuid); else next.delete(market.uuid); return next; })}
                  />
                  <span>
                    {market.name}
                    {isDefault && <span className="block text-xs text-muted">This is the default language of this market.</span>}
                  </span>
                </label>
              );
            })}
          </fieldset>
          {error && <div role="alert" className="banner banner-err"><p className="text-sm font-medium">{error}</p></div>}
        </div>
        <DialogFooter>
          <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className={BUTTON_PRIMARY} disabled={busy || !code || chosen.size === 0 || unchanged} onClick={submit} data-archway-action="cm.market.update">
            {busy ? "Saving…" : manage ? "Save" : "Add"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function LanguagesScreen({ markets, truncated }: { markets: readonly MarketLanguages[]; truncated: boolean }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [removing, setRemoving] = useState<LanguageRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const rows = buildRows(markets);

  function finish(next: Notice) {
    setDialog(null);
    setNotice(next);
    router.refresh();
  }

  async function remove() {
    if (!removing) return;
    setBusy(true);
    const result = await applyToMarkets(markets, removing.code, new Set());
    setBusy(false);
    const name = removing.name;
    setRemoving(null);
    setNotice(result.notice.kind === "ok" ? { kind: "ok", message: `${name} was removed.` } : result.notice);
    if (result.changed) router.refresh();
  }

  const add = markets.length > 0 ? (
    <button type="button" className={BUTTON_PRIMARY} onClick={() => { setNotice(null); setDialog({ mode: "add" }); }}>Add language</button>
  ) : undefined;
  const menu = (row: LanguageRow): RowMenuItem[] => [
    { label: "Manage markets", onSelect: () => { setNotice(null); setDialog({ mode: "manage", code: row.code }); } },
    ...(row.markets.some((m) => m.isDefault) ? [] : [{ label: "Remove", destructive: true, onSelect: () => { setNotice(null); setRemoving(row); } }]),
  ];

  return (
    <SettingsFrame title="Languages" wide actions={add}>
      {notice && (
        <div role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "ok" ? "banner banner-ok" : notice.kind === "pending" ? "banner banner-warn" : "banner banner-err"}>
          <p className="text-sm font-medium text-fg">{notice.message}</p>
          {notice.kind === "pending" && <Link href="/approvals" className="mt-1 inline-block text-xs font-medium text-fg underline underline-offset-4">See waiting approvals</Link>}
        </div>
      )}
      {markets.length === 0 ? (
        <EmptyState
          title="No languages yet"
          description="Languages are set up per market. Create a market first, then add the languages shoppers can use there."
          action={<Link href="/markets" className={BUTTON_SECONDARY}>Go to markets</Link>}
        />
      ) : (
        <section aria-label="Languages" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="px-4 py-2 font-medium lg:w-1/2">Language</th>
                  <th scope="col" className="hidden px-4 py-2 font-medium sm:table-cell lg:w-[27%]">Markets</th>
                  <th scope="col" className="px-1 py-2 font-medium sm:px-3">Use</th>
                  <th scope="col" className="w-36 px-2 py-2 sm:w-40"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row) => (
                  <tr key={row.code}>
                    <td className="px-2 py-2 sm:px-4">
                      <span className="font-medium">{row.name}</span>
                      <span className="block text-xs text-muted sm:hidden">{marketCount(row.markets.length)}</span>
                    </td>
                    <td className="hidden px-4 py-2 text-fg sm:table-cell">{row.markets.map(m => m.name).join(", ") || marketCount(0)}</td>
                    <td className="whitespace-nowrap px-1 py-2 text-[13px] sm:px-3 sm:text-sm">{row.isDefault ? "Default" : row.published ? "Also shown" : "Unpublished"}</td>
                    <td className="px-1 py-2 text-right sm:px-3">
                      <div className="flex items-center justify-end gap-1 sm:gap-2">
                        {!row.isDefault && <Link href={translatePath(row.code)} className={`${BUTTON_SECONDARY} shrink-0 whitespace-nowrap`} aria-label={`Translate into ${row.name}`}>Translate</Link>}
                        <RowMenu label={`More actions for ${row.name}`} items={menu(row)} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <Link href="/markets" className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface p-4 text-sm">
        <span className="font-medium">Markets<span className="block text-[13px] font-normal text-muted">Add a language to a market to show it there.</span></span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />
      </Link>
      {truncated && <p className="text-xs text-muted">This list shows the languages of the first {markets.length} markets.</p>}
      {dialog && <LanguageDialog key={dialog.mode === "manage" ? dialog.code : "add"} state={dialog} markets={markets} rows={rows} onClose={() => setDialog(null)} onDone={finish} />}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open && !busy) setRemoving(null); }}
        title={`Remove ${removing?.name ?? "language"}?`}
        description="Shoppers will no longer see the store in this language in any market. You can add it again later."
        confirmLabel="Remove"
        danger
        busy={busy}
        onConfirm={remove}
      />
    </SettingsFrame>
  );
}
