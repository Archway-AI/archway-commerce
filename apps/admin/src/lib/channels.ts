// Sales channels and the Publishing card: the shapes the engine's /channels and /products/:id/channels routes return, and the pure helpers the screens use.
export type ChannelKind = "online_store" | "google" | "meta" | "tiktok" | "pinterest" | "acp" | "headless" | "custom";

export type SalesChannel = {
  /** Null until the channel is first changed: a built-in channel exists for every shop without a stored row. */
  id: string | null;
  handle: string;
  name: string;
  kind: ChannelKind;
  enabled: boolean;
  autoPublish: boolean;
  builtIn: boolean;
  publishedProductCount: number;
  feed: { csv: string; json: string } | null;
};

export type ProductChannel = { id: string | null; handle: string; name: string; kind: ChannelKind; enabled: boolean; autoPublish: boolean; published: boolean };
export type ProductChannelsResponse = { productId: string; channels: ProductChannel[] };

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export const channelHint = (kind: ChannelKind): string => ({
  online_store: "Your storefront. Unpublished products are hidden from the Storefront API.",
  google: "Google Merchant Center and YouTube product feed.",
  meta: "Meta Commerce Manager feed for Facebook and Instagram.",
  tiktok: "TikTok Catalog feed.",
  pinterest: "Pinterest Catalog feed.",
  acp: "Agentic Commerce Protocol feed for AI shopping agents.",
  headless: "A custom headless sales channel.",
  custom: "A custom sales channel.",
})[kind];

/** The body of POST /channels for the "Add channel" form, or what is wrong with the name. */
export function buildChannelPayload(name: string, autoPublish: boolean): { ok: true; body: { name: string; kind: "headless"; autoPublish: boolean } } | { ok: false; error: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Enter a channel name." };
  if (trimmed.length > 120) return { ok: false, error: "Use 120 characters or fewer." };
  return { ok: true, body: { name: trimmed, kind: "headless", autoPublish } };
}

/** The channel's handle as the engine derives it from a name (the form shows it before saving). */
export const handleOf = (name: string): string =>
  name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 63);

export const isValidHandle = (handle: string): boolean => HANDLE.test(handle);

/** What the Publishing card sends: only the channels whose checkbox differs from what the engine reported. */
export function publishingChanges(current: readonly ProductChannel[], desired: Readonly<Record<string, boolean>>): { channel: string; published: boolean }[] {
  return current.filter((c) => c.handle in desired && desired[c.handle] !== c.published).map((c) => ({ channel: c.handle, published: desired[c.handle]! }));
}

export const publishedSummary = (channels: readonly ProductChannel[]): string => {
  const on = channels.filter((c) => c.published).length;
  return `Published on ${on} of ${channels.length} channels`;
};
