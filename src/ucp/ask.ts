// Ask (dev.ucp.common.ask, tool ask_business): a question about the shop answered from the shop's own policies. No language model runs here. The question
// is scored against each policy (topic words and the policy's own words), and the answer is the best-matching sentences of the best-matching policy,
// quoted as the shop wrote them, with a link to the policy's page. A question the policies do not cover gets a plain "I have no information" answer,
// still a successful result with `answer.plain`, as the specification requires.
//
// Ask only answers. It never changes a cart, order or anything else; a question that asks for an action is answered with that fact stated and the
// informational code `operation_not_performed`. The question is untrusted text and is only ever compared with the policies; it decides nothing about access.
// Only public information is used: the shop's policies and the products, collections and carts named in `ids`, which count only when this caller may see them.
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { readCart } from "../cart/cart.ts";
import { collections, shopPolicies } from "../db/schema.ts";
import { gid, inboundGid, parseGid } from "../format.ts";
import { CAP, ucp } from "./envelope.ts";
import type { Message } from "./envelope.ts";
import { fitsBigint, InvalidParams, resolveIds } from "./catalog.ts";
import type { CatalogDeps } from "./catalog.ts";
import type { CartDeps } from "./cart.ts";
import { withOrg } from "../db/org-scope.ts";

type Json = Record<string, any>;
export type AskDeps = CatalogDeps & CartDeps;

const MAX_QUERY = 10_000;
const MAX_IDS = 10;
const MAX_CONTEXT_BYTES = 8192;
const MAX_ANSWER = 1800;

/** What each policy is about, in the words a shopper uses. Matching a topic word counts more than a word that merely appears in the policy. */
const TOPICS: Record<string, string[]> = {
  refund: ["return", "refund", "exchange", "money", "back", "cancel", "cancellation", "replace", "replacement", "damaged", "defective", "warranty"],
  shipping: ["ship", "shipping", "shipped", "delivery", "deliver", "delivered", "tracking", "postage", "freight", "arrive", "international", "carrier", "customs", "duties", "dispatch"],
  privacy: ["privacy", "personal", "data", "gdpr", "ccpa", "cookie", "track", "collect", "information", "share", "delete"],
  terms_of_service: ["term", "condition", "service", "agreement", "liability", "governing", "law"],
  terms_of_sale: ["term", "sale", "condition", "payment", "price", "pricing", "tax", "order"],
  subscription: ["subscription", "subscribe", "recurring", "renew", "renewal", "billing", "cancel"],
  contact: ["contact", "email", "phone", "call", "support", "reach", "address", "hour", "talk"],
  legal_notice: ["legal", "company", "registered", "imprint", "vat", "owner"],
};
/** The well-known link types (the specification names these five); other policies keep their own kind as the type. */
const LINK_TYPE: Record<string, string> = { refund: "refund_policy", shipping: "shipping_policy", privacy: "privacy_policy", terms_of_service: "terms_of_service" };
const STOP = new Set(["the", "an", "is", "are", "do", "does", "you", "your", "my", "can", "what", "how", "when", "where", "to", "of", "for", "and", "or", "it", "this", "that", "in", "on", "with", "if", "we", "me", "be", "have", "has", "will", "there", "any", "about", "get", "so", "at", "by", "from", "policy", "policies", "shop", "store", "please", "tell"]);
/** An action the shopper asks for: ask never performs one. */
const ACTION = /\b(add (?:\w+ ){0,3}to (?:my |the )?(?:cart|basket|bag)|put (?:\w+ ){0,3}in (?:my |the )?(?:cart|basket|bag)|(?:place|make|cancel|change|update|edit) (?:\w+ ){0,2}order|check ?out|buy (?:it|this|these|that)|purchase (?:it|this|these)|refund me|start (?:a |the )?return)\b/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "..." };
/** Policy HTML as plain text: block ends become line breaks, tags go, common entities are decoded. The result is text and is never parsed as markup again. */
export function plainOf(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\s*br\s*\/?>|<\/(p|div|li|h[1-6]|tr|ul|ol)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v ]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, "");
const words = (text: string): string[] => (text.toLowerCase().match(/[a-z0-9']+/g) ?? []).map((w) => w.replace(/'s$/, "")).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);

