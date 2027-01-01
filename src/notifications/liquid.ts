// Sandboxed Liquid renderer for merchant-editable notification templates.
// No file system, no network, no prototype traversal, bounded parse/render/memory/output limits.
import { createRequire } from "node:module";
import type { FS, Liquid as LiquidEngine, Template } from "liquidjs";

const requireModule = createRequire(import.meta.url);
let liquidMod: typeof import("liquidjs") | undefined;
const getLiquid = (): typeof import("liquidjs") => (liquidMod ??= requireModule("liquidjs") as typeof import("liquidjs"));
let parse5Mod: typeof import("parse5") | undefined;
const getParse5 = (): typeof import("parse5") => (parse5Mod ??= requireModule("parse5") as typeof import("parse5"));

type FilterThis = { context: { getSync: (path: string[]) => unknown } };
import { esc, formatMoney, oneLine } from "../email/templates.ts";
import type { Rendered } from "../email/templates.ts";
import { fractionDigits, majorUnits } from "../format.ts";

export class TemplateRenderError extends Error {
  readonly code: "SANDBOX_VIOLATION" | "LIMIT_EXCEEDED" | "SYNTAX_ERROR" | "RENDER_ERROR";
  constructor(code: TemplateRenderError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TemplateRenderError";
    this.code = code;
  }
}

export type RenderLimits = {
  maxSourceBytes: number;
  maxSubjectBytes: number;
  maxOutputBytes: number;
  renderLimitMs: number;
  templateLimit: number;
  memoryLimit: number;
};

/**
 * A merchant moving a heavily customised template from another platform may paste up to 512 KiB of source, and its mail may render up to 512 KiB.
 * Time (renderLimitMs), steps (templateLimit) and filter memory (memoryLimit) stay as tight as before, so a bigger template is not a costlier loop.
 */
export const DEFAULT_RENDER_LIMITS: RenderLimits = {
  maxSourceBytes: 512 * 1024,
  maxSubjectBytes: 1024,
  maxOutputBytes: 512 * 1024,
  renderLimitMs: 250,
  templateLimit: 10_000,
  memoryLimit: 2_000_000,
};

const blockedFs = (): never => {
  throw new TemplateRenderError("SANDBOX_VIOLATION", "File system access is disabled in notification templates");
};

const DISABLED_FS: FS = {
  sep: "/",
  exists: async () => blockedFs(),
  existsSync: () => blockedFs(),
  readFile: async () => blockedFs(),
  readFileSync: () => blockedFs(),
  resolve: () => blockedFs(),
  dirname: () => "",
  fallback: () => undefined,
  contains: async () => false,
};

function toMinor(value: unknown, currency: string): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.round(value));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return BigInt(Math.round(parsed * 10 ** fractionDigits(currency)));
  }
  return null;
}

function currencyFromFilter(ctx: FilterThis): string {
  const top = ctx.context.getSync(["currency"]);
  if (typeof top === "string" && /^[A-Za-z]{3}$/.test(top)) return top.toUpperCase();
  const shop = ctx.context.getSync(["shop", "currency"]);
  if (typeof shop === "string" && /^[A-Za-z]{3}$/.test(shop)) return shop.toUpperCase();
  const order = ctx.context.getSync(["order", "currency"]);
  if (typeof order === "string" && /^[A-Za-z]{3}$/.test(order)) return order.toUpperCase();
  return "USD";
}

function formatMoneyPlain(minor: bigint, currency: string): string {
  const digits = fractionDigits(currency);
  const amount = Number(minor) / 10 ** digits;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(amount);
  } catch {
    return amount.toFixed(digits);
  }
}

function formatMoneyWithoutCurrency(minor: bigint, currency: string): string {
  const digits = fractionDigits(currency);
  return (Number(minor) / 10 ** digits).toFixed(digits);
}

/** The amount with its symbol, and with no fraction at all when the fraction is zero: 2500 USD is $25, 2550 USD is $25.50, 2500 JPY is ¥2,500. */
export function formatMoneyWithoutTrailingZeros(minor: bigint, currency: string): string {
  const amount = majorUnits(minor, currency);
  const fraction = Number.isInteger(amount) ? 0 : fractionDigits(currency);
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(amount);
  } catch {
    return amount.toFixed(fraction);
  }
}

