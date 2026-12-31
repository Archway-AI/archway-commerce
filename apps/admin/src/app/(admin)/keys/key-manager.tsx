"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { MoreHorizontal } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { SectionCard, SettingsFrame } from "../../../components/settings-screen.tsx";
import { CopyButton, ShownOnce } from "../../../components/shown-once.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../components/ui/tabs.tsx";
import type { KeyRecord } from "../../../lib/engine-types.ts";
import { roleLabel } from "../../../lib/nav.ts";

type Tab = "all" | "active" | "agents";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "agents", label: "Agents" },
];
const STATUS_LABEL: Record<KeyRecord["status"], string> = { active: "Active", revoked: "Revoked", expired: "Expired" };
const LABEL = "mb-1 block text-xs font-medium text-fg";
export const MCP_API_URL_PLACEHOLDER = "https://YOUR-ENGINE-PUBLIC-URL";

/** The `mcpServers` entry Claude Desktop and Cursor read, prefilled for this shop and a freshly minted agent key. */
export function mcpClientConfig({ apiUrl, orgId, agentKey }: { apiUrl: string | null; orgId: string; agentKey: string }): string {
  return JSON.stringify(
    {
      mcpServers: {
        "archway-commerce": {
          command: "node",
          args: ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
          env: { ARCHWAY_API_URL: apiUrl ?? MCP_API_URL_PLACEHOLDER, ARCHWAY_ORG_ID: orgId, ARCHWAY_AGENT_KEY: agentKey },
        },
      },
    },
    null,
    2,
  );
}

function McpSetup({ config, apiUrlKnown }: { config: string; apiUrlKnown: boolean }) {
  return (
    <details open className="rounded-[var(--radius-md)] border border-line" data-testid="mcp-setup">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-fg">Connect an MCP client</summary>
      <div className="space-y-2 border-t border-line px-3 py-2">
        <p className="text-xs text-muted">
          Paste into <code className="font-mono">claude_desktop_config.json</code> for Claude Desktop or <code className="font-mono">.cursor/mcp.json</code> for Cursor,
          and point the path at your checkout.{apiUrlKnown ? "" : " Replace ARCHWAY_API_URL with the engine public URL from Hosting and URLs."}
        </p>
        <pre data-testid="mcp-config" className="max-h-64 overflow-auto rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-fg">{config}</pre>
        <CopyButton value={config} label="Copy config" />
      </div>
    </details>
  );
}

export type MintedSecret = { display: string; key: string; kind: "person" | "agent" };

/** The one-time view of a key just minted: the secret with a copy button and, for an agent key, an MCP client config prefilled with it. */
export function MintedKey({ secret, orgId, apiUrl }: { secret: MintedSecret; orgId: string; apiUrl: string | null }) {
  return (
    <div className="space-y-3 px-4 pt-4" data-testid="minted-secret">
      <ShownOnce
        label={`Key for “${secret.display}”`}
        value={secret.key}
        warning="Copy this key now. It is shown once and cannot be read again after you close this dialog."
        codeTestId="minted-key"
        copyLabel="Copy key"
      />
      {secret.kind === "agent" && (
        <McpSetup config={mcpClientConfig({ apiUrl, orgId, agentKey: secret.key })} apiUrlKnown={apiUrl !== null} />
      )}
    </div>
  );
}

/**
 * The secret of a new key is shown once, in the modal, from the mint answer. It lives in this component's state only until the modal is closed:
 * it is never logged, stored or shown again.
 */