type Policy = { kind: string; title: string; handle: string; text: string };

/**
 * How well a policy answers the question. A word the policy is about (`TOPICS`) or its title carries is a strong match; a word that only appears somewhere in its text is weak.
 * A policy answers only on a strong match, or when weak matches cover at least two words and half of the question: "do you sell moon rocks" shares the word "sell" with a policy and nothing else.
 */
function score(queryWords: string[], p: Policy): { total: number; strong: boolean } | null {
  const topic = new Set((TOPICS[p.kind] ?? []).map(stem));
  const body = new Set(words(p.text));
  const title = new Set(words(p.title));
  const asked = new Set(queryWords);
  let strong = 0;
  let weak = 0;
  for (const w of asked) {
    if (topic.has(w)) strong += 3;
    else if (title.has(w)) strong += 2;
    else if (body.has(w)) weak += 1;
  }
  const covered = [...asked].filter((w) => topic.has(w) || title.has(w) || body.has(w)).length;
  if (strong === 0 && !(weak >= 2 && covered * 2 >= asked.size)) return null;
  return { total: strong + weak, strong: strong > 0 };
}

/** The sentences of a policy that share the most words with the question, kept in the order the policy has them. */
function excerpt(queryWords: string[], text: string): string {
  const q = new Set(queryWords);
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const ranked = sentences.map((s, i) => ({ s, i, n: words(s).filter((w) => q.has(w)).length })).sort((a, b) => b.n - a.n || a.i - b.i);
  const chosen: typeof ranked = [];
  let size = 0;
  for (const r of ranked) {
    if (chosen.length >= 3 || (chosen.length && r.n === 0)) break;
    if (size + r.s.length > MAX_ANSWER && chosen.length) break;
    chosen.push(r);
    size += r.s.length + 1;
  }
  const out = chosen.sort((a, b) => a.i - b.i).map((r) => r.s).join(" ");
  return out.length > MAX_ANSWER ? `${out.slice(0, MAX_ANSWER - 1).trimEnd()}…` : out;
}

/** Answers for the shop in `deps.orgId`, bound to it (db/org-scope.ts). */
export function askBusiness(deps: AskDeps, args: Json) {
  return withOrg(deps.orgId, () => askBusinessOnce(deps, args));
}

async function askBusinessOnce(deps: AskDeps, args: Json) {
  const ask = args.ask;
  if (!ask || typeof ask !== "object" || Array.isArray(ask)) throw new InvalidParams("ask is required and must be an object");
  const { query, ids, context, conversation } = ask as Json;
  if (typeof query !== "string") throw new InvalidParams("ask.query is required and must be text");
  if (query.length > MAX_QUERY) throw new InvalidParams(`ask.query is at most ${MAX_QUERY} characters`);
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((i) => typeof i !== "string"))) throw new InvalidParams("ask.ids must be an array of identifiers");
  if (context !== undefined && (typeof context !== "object" || context === null || Array.isArray(context))) throw new InvalidParams("ask.context must be an object");
  if (context !== undefined && Buffer.byteLength(JSON.stringify(context)) > MAX_CONTEXT_BYTES) throw new InvalidParams(`ask.context is at most ${MAX_CONTEXT_BYTES} bytes`);
  if (conversation !== undefined && (typeof conversation !== "object" || conversation === null || Array.isArray(conversation) || typeof conversation.id !== "string")) throw new InvalidParams("ask.conversation must be an object with an id");

  const messages: Message[] = [];
  // The shop issues no conversation, so any id a caller replays is one it never issued: the answer starts afresh and says so.
  if (conversation) messages.push({ type: "info", code: "not_found", content: "This shop keeps no conversations; each question is answered on its own.", path: "$.ask.conversation" });

  const links: Json[] = [];
  await ground(deps, (ids ?? []) as string[], links, messages);

  const done = (plain: string) => ({ ucp: ucp(CAP.ask), answer: { plain }, ...(links.length ? { links } : {}), ...(messages.length ? { messages } : {}) });

  if (!query.trim()) return done("Ask me a question about this shop's policies, such as returns, shipping, privacy, terms or how to contact the shop.");

  const acting = ACTION.test(query);
  if (acting) messages.push({ type: "info", code: "operation_not_performed", content: "No cart, order or other operation was performed." });
  const lead = acting ? "I did not change anything: Ask only answers questions, and your cart and orders are as they were. " : "";

  const rows = await deps.db.select({ kind: shopPolicies.kind, title: shopPolicies.title, handle: shopPolicies.handle, bodyHtml: shopPolicies.bodyHtml })
    .from(shopPolicies).where(eq(shopPolicies.orgId, deps.orgId));
  const policies: Policy[] = rows.map((r) => ({ kind: r.kind, title: r.title, handle: r.handle, text: plainOf(r.bodyHtml) })).filter((p) => p.text);
  const qw = words(query);
  const ranked = policies.flatMap((p) => { const m = score(qw, p); return m && (m.strong || !acting) ? [{ p, s: m.total, strong: m.strong }] : []; }).sort((a, b) => b.s - a.s || a.p.kind.localeCompare(b.p.kind));
  const best = ranked[0];
  if (!best) {
    const known = policies.map((p) => p.title);
    if (acting) return done(`${lead}I can answer questions about this shop's policies, such as returns, shipping, privacy and terms.`);
    return done(`${lead}I have no information about that. I can answer questions about this shop's policies${known.length ? `: ${known.join(", ")}` : ""}.`);
  }
  // A second policy is used only when it scores nearly as well: a question about returns and shipping gets both.
  const used = ranked.filter((x, i) => i === 0 || (i < 2 && x.strong && x.s * 2 >= best.s));
  const parts = used.map(({ p }) => `${p.title}: ${excerpt(qw, p.text)}`);
  for (const { p } of used) links.push({ type: LINK_TYPE[p.kind] ?? p.kind, url: `${deps.storefrontUrl}/policies/${encodeURIComponent(p.handle)}`, title: p.title });
  return done(`${lead}${parts.join("\n\n")}`);
}

