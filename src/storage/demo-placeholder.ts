// Deterministic, zero-I/O clean-room editorial retail SVG placeholders for seeded demo catalog images.
// Mounted at GET /media/demo/:folder/:slug so quickstart Admin and Storefront views render crisp, distinct imagery locally.
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { compressBuffer, matchesIfNoneMatch } from "../http/compression.ts";
import { negotiateEncoding } from "../http/content-negotiation.ts";

const MAX_SEGMENT_LENGTH = 80;
const MAX_TITLE_LENGTH = 44;
const SAFE_FOLDER = /^[a-z0-9_-]{1,80}$/;
const SAFE_SLUG = /^[a-z0-9_-]+\.(?:svg|jpg|png|webp)$/;
const HEX_ONLY_STEM = /^[0-9a-f]{12,}$/;

export const DEMO_PLACEHOLDER_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "image/svg+xml; charset=utf-8",
  "cache-control": "public, max-age=86400, immutable",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

export const DEMO_ARTWORK_KINDS = [
  "hoodie",
  "tee",
  "beanie",
  "cap",
  "slides",
  "sunglasses",
  "sweatpants",
  "shorts",
  "jacket",
  "tote",
  "vessel",
] as const;

export type DemoArtworkKind = (typeof DEMO_ARTWORK_KINDS)[number];

export type DemoPlaceholderOptions = Readonly<{
  /** Optional product title used for artwork classification, editorial caption, and accessible label (XML-escaped). */
  title?: string;
}>;

type Palette = Readonly<{
  bgStart: string;
  bgEnd: string;
  surface: string;
  accent: string;
  accentSoft: string;
  stroke: string;
}>;

const PALETTES: readonly Palette[] = [
  { bgStart: "#F5F0EA", bgEnd: "#E9DFD3", surface: "#FCF9F5", accent: "#B86B4B", accentSoft: "#D8A891", stroke: "#5C3524" },
  { bgStart: "#EEF3EE", bgEnd: "#DCE6DD", surface: "#F7FAF7", accent: "#5E7F64", accentSoft: "#A3BCA6", stroke: "#314736" },
  { bgStart: "#EEF1F6", bgEnd: "#DCE2EC", surface: "#F7F9FC", accent: "#54688A", accentSoft: "#9EACC4", stroke: "#2D3A52" },
  { bgStart: "#F6F2E9", bgEnd: "#EAE1CE", surface: "#FBF9F4", accent: "#A68246", accentSoft: "#D2BA8D", stroke: "#544120" },
  { bgStart: "#F6EFEF", bgEnd: "#EBDCDD", surface: "#FBF7F7", accent: "#A66871", accentSoft: "#D3A8AE", stroke: "#57343A" },
  { bgStart: "#EDF4F3", bgEnd: "#D8E7E5", surface: "#F6FAFA", accent: "#4B7F7B", accentSoft: "#97BCB9", stroke: "#264442" },
  { bgStart: "#F1F2F4", bgEnd: "#E1E4E8", surface: "#F8F9FA", accent: "#626B78", accentSoft: "#AAB1BC", stroke: "#30363E" },
  { bgStart: "#F4EEE6", bgEnd: "#E6DACB", surface: "#FAF7F2", accent: "#8F6A4A", accentSoft: "#C4AA92", stroke: "#4A3523" },
  { bgStart: "#F2EFF6", bgEnd: "#E3DCEC", surface: "#F9F7FB", accent: "#74618E", accentSoft: "#B3A5C7", stroke: "#3E324F" },
  { bgStart: "#EDF2F6", bgEnd: "#D9E4EE", surface: "#F6F9FC", accent: "#4C728F", accentSoft: "#9AB3C7", stroke: "#263C4D" },
  { bgStart: "#F4F3E8", bgEnd: "#E6E3CE", surface: "#FAF9F3", accent: "#7E7E49", accentSoft: "#B9B992", stroke: "#424224" },
  { bgStart: "#F7EFEA", bgEnd: "#ECDDD4", surface: "#FCF8F5", accent: "#B3735B", accentSoft: "#D8AE9E", stroke: "#5E3A2C" },
];