const FORBIDDEN_TAGS = ["include", "render", "layout"] as const;

// The parse cache keeps sources up to 64 KiB (every default and almost every edited template). A larger source, up to maxSourceBytes, is parsed
// for each render on an engine of its own size and never cached, so a few pasted 500 KiB templates cannot push the shop's everyday ASTs out of memory.
const MAX_CACHED_SOURCE_BYTES = 64 * 1024;
const MAX_CACHED_TEMPLATES = 256;
const MAX_TOTAL_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_NODES_PER_ENTRY = 1_500;
const MAX_TOTAL_NODES = 40_000;

type RenderFrame = {
  steps: number;
  emittedBytes: number;
  templateLimit: number;
  maxOutputBytes: number;
};

function createSandboxedEngine(escapeHtml: boolean, strictVariables: boolean, parseLimit: number) {
  const { Liquid } = getLiquid();
  const engine = new Liquid({
    fs: DISABLED_FS,
    root: [],
    partials: [],
    layouts: [],
    relativeReference: false,
    dynamicPartials: false,
    ownPropertyOnly: true,
    strictVariables,
    strictFilters: true,
    lenientIf: !strictVariables,
    parseLimit,
    ...(escapeHtml ? { outputEscape: (v: unknown) => esc(String(v ?? "")) } : {}),
  });

  // LiquidJS 10.x declares templateLimit in its types but does not enforce it in renderTemplates;
  // wrap renderTemplates to deterministically bound both execution steps and real-time emitted bytes.
  // Nested Liquid tags share a frame. A reentrant renderSync gets its own.
  const frames: RenderFrame[] = [];
  const origRenderTemplates = engine.renderer.renderTemplates.bind(engine.renderer);
  engine.renderer.renderTemplates = function* (templates, ctx, emitter) {
    const frame = frames[frames.length - 1];
    frame.steps += Math.max(1, templates.length);
    if (frame.steps > frame.templateLimit) {
      throw new TemplateRenderError("LIMIT_EXCEEDED", `Template exceeded maximum render step limit (${frame.templateLimit})`);
    }
    function countOutput(s: string) {
      frame.emittedBytes += Buffer.byteLength(s, "utf8");
      if (frame.emittedBytes > frame.maxOutputBytes) {
        throw new TemplateRenderError("LIMIT_EXCEEDED", `Rendered output exceeds ${frame.maxOutputBytes} bytes`);
      }
    }
    const target = emitter ?? {
      buffer: "",
      write(chunk: unknown) {
        if (chunk === undefined || chunk === null) return;
        const s = String(chunk);
        countOutput(s);
        this.buffer += s;
      },
    };
    if (emitter && !("__archwayBounded" in emitter)) {
      const origWrite = emitter.write.bind(emitter);
      emitter.write = (chunk: unknown) => {
        if (chunk !== undefined && chunk !== null) {
          countOutput(String(chunk));
        }
        origWrite(chunk);
      };
      (emitter as unknown as Record<string, unknown>).__archwayBounded = true;
    }
    return yield* origRenderTemplates(templates, ctx, target);
  };

  for (const tagName of FORBIDDEN_TAGS) {
    engine.registerTag(tagName, {
      parse() {
        throw new TemplateRenderError("SANDBOX_VIOLATION", `Tag "${tagName}" is disabled in notification templates`);
      },
      render() {
        throw new TemplateRenderError("SANDBOX_VIOLATION", `Tag "${tagName}" is disabled in notification templates`);
      },
    });
  }

  engine.registerFilter("money", function (this: FilterThis, value: unknown, explicitCurrency?: unknown) {
    const currency = typeof explicitCurrency === "string" && /^[A-Za-z]{3}$/.test(explicitCurrency) ? explicitCurrency.toUpperCase() : currencyFromFilter(this);
    const minor = toMinor(value, currency);
    if (minor === null) return "";
    return formatMoneyPlain(minor, currency);
  });

  engine.registerFilter("money_with_currency", function (this: FilterThis, value: unknown, explicitCurrency?: unknown) {
    const currency = typeof explicitCurrency === "string" && /^[A-Za-z]{3}$/.test(explicitCurrency) ? explicitCurrency.toUpperCase() : currencyFromFilter(this);
    const minor = toMinor(value, currency);
    if (minor === null) return "";
    return formatMoney(minor, currency);
  });

  engine.registerFilter("money_without_trailing_zeros", function (this: FilterThis, value: unknown, explicitCurrency?: unknown) {
    const currency = typeof explicitCurrency === "string" && /^[A-Za-z]{3}$/.test(explicitCurrency) ? explicitCurrency.toUpperCase() : currencyFromFilter(this);
    const minor = toMinor(value, currency);
    if (minor === null) return "";
    return formatMoneyWithoutTrailingZeros(minor, currency);
  });

  engine.registerFilter("money_without_currency", function (this: FilterThis, value: unknown, explicitCurrency?: unknown) {
    const currency = typeof explicitCurrency === "string" && /^[A-Za-z]{3}$/.test(explicitCurrency) ? explicitCurrency.toUpperCase() : currencyFromFilter(this);
    const minor = toMinor(value, currency);
    if (minor === null) return "";
    return formatMoneyWithoutCurrency(minor, currency);
  });

  return { engine, frames };
}

