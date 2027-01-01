// Pure helpers for the Apps screens: how access scopes are grouped and picked, what an app's access state is, and the plain words and dates the
// screens show. No React and no fetch here, so a test can run all of it.
import type { AppKind, AppOwnedResourcesView, AppSourceView, AppView, ScopeFamily, ScopeSupport, ScopeView } from "./engine-types.ts";

// ---- scopes ---------------------------------------------------------------------------------------------------------------

export type ScopeRow = {
  /** The part of the handle after read_ or write_, such as "products" or "analytics_annotations". */
  resource: string;
  /** "Analytics annotations". */
  label: string;
  family: ScopeFamily;
  support: ScopeSupport;
  note: string;
  read: ScopeView | null;
  write: ScopeView | null;
};

export type ScopeGroup = { family: ScopeFamily; title: string; description: string; rows: ScopeRow[] };

const FAMILY_ORDER: readonly ScopeFamily[] = ["admin", "storefront", "customer"];

const FAMILY_TEXT: Record<ScopeFamily, { title: string; description: string }> = {
  admin: { title: "Admin API", description: "What the app may read and change in this store's admin." },
  storefront: { title: "Storefront API", description: "What the app may read on the storefront." },
  customer: { title: "Customer Account API", description: "What the app may do for a signed-in customer." },
};

const SUPPORT_ORDER: Record<ScopeSupport, number> = { api: 0, webhooks: 1, recorded: 2 };

const HANDLE = /^(?:(?:unauthenticated|customer)_)?(read|write)_(.+)$/;

/** Splits a scope handle into its access and its resource: `write_products` is write and "products". */
export function splitHandle(handle: string): { access: "read" | "write" | null; resource: string } {
  const match = HANDLE.exec(handle);
  if (!match) return { access: null, resource: handle };
  return { access: match[1] as "read" | "write", resource: match[2]! };
}

export function resourceLabel(resource: string): string {
  const text = resource.replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : resource;
}

/**
 * Groups the scopes the engine lists into one row per resource (with its read and its write scope), under the API each belongs to.
 * A scope Shopify has removed is left out: the engine refuses it for a new request.
 */
export function groupScopes(scopes: readonly ScopeView[]): ScopeGroup[] {
  const rows = new Map<string, ScopeRow>();
  for (const scope of scopes) {
    if (scope.removed) continue;
    const { access, resource } = splitHandle(scope.handle);
    const key = `${scope.kind}:${resource}`;
    let row = rows.get(key);
    if (!row) {
      row = { resource, label: resourceLabel(resource), family: scope.kind, support: scope.support, note: scope.note, read: null, write: null };
      rows.set(key, row);
    }
    if (access === "write") row.write = scope;
    else row.read = scope;
  }
  return FAMILY_ORDER.map((family) => ({
    family,
    ...FAMILY_TEXT[family],
    // Access the Admin API checks comes first, then webhook access, then access that is only recorded; each by name.
    rows: [...rows.values()].filter((row) => row.family === family).sort((a, b) => SUPPORT_ORDER[a.support] - SUPPORT_ORDER[b.support] || a.label.localeCompare(b.label)),
  })).filter((group) => group.rows.length > 0);
}

/** Rows whose name, handle or note holds every word of the query. An empty query keeps everything. */
export function filterGroups(groups: readonly ScopeGroup[], query: string): ScopeGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...groups];
  return groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => {
        const haystack = `${row.label} ${row.read?.handle ?? ""} ${row.write?.handle ?? ""} ${row.note}`.toLowerCase();
        return words.every((word) => haystack.includes(word));
      }),
    }))
    .filter((group) => group.rows.length > 0);
}

/** Every scope a set of handles opens: the handles themselves and what each one implies (write_products opens read_products). */
export function effectiveScopes(handles: Iterable<string>, scopes: readonly ScopeView[]): Set<string> {
  const byHandle = new Map(scopes.map((scope) => [scope.handle, scope]));
  const out = new Set<string>();
  const add = (handle: string) => {
    if (out.has(handle)) return;
    out.add(handle);
    for (const implied of byHandle.get(handle)?.implies ?? []) add(implied);
  };
  for (const handle of handles) add(handle);
  return out;
}

/** The shortest list that opens the same access: a read scope that a chosen write scope already opens is dropped. Order is kept. */
export function compactScopes(handles: readonly string[], scopes: readonly ScopeView[]): string[] {
  const unique = [...new Set(handles)];
  const byHandle = new Map(scopes.map((scope) => [scope.handle, scope]));
  const impliedByAnother = new Set<string>();
  for (const handle of unique) {
    const stack = [...(byHandle.get(handle)?.implies ?? [])];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (impliedByAnother.has(next)) continue;
      impliedByAnother.add(next);
      stack.push(...(byHandle.get(next)?.implies ?? []));
    }
  }
  return unique.filter((handle) => !impliedByAnother.has(handle));
}

/**
 * Turns one scope on or off. Turning a write scope off leaves the read scope it opened. Turning a scope off also turns off every scope that
 * needs it, so the list never claims access it no longer has.
 */
export function toggleScope(selected: readonly string[], handle: string, on: boolean, scopes: readonly ScopeView[]): string[] {
  if (on) return compactScopes([...selected, handle], scopes);
  const closed = new Set([handle]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const scope of scopes) {
      if (!closed.has(scope.handle) && scope.implies.some((implied) => closed.has(implied))) {
        closed.add(scope.handle);
        grew = true;
      }
    }
  }
  return compactScopes([...effectiveScopes(selected, scopes)].filter((open) => !closed.has(open)), scopes);
}