/** `ids` ground the question in this shop's resources. Each is checked the way the shop's own storefront checks it, so no id opens what the storefront would not. */
async function ground(deps: AskDeps, ids: string[], links: Json[], messages: Message[]) {
  const seen = new Set<string>();
  for (const [i, raw] of ids.entries()) {
    const id = inboundGid(raw);
    if (seen.has(id)) continue;
    seen.add(id);
    const path = `$.ask.ids[${i}]`;
    if (i >= MAX_IDS) { messages.push({ type: "warning", code: "id_limit_exceeded", content: `At most ${MAX_IDS} identifiers are used; this one was not.`, path }); continue; }
    const g = parseGid(id);
    if (g && fitsBigint(g.id) && (g.type === "Product" || g.type === "ProductVariant")) {
      const hit = (await resolveIds(deps, [id])).get(id);
      if (!hit) { messages.push({ type: "info", code: "not_found", content: "This product is not available from this shop.", path }); continue; }
      links.push({ type: "product", id: gid(g.type, g.id), title: hit.variant ? `${hit.product.title} - ${hit.variant.title}` : hit.product.title,
        url: `${deps.storefrontUrl}/products/${hit.product.handle}${hit.variant ? `?variant=${hit.variant.legacyId}` : ""}` });
    } else if (g && fitsBigint(g.id) && g.type === "Collection") {
      const [row] = await deps.db.select({ handle: collections.handle, title: collections.title }).from(collections)
        .where(and(eq(collections.orgId, deps.orgId), eq(collections.legacyId, BigInt(g.id)), or(isNull(collections.publishedAt), lte(collections.publishedAt, sql`now()`))));
      if (!row) { messages.push({ type: "info", code: "not_found", content: "This collection is not available from this shop.", path }); continue; }
      links.push({ type: "collection", id: gid(g.type, g.id), title: row.title, url: `${deps.storefrontUrl}/collections/${row.handle}` });
    } else if (/^gid:\/\/shopify\/Cart\//.test(id)) {
      // A cart opens only with its own key, and it never gets a link: it is checked so a wrong key reads as "not found", exactly like a missing cart.
      if (!(await readCart(deps.ctx, id))) messages.push({ type: "info", code: "not_found", content: "This cart was not found, or its key does not match.", path });
    } else {
      messages.push({ type: "warning", code: "unsupported_id", content: "This identifier is not one Ask can use.", path });
    }
  }
}