const engines = new Map<string, ReturnType<typeof createSandboxedEngine>>();
/** Engines for sources above the cache's size, one per mode at the default source limit; a caller's own larger limit gets a fresh engine. */
const largeEngines = new Map<string, ReturnType<typeof createSandboxedEngine>>();
type CacheEntry = { parsed: Template[]; sourceBytes: number; nodes: number };
const parsedTemplates = new Map<string, CacheEntry>();
let cachedSourceBytes = 0;
let cachedNodes = 0;

function countAstNodes(parsed: Template[]): number {
  const { toValueSync } = getLiquid();
  const pending = [parsed];
  let nodes = 0;
  while (pending.length) {
    const templates = pending.pop()!;
    nodes += templates.length;
    if (nodes > MAX_NODES_PER_ENTRY) break;
    for (const template of templates) {
      if (template.children) pending.push(toValueSync(template.children(false, true)));
    }
  }
  return nodes;
}

function parseCached(engine: LiquidEngine, key: string, source: string, sourceBytes: number): Template[] {
  const hit = parsedTemplates.get(key);
  if (hit) {
    parsedTemplates.delete(key);
    parsedTemplates.set(key, hit);
    return hit.parsed;
  }

  const parsed = engine.parse(source);
  const nodes = countAstNodes(parsed);
  if (nodes > MAX_NODES_PER_ENTRY) return parsed;

  while (
    parsedTemplates.size >= MAX_CACHED_TEMPLATES ||
    cachedSourceBytes + sourceBytes > MAX_TOTAL_SOURCE_BYTES ||
    cachedNodes + nodes > MAX_TOTAL_NODES
  ) {
    const [oldest, entry] = parsedTemplates.entries().next().value!;
    parsedTemplates.delete(oldest);
    cachedSourceBytes -= entry.sourceBytes;
    cachedNodes -= entry.nodes;
  }
  parsedTemplates.set(key, { parsed, sourceBytes, nodes });
  cachedSourceBytes += sourceBytes;
  cachedNodes += nodes;
  return parsed;
}

type P5Attr = { name: string; value: string };
type P5Node = {
  nodeName: string;
  tagName?: string;
  attrs?: P5Attr[];
  childNodes?: P5Node[];
  value?: string;
};

const SKIP_TAGS = new Set(["head", "style", "script"]);
const BLOCK_NEWLINE_TAGS = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "li", "table", "section", "caption",
]);

function normalizeText(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\u2212/g, "-");
}

function attrOf(node: P5Node, name: string): string | undefined {
  return node.attrs?.find((a) => a.name.toLowerCase() === name)?.value;
}