export function KeyManager({
  keys,
  error,
  currentPrincipalId,
  orgId,
  apiUrl,
}: {
  keys: KeyRecord[];
  error?: string | undefined;
  currentPrincipalId: string;
  orgId: string;
  apiUrl: string | null;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("agents");
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<"person" | "agent">("agent");
  const [role, setRole] = useState<"staff" | "owner">("staff");
  const [display, setDisplay] = useState("");
  const [onBehalfOf, setOnBehalfOf] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [mintFeedback, setMintFeedback] = useState<ActionFeedback | null>(null);
  const [secret, setSecret] = useState<MintedSecret | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<KeyRecord | null>(null);

  const people = keys.filter((k) => k.kind === "person" && k.status === "active");
  const nameOf = (id: string | null) => keys.find((k) => k.id === id || k.principalId === id)?.display;
  const shown = keys.filter((k) => (tab === "all" ? true : tab === "active" ? k.status === "active" : k.kind === "agent"));

  function openAdd() {
    setMintFeedback(null);
    setSecret(null);
    setDisplay("");
    setAdding(true);
  }

  function closeAdd() {
    setAdding(false);
    setSecret(null);
    setMintFeedback(null);
    setDisplay("");
  }

  async function mint(e: FormEvent) {
    e.preventDefault();
    setMintFeedback(null);
    setBusy("mint");
    try {
      const name = display.trim();
      const body = kind === "person" ? { kind, role, display: name } : { kind, display: name, onBehalfOf: onBehalfOf || people[0]?.id };
      const res = await callAdminApi<{ id: string; key?: string }>("/keys", { method: "POST", body });
      if (res.pending) setMintFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) setMintFeedback({ kind: "error", message: res.error ?? "Could not create the key." });
      else {
        setFeedback({ kind: "ok", message: `Added "${name}".` });
        router.refresh();
        if (res.data.key) setSecret({ display: name, key: res.data.key, kind });
        else closeAdd();
      }
    } catch {
      setMintFeedback({ kind: "error", message: "Could not confirm key creation. Check your connection and refresh the key list before trying again." });
    } finally {
      setBusy(null);
    }
  }

  async function confirmRevoke(k: KeyRecord) {
    setFeedback(null);
    setBusy(k.id);
    try {
      const res = await callAdminApi<{ revoked: number }>(`/keys/${k.id}/revoke`, { method: "POST", body: {} });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not revoke the key." });
      else {
        setFeedback({ kind: "ok", message: `Revoked "${k.display}" (${res.data?.revoked ?? 1} key${res.data?.revoked === 1 ? "" : "s"}).` });
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm revocation. Check your connection and refresh the key list before trying again." });
    } finally {
      setBusy(null);
      setRevoking(null);
    }
  }

  return (
    <SettingsFrame
      title="API and agent keys"
      subtitle="Programmatic keys for agents and integrations scoped to this store."
      back={{ label: "API and MCP access", href: "/settings/archway/api-access" }}
      actions={<button type="button" onClick={openAdd} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>Add API key</button>}
    >
      <p data-testid="keys-scope-note" className="rounded-[var(--radius-md)] border border-line bg-surface-strong/40 px-3 py-2 text-xs text-muted">
        This page manages programmatic API and agent keys. To invite or manage store owners and staff roles, go to{" "}
        <Link href="/users" className="font-medium text-fg underline underline-offset-4">Users and permissions</Link>.
      </p>
      {revoking && (
        <ConfirmDialog
          open={Boolean(revoking)}
          onOpenChange={(open) => { if (!open) setRevoking(null); }}
          title={`Revoke "${revoking.display}"?`}
          description={`Revoke "${revoking.display}"${revoking.kind === "person" ? " and every agent key acting for them" : ""}? This cannot be undone.`}
          confirmLabel="Revoke"
          danger
          busy={busy === revoking.id}
          onConfirm={() => void confirmRevoke(revoking)}
        />
      )}

      <Dialog open={adding} onOpenChange={(open) => { if (!open && !secret) closeAdd(); }}>
        <DialogContent
          showClose={!secret}
          onInteractOutside={(e) => { if (secret) e.preventDefault(); }}
          onEscapeKeyDown={(e) => { if (secret) e.preventDefault(); }}
          {...(secret ? {} : { "aria-describedby": undefined })}
        >
          <DialogHeader>
            <DialogTitle>Add API or agent key</DialogTitle>
            {secret ? <DialogDescription>The secret is shown once, here, and cannot be read again.</DialogDescription> : null}
          </DialogHeader>
          {secret ? (
            <>
              <MintedKey secret={secret} orgId={orgId} apiUrl={apiUrl} />
              <DialogFooter>
                <button type="button" className={BUTTON_PRIMARY} onClick={closeAdd}>I have copied it</button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={mint} noValidate>
              <div className="space-y-4 px-4 py-4">
                <div>
                  <span className={LABEL}>Type</span>
                  <SimpleSelect ariaLabel="Type" value={kind} onValueChange={(v) => setKind(v as "person" | "agent")} options={[{ value: "person", label: "Person" }, { value: "agent", label: "Agent" }]} />
                </div>
                {kind === "person" ? (
                  <div>
                    <span className={LABEL}>Role</span>
                    <SimpleSelect ariaLabel="Role" value={role} onValueChange={(v) => setRole(v as "staff" | "owner")} options={[{ value: "staff", label: "Staff" }, { value: "owner", label: "Owner" }]} />
                  </div>
                ) : (
                  <div>
                    <span className={LABEL}>Acts for</span>
                    <SimpleSelect ariaLabel="Acts for" value={onBehalfOf || people[0]?.id || ""} onValueChange={setOnBehalfOf} options={people.map((p) => ({ value: p.id, label: p.display }))} />
                  </div>
                )}
                <label className={LABEL}>Name
                  <Input aria-label="Name" className="mt-1 font-normal" value={display} maxLength={200} onChange={(e) => setDisplay(e.target.value)} placeholder="Night shift" />
                </label>
                <GovernedFeedback feedback={mintFeedback} />
              </div>
              <DialogFooter>
                <button type="button" onClick={closeAdd} className={BUTTON_SECONDARY}>Cancel</button>
                <button type="submit" disabled={busy !== null || !display.trim() || (kind === "agent" && !people.length)} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>
                  {busy === "mint" ? "Adding…" : kind === "agent" ? "Add agent key" : "Add key"}
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <GovernedFeedback feedback={feedback} />

      <SectionCard>
        {error ? <div role="alert" className="banner banner-err">Could not load keys: {error}</div> : (
          <>
            <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
              <TabsList aria-label="Filter keys">
                {TABS.map((t) => <TabsTrigger key={t.id} value={t.id}>{t.label}</TabsTrigger>)}
              </TabsList>
            </Tabs>
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full table-fixed border-collapse text-left text-sm sm:table-auto" data-testid="keys-table">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th scope="col" className="pb-2 pr-3 font-medium">Key</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Status</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Role</th>
                    <th scope="col" className="w-10 pb-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {shown.map((k) => {
                    const actsFor = k.kind === "agent" ? nameOf(k.onBehalfOf) : undefined;
                    const canRevoke = k.status === "active" && k.principalId !== currentPrincipalId;
                    return (
                      <tr key={k.id} data-testid="key-row">
                        <td className="min-w-0 break-words py-2.5 pr-3 font-medium text-fg">
                          {k.display}
                          {actsFor ? <span className="block text-xs font-normal text-muted">Acts for {actsFor}</span> : null}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-3"><StatusBadge label={STATUS_LABEL[k.status]} tone={k.status === "active" ? "success" : "neutral"} /></td>
                        <td className="py-2.5 pr-3 text-muted">{roleLabel(k.role)}</td>
                        <td className="py-2.5 text-right">
                          {canRevoke ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button type="button" disabled={busy !== null} aria-label={`More actions for ${k.display}`} className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                                  <MoreHorizontal className="size-4" aria-hidden />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent>
                                <DropdownMenuItem destructive data-archway-action="cm.key.revoke" onSelect={() => setRevoking(k)}>Revoke</DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {shown.length === 0 && <p className="py-4 text-center text-sm text-muted">{tab === "agents" ? "No agent keys yet." : "No keys to show."}</p>}
          </>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
