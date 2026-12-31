// Deterministic, zero-I/O SVG placeholders for seeded demo catalog images when no external CDN mapping is configured.
// Mounted at GET /media/demo/:folder/:slug so quickstart Admin and Storefront views render crisp, distinct imagery locally.
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { compressBuffer, matchesIfNoneMatch } from "../http/compression.ts";
import { negotiateEncoding } from "../http/content-negotiation.ts";

const MAX_SEGMENT_LENGTH = 80;
const SAFE_FOLDER = /^[a-z0-9_-]{1,80}$/;
const SAFE_SLUG = /^[a-z0-9_-]+\.(?:svg|jpg|png|webp)$/;

export const DEMO_PLACEHOLDER_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "image/svg+xml; charset=utf-8",
  "cache-control": "public, max-age=86400, immutable",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

type Palette = Readonly<{
  bgStart: string;
  bgEnd: string;
  surface: string;
  accent: string;
  accentSoft: string;
  stroke: string;
}>;

const PALETTES: readonly Palette[] = [
  { bgStart: "#F5F0EA", bgEnd: "#E9DFD3", surface: "#FCF9F5", accent: "#B86B4B", accentSoft: "#D8A891", stroke: "#6E3F2B" },
  { bgStart: "#EEF3EE", bgEnd: "#DCE6DD", surface: "#F7FAF7", accent: "#5E7F64", accentSoft: "#A3BCA6", stroke: "#38503D" },
  { bgStart: "#EEF1F6", bgEnd: "#DCE2EC", surface: "#F7F9FC", accent: "#54688A", accentSoft: "#9EACC4", stroke: "#33415C" },
  { bgStart: "#F6F2E9", bgEnd: "#EAE1CE", surface: "#FBF9F4", accent: "#A68246", accentSoft: "#D2BA8D", stroke: "#614B25" },
  { bgStart: "#F6EFEF", bgEnd: "#EBDCDD", surface: "#FBF7F7", accent: "#A66871", accentSoft: "#D3A8AE", stroke: "#633B41" },
  { bgStart: "#EDF4F3", bgEnd: "#D8E7E5", surface: "#F6FAFA", accent: "#4B7F7B", accentSoft: "#97BCB9", stroke: "#2C4E4B" },
  { bgStart: "#F1F2F4", bgEnd: "#E1E4E8", surface: "#F8F9FA", accent: "#626B78", accentSoft: "#AAB1BC", stroke: "#373E47" },
  { bgStart: "#F4EEE6", bgEnd: "#E6DACB", surface: "#FAF7F2", accent: "#8F6A4A", accentSoft: "#C4AA92", stroke: "#543D29" },
  { bgStart: "#F2EFF6", bgEnd: "#E3DCEC", surface: "#F9F7FB", accent: "#74618E", accentSoft: "#B3A5C7", stroke: "#463958" },
  { bgStart: "#EDF2F6", bgEnd: "#D9E4EE", surface: "#F6F9FC", accent: "#4C728F", accentSoft: "#9AB3C7", stroke: "#2C4559" },
  { bgStart: "#F4F3E8", bgEnd: "#E6E3CE", surface: "#FAF9F3", accent: "#7E7E49", accentSoft: "#B9B992", stroke: "#4B4B2A" },
  { bgStart: "#F7EFEA", bgEnd: "#ECDDD4", surface: "#FCF8F5", accent: "#B3735B", accentSoft: "#D8AE9E", stroke: "#6B4232" },
];

const GRADIENT_VECTORS: readonly Readonly<{ x1: string; y1: string; x2: string; y2: string }>[] = [
  { x1: "0%", y1: "0%", x2: "100%", y2: "100%" },
  { x1: "100%", y1: "0%", x2: "0%", y2: "100%" },
  { x1: "0%", y1: "15%", x2: "100%", y2: "85%" },
  { x1: "50%", y1: "0%", x2: "50%", y2: "100%" },
];

/** Strict allow-list validation for `/media/demo/:folder/:slug` parameters. */
export function isValidDemoPlaceholderParams(folder: string, slug: string): boolean {
  return (
    folder.length <= MAX_SEGMENT_LENGTH
    && slug.length <= MAX_SEGMENT_LENGTH
    && SAFE_FOLDER.test(folder)
    && SAFE_SLUG.test(slug)
  );
}