function isRowHeaderTh(node: P5Node): boolean {
  if ((node.tagName ?? node.nodeName).toLowerCase() !== "th") return false;
  return attrOf(node, "scope")?.toLowerCase() === "row";
}

function collectPlainText(root: P5Node): string {
  const parts: string[] = [];
  const stack: P5Node[] = [];
  const children = root.childNodes ?? [];
  for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      parts.push(normalizeText(node.value ?? ""));
      continue;
    }
    if (node.nodeName === "#comment" || node.nodeName === "#documentType") continue;
    const tag = (node.tagName ?? node.nodeName).toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    const kids = node.childNodes ?? [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** Converts rendered HTML into a readable plain-text email alternative, preserving http(s) links. */
export function htmlToText(html: string): string {
  const doc = getParse5().parse(html, { scriptingEnabled: false }) as unknown as P5Node;
  const parts: string[] = [];
  type Frame =
    | { kind: "text"; text: string }
    | { kind: "node"; node: P5Node; rowHeader?: boolean };
  const stack: Frame[] = [{ kind: "node", node: doc }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "text") {
      parts.push(frame.text);
      continue;
    }
    const { node, rowHeader } = frame;
    if (node.nodeName === "#text") {
      parts.push(normalizeText(node.value ?? ""));
      continue;
    }
    if (node.nodeName === "#comment" || node.nodeName === "#documentType") continue;

    const tag = (node.tagName ?? node.nodeName).toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    if (tag === "br") {
      parts.push("\n");
      continue;
    }
    if (tag === "a") {
      const href = attrOf(node, "href")?.trim();
      if (href && /^https?:\/\//i.test(href)) {
        const cleanLabel = collectPlainText(node);
        parts.push(cleanLabel && cleanLabel !== href ? `${cleanLabel}: ${href}` : href);
        continue;
      }
    }

    if (tag === "li") parts.push("- ");

    let suffix: string | undefined;
    if (rowHeader) suffix = ": ";
    else if (tag === "td" || tag === "th") suffix = "  ";
    else if (BLOCK_NEWLINE_TAGS.has(tag)) suffix = "\n";

    if (suffix !== undefined) stack.push({ kind: "text", text: suffix });

    const children = node.childNodes;
    if (children && children.length > 0) {
      const nextFrames: Frame[] = [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]!;
        if (isRowHeaderTh(child)) {
          let j = i + 1;
          while (j < children.length && children[j]!.nodeName === "#text" && /^\s*$/.test(children[j]!.value ?? "")) {
            j += 1;
          }
          if (j < children.length && (children[j]!.tagName ?? children[j]!.nodeName).toLowerCase() === "td") {
            nextFrames.push({ kind: "node", node: child, rowHeader: true });
            i = j - 1;
            continue;
          }
        }
        nextFrames.push({ kind: "node", node: child });
      }
      for (let i = nextFrames.length - 1; i >= 0; i -= 1) {
        stack.push(nextFrames[i]!);
      }
    }
  }

  const lines = parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim());

  const collapsed: string[] = [];
  for (const line of lines) {
    if (!line && (collapsed.length === 0 || collapsed[collapsed.length - 1] === "")) continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") collapsed.pop();
  return collapsed.join("\n") + "\n";
}

function classifyError(error: unknown): TemplateRenderError {
  if (error instanceof TemplateRenderError) return error;
  const err = error as Error & { name?: string; originalError?: unknown };
  if (err?.originalError instanceof TemplateRenderError) return err.originalError;
  const msg = err?.message ?? String(error);
  if (/renderLimit|templateLimit|memoryLimit|parseLimit|limit exceeded/i.test(msg)) {
    return new TemplateRenderError("LIMIT_EXCEEDED", `Template exceeded sandbox limit: ${msg}`, { cause: error });
  }
  if (err?.name === "ParseError" || err?.name === "TokenizationError") {
    return new TemplateRenderError("SYNTAX_ERROR", msg, { cause: error });
  }
  return new TemplateRenderError("RENDER_ERROR", msg, { cause: error });
}

export type RenderTemplateOptions = {
  cache?: boolean;
  strictVariables?: boolean;
  limits?: Partial<RenderLimits>;
};