const GRADIENT_VECTORS: readonly Readonly<{ x1: string; y1: string; x2: string; y2: string }>[] = [
  { x1: "0%", y1: "0%", x2: "100%", y2: "100%" },
  { x1: "100%", y1: "0%", x2: "0%", y2: "100%" },
  { x1: "0%", y1: "15%", x2: "100%", y2: "85%" },
  { x1: "50%", y1: "0%", x2: "50%", y2: "100%" },
];

const ARTWORK_LABELS: Readonly<Record<DemoArtworkKind, string>> = {
  hoodie: "FLEECE & KNITS",
  tee: "STUDIO TEES",
  beanie: "KNIT HEADWEAR",
  cap: "HEADWEAR",
  slides: "FOOTWEAR",
  sunglasses: "EYEWEAR",
  sweatpants: "LOUNGE BOTTOMS",
  shorts: "ATHLETIC SHORTS",
  jacket: "OUTERWEAR",
  tote: "CARRY GOODS",
  vessel: "HOMEWARES",
};

const ARTWORK_PATTERNS: readonly Readonly<[DemoArtworkKind, RegExp]>[] = [
  ["sunglasses", /\b(?:sunglasses|sunglass|eyewear|glasses|shades)\b/i],
  ["sweatpants", /\b(?:sweatpants|sweatpant|joggers|jogger|pants|pant|trousers|trouser|denim|jeans|jean)\b/i],
  ["shorts", /\b(?:shorts|short|trunks|trunk)\b/i],
  ["hoodie", /\b(?:hoodie|hoodies|pullover|sweatshirt|crewneck|crew)\b/i],
  ["jacket", /\b(?:jacket|jackets|fleece|coat|parka|vest|windbreaker|anorak|bomber|overshirt|cardigan)\b/i],
  ["beanie", /\b(?:beanie|beanies|toque|knitcap)\b/i],
  ["cap", /\b(?:cap|caps|hat|hats|bucket|visor|snapback)\b/i],
  ["slides", /\b(?:slides|slide|sandals|sandal|slippers|slipper|shoes|shoe|sneakers|sneaker|boots|boot|clogs|clog|footwear)\b/i],
  ["tote", /\b(?:tote|totes|bag|bags|backpack|duffel|pouch|pack|satchel)\b/i],
  ["vessel", /\b(?:mug|mugs|cup|cups|bottle|tumbler|carafe|ceramic|vessel|vase)\b/i],
  ["tee", /\b(?:tee|tees|tshirt|tshirts|shirt|shirts|top|tops|tank|polo)\b/i],
];

const SANS_STACK = "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
const MONO_STACK = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

/** Strict allow-list validation for `/media/demo/:folder/:slug` parameters. */
export function isValidDemoPlaceholderParams(folder: string, slug: string): boolean {
  return (
    folder.length <= MAX_SEGMENT_LENGTH
    && slug.length <= MAX_SEGMENT_LENGTH
    && SAFE_FOLDER.test(folder)
    && SAFE_SLUG.test(slug)
  );
}

/** Escapes text for safe inclusion inside XML/SVG attributes and text nodes. */
export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Classifies a slug or product title into a clean-room retail artwork category, or null when opaque. */
export function classifyDemoArtwork(input: string): DemoArtworkKind | null {
  const normalized = input.replace(/[_-]+/g, " ").trim();
  if (!normalized) return null;
  for (const [kind, pattern] of ARTWORK_PATTERNS) {
    if (pattern.test(normalized)) return kind;
  }
  return null;
}