function renderEmblem(variant: number, p: Palette): string {
  switch (variant) {
    case 0:
      // Architectural arch
      return [
        `<path d="M276 520V364c0-68.5 55.5-124 124-124s124 55.5 124 124v156H276Z" fill="${p.accentSoft}" fill-opacity="0.45" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<path d="M332 520V382c0-37.6 30.4-68 68-68s68 30.4 68 68v138H332Z" fill="${p.accent}" fill-opacity="0.88"/>`,
        `<circle cx="400" cy="368" r="22" fill="${p.surface}"/>`,
      ].join("");
    case 1:
      // Layered studio cards
      return [
        `<rect x="292" y="256" width="236" height="264" rx="28" fill="${p.accentSoft}" fill-opacity="0.45" transform="rotate(-7 410 388)"/>`,
        `<rect x="282" y="268" width="236" height="264" rx="28" fill="${p.surface}" stroke="${p.stroke}" stroke-width="10"/>`,
        `<circle cx="400" cy="364" r="54" fill="${p.accent}" fill-opacity="0.9"/>`,
        `<rect x="336" y="452" width="128" height="16" rx="8" fill="${p.accentSoft}"/>`,
        `<rect x="360" y="482" width="80" height="12" rx="6" fill="${p.accentSoft}" fill-opacity="0.7"/>`,
      ].join("");
    case 2:
      // Isometric parcel cube
      return [
        `<polygon points="400,242 534,316 400,390 266,316" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<polygon points="266,316 400,390 400,536 266,462" fill="${p.surface}" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<polygon points="534,316 400,390 400,536 534,462" fill="${p.accent}" fill-opacity="0.85" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<line x1="333" y1="279" x2="467" y2="353" stroke="${p.stroke}" stroke-width="8" stroke-linecap="round"/>`,
      ].join("");
    case 3:
      // Concentric studio medallion
      return [
        `<circle cx="400" cy="388" r="144" fill="${p.accentSoft}" fill-opacity="0.35" stroke="${p.stroke}" stroke-width="10"/>`,
        `<circle cx="400" cy="388" r="96" fill="${p.surface}" stroke="${p.accent}" stroke-width="10"/>`,
        `<polygon points="400,322 456,388 400,454 344,388" fill="${p.accent}"/>`,
        `<circle cx="400" cy="388" r="18" fill="${p.surface}"/>`,
      ].join("");
    case 4:
      // Minimalist tote / merchandise bag
      return [
        `<path d="M342 316v-26c0-32 26-58 58-58s58 26 58 58v26" fill="none" stroke="${p.stroke}" stroke-width="12" stroke-linecap="round"/>`,
        `<path d="M276 316h248l18 206a24 24 0 0 1-24 26H282a24 24 0 0 1-24-26l18-206Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<rect x="308" y="360" width="184" height="124" rx="16" fill="${p.accentSoft}" fill-opacity="0.5"/>`,
        `<circle cx="400" cy="422" r="30" fill="${p.accent}"/>`,
      ].join("");
    case 5:
      // Faceted prism diamond
      return [
        `<polygon points="400,236 534,370 400,540 266,370" fill="${p.surface}" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<polygon points="400,236 468,370 400,540 332,370" fill="${p.accentSoft}" fill-opacity="0.55" stroke="${p.stroke}" stroke-width="8" stroke-linejoin="round"/>`,
        `<polygon points="400,236 534,370 468,370" fill="${p.accent}" fill-opacity="0.75"/>`,
        `<line x1="266" y1="370" x2="534" y2="370" stroke="${p.stroke}" stroke-width="8"/>`,
      ].join("");
    case 6:
      // Minimalist ceramic vessel
      return [
        `<rect x="358" y="246" width="84" height="32" rx="12" fill="${p.accent}" stroke="${p.stroke}" stroke-width="9"/>`,
        `<path d="M368 278h64l18 52c44 26 68 74 60 128-6 42-38 78-110 78s-104-36-110-78c-8-54 16-102 60-128l18-52Z" fill="${p.surface}" stroke="${p.stroke}" stroke-width="10" stroke-linejoin="round"/>`,
        `<path d="M300 414h200c-8 48-38 82-100 82s-92-34-100-82Z" fill="${p.accentSoft}" fill-opacity="0.65"/>`,
        `<circle cx="400" cy="368" r="22" fill="${p.accent}"/>`,
      ].join("");
    default:
      // Modular catalog tiles
      return [
        `<rect x="272" y="260" width="116" height="116" rx="22" fill="${p.accent}" stroke="${p.stroke}" stroke-width="9"/>`,
        `<rect x="412" y="260" width="116" height="116" rx="22" fill="${p.surface}" stroke="${p.stroke}" stroke-width="9"/>`,
        `<rect x="272" y="400" width="116" height="116" rx="22" fill="${p.surface}" stroke="${p.stroke}" stroke-width="9"/>`,
        `<rect x="412" y="400" width="116" height="116" rx="22" fill="${p.accentSoft}" stroke="${p.stroke}" stroke-width="9"/>`,
        `<circle cx="470" cy="318" r="24" fill="${p.accentSoft}"/>`,
        `<circle cx="330" cy="458" r="24" fill="${p.accent}"/>`,
      ].join("");
  }
}

