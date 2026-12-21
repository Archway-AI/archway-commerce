import { callAdminApi } from "./governed-notice.tsx";
import { saveSettings, type SaveOutcome } from "./settings-kit.tsx";
import type { SettingsPageView } from "../lib/settings-types.ts";

export type SeparateCredentialSave = {
  key: string;
  approvalId?: string;
  settings: Record<string, Record<string, string | null>>;
  expected: Record<string, string | null>;
};

/** Base approves the destination and the credential separately. Reusing the settings key picks up its approval on retry. */
export async function saveSeparateCredential(page: string, name: string, value: string, request: SeparateCredentialSave): Promise<{ outcome: SaveOutcome; submitted: boolean }> {
  if (request.approvalId) {
    // Reading the approval also refreshes a decision made in Base's own screen.
    const read = await callAdminApi(`/approvals/${encodeURIComponent(request.approvalId)}`).catch(() => null);
    if (!read?.ok) return { outcome: { kind: "error", message: "Could not read the destination approval. Try saving again.", fields: {} }, submitted: false };
  }
  const settings = await saveSettings("/settings", "PATCH", request.settings, `${request.key}-settings`);
  if (settings.kind !== "saved") return { outcome: settings, submitted: false };
  const read = await callAdminApi<SettingsPageView>(`/settings-pages/${page}`).catch(() => null);
  if (!read?.ok || !read.data) return { outcome: { kind: "error", message: "Could not confirm the saved destination. Try saving again.", fields: {} }, submitted: false };
  const saved = read.data;
  if (!saved.destinations[name] || !Object.entries(request.expected).every(([key, target]) => saved.settings[key] === target)) {
    return { outcome: { kind: "error", message: "The destination changed. Discard this replacement and reload the page.", fields: {} }, submitted: false };
  }
  const outcome = await saveSettings("/settings/secrets", "POST", { name, value, destination: saved.destinations[name] }, `${request.key}-credential`);
  return { outcome, submitted: outcome.kind === "saved" || outcome.kind === "approval" };
}