function clampLabel(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_TITLE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_TITLE_LENGTH - 3).trimEnd()}...`;
}

function displayLabelFor(stem: string, title?: string): string | null {
  if (title !== undefined) {
    const trimmed = clampLabel(title);
    return trimmed || null;
  }
  if (HEX_ONLY_STEM.test(stem)) return null;
  const words = stem
    .replace(/(?:[-_]\d+)+$/, "")
    .split(/[-_]+/)
    .filter((part) => part.length > 0 && !/^\d+$/.test(part));
  if (words.length === 0) return null;
  const formatted = words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
  return clampLabel(formatted);
}

function renderRetailArtwork(kind: DemoArtworkKind, p: Palette): string {
  switch (kind) {
    case "hoodie":
      return [
        // Relaxed pullover hoodie silhouette with structured hood, drawstrings, kangaroo pocket, and ribbed cuffs/hem
        `<path d="M326 244c0-44 33-74 74-74s74 30 74 74c0 24-12 42-28 52h-92c-16-10-28-28-28-52Z" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M352 246c0-25 21-44 48-44s48 19 48 44c0 17-10 31-24 38h-48c-14-7-24-21-24-38Z" fill="${p.accent}" fill-opacity="0.72"/>`,
        `<path d="M336 276l-96 34-46 156 54 18 34-106v150h236V378l34 106 54-18-46-156-96-34-64 24-64-24Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M282 500h236v28H282Z" fill="${p.accentSoft}" fill-opacity="0.55" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<path d="M200 448l48 16-6 20-48-16Z" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="6" stroke-linejoin="round"/>`,
        `<path d="M600 448l-48 16 6 20 48-16Z" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="6" stroke-linejoin="round"/>`,
        `<path d="M334 402h132l18 76H316l18-76Z" fill="${p.accentSoft}" fill-opacity="0.48" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<line x1="382" y1="296" x2="378" y2="362" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="418" y1="296" x2="422" y2="362" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<circle cx="378" cy="364" r="5" fill="${p.accent}"/>`,
        `<circle cx="422" cy="364" r="5" fill="${p.accent}"/>`,
      ].join("");

    case "tee":
      return [
        // Structured boxy studio tee with ribbed crewneck and stitched hems
        `<path d="M336 220c14 28 38 42 64 42s50-14 64-42l104 44-34 86-46-18v194H312V332l-46 18-34-86 104-44Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M342 222c14 26 36 38 58 38s44-12 58-38c-16 10-36 16-58 16s-42-6-58-16Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<path d="M312 496h176v30H312Z" fill="${p.accentSoft}" fill-opacity="0.45"/>`,
        `<line x1="312" y1="496" x2="488" y2="496" stroke="${p.stroke}" stroke-width="5" stroke-dasharray="8 8"/>`,
        `<line x1="242" y1="324" x2="296" y2="344" stroke="${p.accent}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="558" y1="324" x2="504" y2="344" stroke="${p.accent}" stroke-width="6" stroke-linecap="round"/>`,
        `<rect x="424" y="318" width="38" height="44" rx="5" fill="${p.accentSoft}" fill-opacity="0.55" stroke="${p.stroke}" stroke-width="6"/>`,
      ].join("");

    case "beanie":
      return [
        // Knit cuffed beanie with crown darts, vertical rib lines, and woven cuff tag
        `<path d="M266 410c0-108 58-184 134-184s134 76 134 184H266Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M400 226c-38 36-56 102-56 184" fill="none" stroke="${p.accentSoft}" stroke-width="7" stroke-linecap="round"/>`,
        `<path d="M400 226c38 36 56 102 56 184" fill="none" stroke="${p.accentSoft}" stroke-width="7" stroke-linecap="round"/>`,
        `<line x1="400" y1="226" x2="400" y2="410" stroke="${p.accentSoft}" stroke-width="7" stroke-linecap="round"/>`,
        `<rect x="248" y="396" width="304" height="108" rx="28" fill="${p.accent}" fill-opacity="0.86" stroke="${p.stroke}" stroke-width="8"/>`,
        `<line x1="288" y1="404" x2="288" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="326" y1="404" x2="326" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="364" y1="404" x2="364" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="402" y1="404" x2="402" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="440" y1="404" x2="440" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="478" y1="404" x2="478" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<line x1="516" y1="404" x2="516" y2="496" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="5"/>`,
        `<rect x="444" y="428" width="46" height="40" rx="6" fill="${p.surface}" stroke="${p.stroke}" stroke-width="6"/>`,
      ].join("");

    case "cap":
      return [
        // Structured 6-panel baseball cap with crown button, panel seams, and curved brim
        `<circle cx="378" cy="238" r="14" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7"/>`,
        `<path d="M236 420c0-96 64-174 146-174 80 0 140 68 144 156l-290 18Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M378 246c-42 32-64 94-64 170" fill="none" stroke="${p.accentSoft}" stroke-width="7" stroke-linecap="round"/>`,
        `<path d="M382 246c38 30 58 84 62 162" fill="none" stroke="${p.accentSoft}" stroke-width="7" stroke-linecap="round"/>`,
        `<circle cx="322" cy="304" r="6" fill="${p.stroke}" fill-opacity="0.45"/>`,
        `<circle cx="436" cy="304" r="6" fill="${p.stroke}" fill-opacity="0.45"/>`,
        `<path d="M230 422c72-18 176-26 296-18 42 4 68 22 68 42 0 18-24 28-64 28-92 0-198-12-300-22-10-2-14-26 0-30Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M254 440c96 10 198 18 282 16" fill="none" stroke="${p.surface}" stroke-opacity="0.65" stroke-width="5" stroke-linecap="round"/>`,
      ].join("");

    case "slides":
      return [
        // Minimalist studio slide pair (overhead architectural view of left & right contoured footbeds + matte straps)
        `<rect x="260" y="218" width="120" height="314" rx="60" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<rect x="278" y="236" width="84" height="278" rx="42" fill="${p.accentSoft}" fill-opacity="0.32" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="4"/>`,
        `<path d="M252 310c0-14 12-24 26-24h84c14 0 26 10 26 24v64c0 14-12 24-26 24h-84c-14 0-26-10-26-24v-64Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<line x1="274" y1="342" x2="366" y2="342" stroke="${p.surface}" stroke-opacity="0.55" stroke-width="5" stroke-linecap="round"/>`,
        `<rect x="420" y="236" width="120" height="314" rx="60" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<rect x="438" y="254" width="84" height="278" rx="42" fill="${p.accentSoft}" fill-opacity="0.32" stroke="${p.stroke}" stroke-opacity="0.35" stroke-width="4"/>`,
        `<path d="M412 328c0-14 12-24 26-24h84c14 0 26 10 26 24v64c0 14-12 24-26 24h-84c-14 0-26-10-26-24v-64Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<line x1="434" y1="360" x2="526" y2="360" stroke="${p.surface}" stroke-opacity="0.55" stroke-width="5" stroke-linecap="round"/>`,
      ].join("");

    case "sunglasses":
      return [
        // Sculpted modern acetate eyewear with keyhole bridge, tinted lenses, and specular highlights
        `<path d="M188 334h424v28l-16 14c-8 66-52 104-112 104-54 0-84-32-84-86 0-12-8-18-16-18s-16 6-16 18c0 54-30 86-84 86-60 0-104-38-112-104l-16-14v-28Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="9" stroke-linejoin="round"/>`,
        `<path d="M222 356h144c2 62-22 102-72 102-48 0-74-36-72-102Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<path d="M434 356h144c2 66-24 102-72 102-50 0-74-40-72-102Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<line x1="252" y1="382" x2="294" y2="430" stroke="${p.surface}" stroke-opacity="0.72" stroke-width="7" stroke-linecap="round"/>`,
        `<line x1="280" y1="376" x2="306" y2="406" stroke="${p.surface}" stroke-opacity="0.45" stroke-width="5" stroke-linecap="round"/>`,
        `<line x1="464" y1="382" x2="506" y2="430" stroke="${p.surface}" stroke-opacity="0.72" stroke-width="7" stroke-linecap="round"/>`,
        `<line x1="492" y1="376" x2="518" y2="406" stroke="${p.surface}" stroke-opacity="0.45" stroke-width="5" stroke-linecap="round"/>`,
        `<rect x="200" y="346" width="14" height="6" rx="3" fill="${p.stroke}"/>`,
        `<rect x="586" y="346" width="14" height="6" rx="3" fill="${p.stroke}"/>`,
      ].join("");

    case "sweatpants":
      return [
        // Tailored relaxed sweatpants with drawstring waistband, slant pockets, and ribbed cuffs
        `<path d="M300 214h200l22 316h-90l-32-194-32 194h-90l22-316Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<rect x="300" y="214" width="200" height="40" rx="8" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<rect x="278" y="504" width="90" height="26" rx="6" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7"/>`,
        `<rect x="432" y="504" width="90" height="26" rx="6" fill="${p.accent}" stroke="${p.stroke}" stroke-width="7"/>`,
        `<path d="M300 272c22 14 34 38 34 68" fill="none" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<path d="M500 272c-22 14-34 38-34 68" fill="none" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="392" y1="254" x2="386" y2="310" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="408" y1="254" x2="414" y2="310" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
      ].join("");

    case "shorts":
      return [
        // Studio athletic shorts with elastic waistband, center cords, and side pockets
        `<path d="M276 250h248l28 242H422l-22-76-22 76H248l28-242Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<rect x="276" y="250" width="248" height="44" rx="10" fill="${p.accent}" fill-opacity="0.88" stroke="${p.stroke}" stroke-width="8"/>`,
        `<path d="M274 316c24 14 38 38 38 68" fill="none" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<path d="M526 316c-24 14-38 38-38 68" fill="none" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="390" y1="294" x2="382" y2="352" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="410" y1="294" x2="418" y2="352" stroke="${p.stroke}" stroke-width="6" stroke-linecap="round"/>`,
        `<line x1="252" y1="468" x2="376" y2="468" stroke="${p.accentSoft}" stroke-width="6"/>`,
        `<line x1="424" y1="468" x2="548" y2="468" stroke="${p.accentSoft}" stroke-width="6"/>`,
      ].join("");

    case "jacket":
      return [
        // Structured fleece/overshirt zip jacket with spread collar, chest yoke, and welt pockets
        `<path d="M332 232l-94 38-46 174 58 18 32-112v176h236V350l32 112 58-18-46-174-94-38-68 24-68-24Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M348 214h104l16 42-68 24-68-24 16-42Z" fill="${p.accent}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M282 326h236v26H282Z" fill="${p.accentSoft}" fill-opacity="0.48"/>`,
        `<line x1="400" y1="280" x2="400" y2="526" stroke="${p.stroke}" stroke-width="7"/>`,
        `<rect x="392" y="294" width="16" height="24" rx="4" fill="${p.accent}" stroke="${p.stroke}" stroke-width="5"/>`,
        `<line x1="316" y1="418" x2="354" y2="458" stroke="${p.stroke}" stroke-width="7" stroke-linecap="round"/>`,
        `<line x1="484" y1="418" x2="446" y2="458" stroke="${p.stroke}" stroke-width="7" stroke-linecap="round"/>`,
      ].join("");

    case "tote":
      return [
        // Architectural studio canvas tote with twin webbing straps and stitched gusset panel
        `<path d="M338 308v-54c0-36 28-64 62-64s62 28 62 64v54" fill="none" stroke="${p.stroke}" stroke-width="11" stroke-linecap="round"/>`,
        `<path d="M264 308h272l-20 220H284l-20-220Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<path d="M280 468h240l-4 60H284l-4-60Z" fill="${p.accent}" fill-opacity="0.86" stroke="${p.stroke}" stroke-width="7" stroke-linejoin="round"/>`,
        `<rect x="322" y="308" width="32" height="44" rx="4" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="6"/>`,
        `<rect x="446" y="308" width="32" height="44" rx="4" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="6"/>`,
        `<rect x="342" y="376" width="116" height="62" rx="10" fill="${p.accentSoft}" fill-opacity="0.45" stroke="${p.stroke}" stroke-width="6"/>`,
      ].join("");

    case "vessel":
      return [
        // Minimalist split-glaze ceramic studio mug
        `<path d="M498 312h38c34 0 58 26 58 64s-24 64-58 64h-38" fill="none" stroke="${p.stroke}" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>`,
        `<path d="M498 312h38c34 0 58 26 58 64s-24 64-58 64h-38" fill="none" stroke="${p.surface}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`,
        `<rect x="274" y="256" width="224" height="270" rx="28" fill="${p.surface}" stroke="${p.stroke}" stroke-width="8"/>`,
        `<path d="M274 398h224v100a28 28 0 0 1-28 28H302a28 28 0 0 1-28-28V398Z" fill="${p.accent}" fill-opacity="0.86" stroke="${p.stroke}" stroke-width="8"/>`,
        `<line x1="274" y1="398" x2="498" y2="398" stroke="${p.stroke}" stroke-width="7"/>`,
        `<line x1="312" y1="296" x2="312" y2="368" stroke="${p.accentSoft}" stroke-width="8" stroke-linecap="round"/>`,
      ].join("");
  }
}