export function supportLabel(support: ScopeSupport): { label: string; hint: string } | null {
  switch (support) {
    case "api":
      return null;
    case "webhooks":
      return { label: "Webhooks only", hint: "This access opens the store's webhook topics. The Admin API does not check it yet." };
    case "recorded":
      return { label: "Recorded only", hint: "Archway records this access but no feature uses it yet." };
  }
}

/** "View products" or "View and edit products". */
export function describeScope(handle: string): string {
  const { access, resource } = splitHandle(handle);
  const what = resource.replace(/_/g, " ");
  if (access === "read") return `View ${what}`;
  if (access === "write") return `View and edit ${what}`;
  return what;
}

// ---- an app's state -------------------------------------------------------------------------------------------------------

export type AccessChange = { added: string[]; removed: string[] };

/**
 * What the app asks for compared with what the store granted. `added` is access asked for and not granted yet, `removed` is access
 * granted and no longer asked for. Both are compared as the effective access, so write_products against read_products is a change.
 */
export function accessChange(app: Pick<AppView, "requestedScopes" | "installation">, scopes: readonly ScopeView[]): AccessChange {
  if (!app.installation) return { added: [], removed: [] };
  const asked = effectiveScopes(app.requestedScopes, scopes);
  const granted = effectiveScopes(app.installation.grantedScopes, scopes);
  return {
    added: compactScopes([...asked].filter((handle) => !granted.has(handle)), scopes),
    removed: compactScopes([...granted].filter((handle) => !asked.has(handle)), scopes),
  };
}

export type AppState = "not_installed" | "installed" | "access_changed";

export function appState(app: Pick<AppView, "requestedScopes" | "installation">, scopes: readonly ScopeView[]): AppState {
  if (!app.installation) return "not_installed";
  const change = accessChange(app, scopes);
  return change.added.length > 0 || change.removed.length > 0 ? "access_changed" : "installed";
}

export function kindLabel(kind: AppKind): string {
  return kind === "custom" ? "Custom app" : "OAuth app";
}

/** The number in an app's Shopify id (`gid://shopify/App/1000000000000000`), which is what the admin URL carries, never the database id. */
export function appUrlId(appGid: string): string {
  return /(\d+)$/.exec(appGid)?.[1] ?? appGid;
}

export function appHref(app: Pick<AppView, "appId">, tab?: "overview" | "configuration" | "credentials"): string {
  const base = `/settings/apps/${appUrlId(app.appId)}`;
  return tab && tab !== "overview" ? `${base}?tab=${tab}` : base;
}

export type AppTab = "overview" | "configuration" | "credentials";
export function parseTab(value: string | undefined): AppTab {
  return value === "configuration" || value === "credentials" ? value : "overview";
}

/** The developer of an app, in the words a merchant expects when none is set. */
export function developerOf(app: Pick<AppView, "developerName" | "kind">): string {
  return app.developerName?.trim() || (app.kind === "custom" ? "Built for this store" : "Unknown developer");
}

/** Redirect URLs from a text box: one per line (or comma), blanks dropped, duplicates dropped. */
export function parseUrlLines(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((line) => line.trim()).filter(Boolean))];
}

/** Plain words for engine errors, including the self-hosted ARCHWAY_WEBHOOK_KEY setup hint when apps are not configured. */
export function plainError(status: number, message: string | null): string {
  const text = message ?? "";
  if (/ARCHWAY_WEBHOOK_KEY|not configured/i.test(text)) return "Apps are not set up for this store yet. Set ARCHWAY_WEBHOOK_KEY on the server and restart the engine.";
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return text || "Only an owner can do this.";
  if (status >= 500 || status === 503) return "Something went wrong on our side. Try again in a moment.";
  return text || "That did not work. Try again.";
}

// ---- dates ----------------------------------------------------------------------------------------------------------------

const dayKey = (date: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

/** "Today at 2:24 pm", "Yesterday", "Dec 3", or "Dec 3, 2025" for another year, in the given time zone (UTC when the shop's is not known). */
export function formatRelativeDate(iso: string | null | undefined, now: Date = new Date(), timeZone = "UTC"): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const day = dayKey(date, timeZone);
  const today = dayKey(now, timeZone);
  if (day === today) {
    const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(date);
    return `Today at ${time.replace(/\s?(AM|PM)$/i, (_m, mark: string) => ` ${mark.toLowerCase()}`)}`;
  }
  if (day === dayKey(new Date(now.getTime() - 86_400_000), timeZone)) return "Yesterday";
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(date);
}

/** Compact source identifier for table badges, e.g. "northwind/vip-app @ 1111111" or "v1.0.0". */
export function formatAppSourceBadge(source: AppSourceView | null | undefined): string | null {
  if (!source) return null;
  const shortSha = source.pinnedSha ? source.pinnedSha.slice(0, 7) : null;
  if (source.repo) {
    return shortSha ? `${source.repo} @ ${shortSha}` : source.repo;
  }
  if (source.version) return `v${source.version}`;
  return source.kind === "url" ? "Manifest URL" : "GitHub";
}

/** Plain-language summary of Commerce extensions installed by an app, e.g. "1 function · 1 checkout block". */
export function formatOwnedResources(owned: AppOwnedResourcesView | null | undefined): string | null {
  if (!owned) return null;
  const parts: string[] = [];
  if (owned.functions > 0) parts.push(`${owned.functions} ${owned.functions === 1 ? "function" : "functions"}`);
  if (owned.checkoutBlocks > 0) parts.push(`${owned.checkoutBlocks} ${owned.checkoutBlocks === 1 ? "checkout block" : "checkout blocks"}`);
  if (owned.pixels > 0) parts.push(`${owned.pixels} ${owned.pixels === 1 ? "pixel" : "pixels"}`);
  if (owned.metafieldDefinitions > 0) parts.push(`${owned.metafieldDefinitions} ${owned.metafieldDefinitions === 1 ? "metafield" : "metafields"}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