export function renderLiquidTemplate(
  template: { subject: string; body: string; text?: string },
  context: Record<string, unknown>,
  options: RenderTemplateOptions = {},
): Rendered {
  const limits: RenderLimits = { ...DEFAULT_RENDER_LIMITS, ...options.limits };
  const strict = options.strictVariables === true;

  const { subject: subjectSource, body: bodySource, text: textSource } = template;
  const subjectBytes = Buffer.byteLength(subjectSource, "utf8");
  if (subjectBytes > limits.maxSourceBytes) {
    throw new TemplateRenderError("LIMIT_EXCEEDED", "Subject template exceeds maximum source size");
  }
  const bodyBytes = Buffer.byteLength(bodySource, "utf8");
  if (bodyBytes > limits.maxSourceBytes) {
    throw new TemplateRenderError("LIMIT_EXCEEDED", "Body template exceeds maximum source size");
  }
  const textBytes = textSource ? Buffer.byteLength(textSource, "utf8") : 0;
  if (textBytes > limits.maxSourceBytes) {
    throw new TemplateRenderError("LIMIT_EXCEEDED", "Text template exceeds maximum source size");
  }

  function renderPart(source: string, sourceBytes: number, escapeHtml: boolean, maxOutputBytes: number): string {
    const mode = `${escapeHtml}:${strict}:`;
    // LiquidJS checks UTF-16 length at parse time. The UTF-8 checks above cover
    // tighter limits even on hits. Larger sources need a private parse limit.
    const sharedEngine = sourceBytes <= MAX_CACHED_SOURCE_BYTES;
    const sharedLarge = !sharedEngine && limits.maxSourceBytes === DEFAULT_RENDER_LIMITS.maxSourceBytes;
    let sandbox = sharedEngine ? engines.get(mode) : sharedLarge ? largeEngines.get(mode) : undefined;
    if (!sandbox) {
      sandbox = createSandboxedEngine(escapeHtml, strict, sharedEngine ? MAX_CACHED_SOURCE_BYTES : limits.maxSourceBytes);
      if (sharedEngine) engines.set(mode, sandbox);
      else if (sharedLarge) largeEngines.set(mode, sandbox);
    }
    const { engine, frames } = sandbox;
    frames.push({ steps: 0, emittedBytes: 0, templateLimit: limits.templateLimit, maxOutputBytes });
    try {
      const parsed = sharedEngine && options.cache !== false
        ? parseCached(engine, mode + source, source, sourceBytes)
        : engine.parse(source);
      return String(
        engine.renderSync(parsed, context, {
          strictVariables: strict,
          ownPropertyOnly: true,
          renderLimit: limits.renderLimitMs,
          templateLimit: limits.templateLimit,
          memoryLimit: limits.memoryLimit,
        }),
      );
    } catch (error) {
      throw classifyError(error);
    } finally {
      frames.pop();
    }
  }

  const rawSubject = renderPart(subjectSource, subjectBytes, false, limits.maxSubjectBytes);
  const subject = oneLine(rawSubject);
  if (Buffer.byteLength(subject, "utf8") > limits.maxSubjectBytes) {
    throw new TemplateRenderError("LIMIT_EXCEEDED", `Rendered subject exceeds ${limits.maxSubjectBytes} bytes`);
  }

  const html = renderPart(bodySource, bodyBytes, true, limits.maxOutputBytes);
  if (Buffer.byteLength(html, "utf8") > limits.maxOutputBytes) {
    throw new TemplateRenderError("LIMIT_EXCEEDED", `Rendered output exceeds ${limits.maxOutputBytes} bytes`);
  }

  let text: string;
  if (textSource !== undefined) {
    text = renderPart(textSource, textBytes, false, limits.maxOutputBytes);
    if (Buffer.byteLength(text, "utf8") > limits.maxOutputBytes) {
      throw new TemplateRenderError("LIMIT_EXCEEDED", `Rendered text exceeds ${limits.maxOutputBytes} bytes`);
    }
  } else {
    text = htmlToText(html);
  }

  return { subject, html, text };
}