/** Renders a deterministic, self-contained clean-room retail SVG placeholder for a validated demo folder and slug. */
export function renderDemoPlaceholderSvg(
  folder: string,
  slug: string,
  options?: DemoPlaceholderOptions,
): string {
  if (!isValidDemoPlaceholderParams(folder, slug)) {
    throw new Error("Invalid demo placeholder parameters");
  }
  // Hash without the file extension so `.svg`, `.jpg`, `.png`, and `.webp` for the same slug render identically.
  const stem = slug.replace(/\.[^.]+$/, "");
  const titleKey = options?.title ? `|${options.title}` : "";
  const digest = createHash("sha256").update(`archway-demo-placeholder-v2:${folder}/${stem}${titleKey}`).digest();
  const palette = PALETTES[digest[0]! % PALETTES.length]!;
  const detectedKind =
    (options?.title ? classifyDemoArtwork(options.title) : null)
    ?? classifyDemoArtwork(stem);
  const kind: DemoArtworkKind = detectedKind ?? DEMO_ARTWORK_KINDS[digest[1]! % DEMO_ARTWORK_KINDS.length]!;
  const vec = GRADIENT_VECTORS[digest[2]! % GRADIENT_VECTORS.length]!;
  const haloShiftX = ((digest[3]! % 9) - 4) * 14;
  const haloShiftY = ((digest[4]! % 9) - 4) * 14;
  const editionNumber = String((digest[5]! % 89) + 10);
  const categoryLabel = ARTWORK_LABELS[kind];
  const displayLabel = displayLabelFor(stem, options?.title);
  const safeAriaLabel = escapeXml(displayLabel ? `${displayLabel} (${categoryLabel.toLowerCase()})` : `Demo ${categoryLabel.toLowerCase()} illustration`);

  const captionMarkup = displayLabel
    ? [
        `<text x="400" y="640" text-anchor="middle" font-family="${MONO_STACK}" font-size="16" font-weight="600" letter-spacing="3.5" fill="${palette.stroke}" fill-opacity="0.62">${escapeXml(categoryLabel)}</text>`,
        `<text x="400" y="684" text-anchor="middle" font-family="${SANS_STACK}" font-size="28" font-weight="600" fill="${palette.stroke}">${escapeXml(displayLabel)}</text>`,
      ].join("")
    : [
        `<text x="400" y="648" text-anchor="middle" font-family="${MONO_STACK}" font-size="17" font-weight="600" letter-spacing="4" fill="${palette.stroke}" fill-opacity="0.72">${escapeXml(categoryLabel)}</text>`,
        `<line x1="336" y1="674" x2="464" y2="674" stroke="${palette.stroke}" stroke-opacity="0.22" stroke-width="3" stroke-linecap="round"/>`,
      ].join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" width="800" height="800" role="img" aria-label="${safeAriaLabel}" data-artwork="${kind}">`,
    `<defs>`,
    `<linearGradient id="bg" x1="${vec.x1}" y1="${vec.y1}" x2="${vec.x2}" y2="${vec.y2}">`,
    `<stop offset="0%" stop-color="${palette.bgStart}"/>`,
    `<stop offset="100%" stop-color="${palette.bgEnd}"/>`,
    `</linearGradient>`,
    `<radialGradient id="glow" cx="50%" cy="44%" r="48%">`,
    `<stop offset="0%" stop-color="${palette.surface}" stop-opacity="0.92"/>`,
    `<stop offset="100%" stop-color="${palette.surface}" stop-opacity="0"/>`,
    `</radialGradient>`,
    `</defs>`,
    `<rect width="800" height="800" fill="url(#bg)"/>`,
    `<circle cx="${400 + haloShiftX}" cy="${364 + haloShiftY}" r="286" fill="url(#glow)"/>`,
    `<rect x="38" y="38" width="724" height="724" rx="30" fill="none" stroke="${palette.accentSoft}" stroke-opacity="0.65" stroke-width="2.5"/>`,
    `<circle cx="92" cy="94" r="7" fill="${palette.accent}" fill-opacity="0.75"/>`,
    `<circle cx="114" cy="94" r="7" fill="${palette.accentSoft}" fill-opacity="0.8"/>`,
    `<text x="708" y="100" text-anchor="end" font-family="${MONO_STACK}" font-size="14" font-weight="600" letter-spacing="2.5" fill="${palette.stroke}" fill-opacity="0.45">NO. ${editionNumber}</text>`,
    `<ellipse cx="400" cy="566" rx="146" ry="18" fill="${palette.stroke}" fill-opacity="0.09"/>`,
    renderRetailArtwork(kind, palette),
    captionMarkup,
    `</svg>`,
  ].join("");
}

