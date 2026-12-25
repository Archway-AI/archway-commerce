// Settings > Search and discovery: the engine's synonym groups and boost rules (src/catalog/search-merchandising.ts), and the checks the forms make before they
// send. The engine checks every field again; these only stop a mistake early. Pure, so a unit test reads it.

/** GET /search/synonyms. */
export type SynonymGroup = { id: string; name: string; terms: string[]; enabled: boolean; createdAt: string; updatedAt: string };
export type SynonymListResponse = { synonyms: SynonymGroup[]; limit: number };

export type PinnedProduct = { id: string; title: string | null; handle: string | null; status: string };
/** GET /search/boosts. */
export type BoostRule = { id: string; query: string; productIds: string[]; products: PinnedProduct[]; enabled: boolean; createdAt: string; updatedAt: string };
export type BoostListResponse = { boosts: BoostRule[]; limit: number };

export const MIN_TERMS = 2;
export const MAX_TERMS = 20;
export const MAX_TERM_CHARS = 64;
export const MAX_QUERY_CHARS = 128;
export const MAX_PINS = 20;

/** Trim, collapse whitespace, lower-case: how the engine reads a query and a term. */
export const normalizeText = (text: string): string => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** The terms typed in a box, one per line or separated by commas: normalized, empty ones dropped, repeats kept once. */
export function parseTerms(text: string): string[] {
  const terms: string[] = [];
  for (const part of text.split(/[\n,]/)) {
    const term = normalizeText(part);
    if (term && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

/** Why a list of terms is refused, or null when the engine would take it. */
export function termsProblem(terms: readonly string[]): string | null {
  if (terms.length < MIN_TERMS) return `Enter at least ${MIN_TERMS} different words or phrases, one per line or separated by commas.`;
  if (terms.length > MAX_TERMS) return `A group holds at most ${MAX_TERMS} terms.`;
  const long = terms.find((t) => t.length > MAX_TERM_CHARS);
  if (long) return `"${long.slice(0, 20)}…" is longer than ${MAX_TERM_CHARS} characters.`;
  const bare = terms.find((t) => !/[\p{L}\p{N}]/u.test(t));
  if (bare) return `"${bare}" has no letter or digit.`;
  return null;
}

/** Why a boost rule is refused, or null when the engine would take it. */
export function boostProblem(query: string, productIds: readonly string[]): string | null {
  const q = normalizeText(query);
  if (!q) return "Enter the search query to boost.";
  if (q.length > MAX_QUERY_CHARS) return `A query is at most ${MAX_QUERY_CHARS} characters.`;
  if (!/[\p{L}\p{N}]/u.test(q)) return "The query needs a letter or a digit.";
  if (productIds.length < 1) return "Pick at least one product to pin.";
  if (productIds.length > MAX_PINS) return `A rule pins at most ${MAX_PINS} products.`;
  return null;
}

export const createSynonymBody = (name: string, terms: readonly string[]) => ({ ...(name.trim() ? { name: name.trim() } : {}), terms });
export const updateSynonymBody = (name: string, terms: readonly string[]) => ({ name: name.trim() || terms.slice(0, 3).join(" / "), terms });
export const boostBody = (query: string, productIds: readonly string[], enabled = true) => ({ query: normalizeText(query), productIds, enabled });

/** `list` with the item at `from` moved to `to` (both inside the list), or `list` itself when that is no move. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

/** A pinned product that cannot be listed says why: only an active, published product is shown to shoppers. */
export function pinNote(product: PinnedProduct): string | null {
  if (product.title === null) return "Deleted";
  if (product.status !== "active") return `Not listed (${product.status})`;
  return null;
}