/** Renders a deterministic, self-contained SVG placeholder for a validated demo folder and slug. */
export function renderDemoPlaceholderSvg(folder: string, slug: string): string {
  if (!isValidDemoPlaceholderParams(folder, slug)) {
    throw new Error("Invalid demo placeholder parameters");
  }
  // Hash without the file extension so `.svg`, `.jpg`, `.png`, and `.webp` for the same slug render identically.
  const stem = slug.replace(/\.[^.]+$/, "");
  const digest = createHash("sha256").update(`archway-demo-placeholder-v1:${folder}/${stem}`).digest();
  const palette = PALETTES[digest[0]! % PALETTES.length]!;
  const emblemVariant = digest[1]! % 8;
  const vec = GRADIENT_VECTORS[digest[2]! % GRADIENT_VECTORS.length]!;
  const haloShiftX = ((digest[3]! % 9) - 4) * 14;
  const haloShiftY = ((digest[4]! % 9) - 4) * 14;
  const barWidthA = 160 + (digest[5]! % 5) * 24;
  const barWidthB = 96 + (digest[6]! % 4) * 20;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" width="800" height="800" role="img" aria-label="Demo catalog placeholder">`,
    `<defs>`,
    `<linearGradient id="bg" x1="${vec.x1}" y1="${vec.y1}" x2="${vec.x2}" y2="${vec.y2}">`,
    `<stop offset="0%" stop-color="${palette.bgStart}"/>`,
    `<stop offset="100%" stop-color="${palette.bgEnd}"/>`,
    `</linearGradient>`,
    `<radialGradient id="glow" cx="50%" cy="46%" r="48%">`,
    `<stop offset="0%" stop-color="${palette.surface}" stop-opacity="0.9"/>`,
    `<stop offset="100%" stop-color="${palette.surface}" stop-opacity="0"/>`,
    `</radialGradient>`,
    `</defs>`,
    `<rect width="800" height="800" fill="url(#bg)"/>`,
    `<circle cx="${400 + haloShiftX}" cy="${376 + haloShiftY}" r="280" fill="url(#glow)"/>`,
    `<rect x="44" y="44" width="712" height="712" rx="36" fill="none" stroke="${palette.accentSoft}" stroke-opacity="0.65" stroke-width="3"/>`,
    `<circle cx="116" cy="116" r="10" fill="${palette.accentSoft}" fill-opacity="0.7"/>`,
    `<circle cx="148" cy="116" r="10" fill="${palette.accent}" fill-opacity="0.5"/>`,
    `<circle cx="684" cy="684" r="12" fill="${palette.accentSoft}" fill-opacity="0.55"/>`,
    renderEmblem(emblemVariant, palette),
    `<rect x="${400 - Math.round(barWidthA / 2)}" y="612" width="${barWidthA}" height="14" rx="7" fill="${palette.stroke}" fill-opacity="0.22"/>`,
    `<rect x="${400 - Math.round(barWidthB / 2)}" y="642" width="${barWidthB}" height="10" rx="5" fill="${palette.stroke}" fill-opacity="0.14"/>`,
    `</svg>`,
  ].join("");
}

const MAX_CACHE_ENTRIES = 128;

type PlaceholderEntry = {
  svg: string;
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
    const svg = renderDemoPlaceholderSvg(folder, slug);
    const raw = Buffer.from(svg, "utf8");
    const hash = createHash("sha256").update(raw).digest("hex").slice(0, 24);
    const entry: PlaceholderEntry = { svg, raw, hash };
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