const MAX_CACHE_ENTRIES = 128;

type PlaceholderEntry = {
  raw: Buffer;
  hash: string;
  br?: Buffer;
  gzip?: Buffer;
};

/** Public read-only Hono sub-app serving `GET /media/demo/:folder/:slug`. */
export function demoPlaceholderRoutes(): Hono {
  const app = new Hono();
  const cache = new Map<string, PlaceholderEntry>();

  const getOrRender = (folder: string, slug: string): PlaceholderEntry => {
    const stem = slug.replace(/\.[^.]+$/, "");
    const key = `${folder}/${stem}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const raw = Buffer.from(renderDemoPlaceholderSvg(folder, slug), "utf8");
    const hash = createHash("sha256").update(raw).digest("hex").slice(0, 24);
    const entry: PlaceholderEntry = { raw, hash };
    cache.set(key, entry);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return entry;
  };

  app.get("/media/demo/:folder/:slug", async (c) => {
    const folder = c.req.param("folder");
    const slug = c.req.param("slug");
    if (!isValidDemoPlaceholderParams(folder, slug)) {
      return c.json({ error: "invalid demo media path" }, 400, {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
    }
    const entry = getOrRender(folder, slug);
    const encoding = negotiateEncoding(c.req.header("accept-encoding"));
    const etag = encoding ? `"${entry.hash}-${encoding}"` : `"${entry.hash}"`;
    const baseHeaders: Record<string, string> = {
      ...DEMO_PLACEHOLDER_HEADERS,
      etag,
      vary: "Accept-Encoding",
    };

    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    if (encoding) {
      let encoded = entry[encoding];
      if (!encoded) {
        encoded = await compressBuffer(entry.raw, encoding);
        entry[encoding] = encoded;
      }
      baseHeaders["content-encoding"] = encoding;
      return new Response(c.req.method === "HEAD" ? null : new Uint8Array(encoded), { status: 200, headers: baseHeaders });
    }

    return new Response(c.req.method === "HEAD" ? null : new Uint8Array(entry.raw), { status: 200, headers: baseHeaders });
  });
  return app;
}
