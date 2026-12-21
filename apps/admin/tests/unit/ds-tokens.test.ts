import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ADMIN_DIR = path.resolve(import.meta.dirname, "../..");
const SRC_DIR = path.join(ADMIN_DIR, "src");
const UI_DIST_DIR = path.join(ADMIN_DIR, "node_modules/@archwayai/ui/dist");

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractDefinedTokens(css: string): Set<string> {
  const defs = new Set<string>();
  for (const match of stripCssComments(css).matchAll(/(--ds-[a-z0-9-]+)\s*:/g)) {
    const token = match[1];
    if (token) defs.add(token);
  }
  return defs;
}

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walkFiles(full));
    else files.push(full);
  }
  return files;
}

describe("@archwayai/ui token coverage", () => {
  it("defines every --ds-* token referenced in apps/admin/src", () => {
    const stylesCss = readFileSync(path.join(UI_DIST_DIR, "styles.css"), "utf8");
    const shellCss = readFileSync(path.join(UI_DIST_DIR, "shell.css"), "utf8");
    const globalsCss = readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8");

    const defined = new Set<string>([
      ...extractDefinedTokens(stylesCss),
      ...extractDefinedTokens(shellCss),
      ...extractDefinedTokens(globalsCss),
    ]);

    const missing: { token: string; file: string }[] = [];
    for (const file of walkFiles(SRC_DIR)) {
      const raw = readFileSync(file, "utf8");
      const text = file.endsWith(".css")
        ? stripCssComments(raw)
        : raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const match of text.matchAll(/var\(\s*(--ds-[a-z0-9-]+)|(?:\(|\[)(--ds-[a-z0-9-]+)(?:\)|\])/g)) {
        const token = match[1] ?? match[2];
        if (token && !defined.has(token)) {
          missing.push({ token, file: path.relative(SRC_DIR, file) });
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("uses the Archway app surface with its default light and dark teal tokens", () => {
    const layout = readFileSync(path.join(SRC_DIR, "app/layout.tsx"), "utf8");
    expect(layout).toContain('data-ds-surface="app"');
    expect(layout).toContain('data-ds-theme="archway"');
    expect(layout).toContain('data-ds-mode="light"');
    expect(layout).not.toContain("data-ds-preset");
    const css = stripCssComments(readFileSync(path.join(UI_DIST_DIR, "styles.css"), "utf8"));
    const globals = stripCssComments(readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8"));
    const light = css.split("[data-ds-theme='archway']")[1]?.split("}")[0];
    expect(light).toContain("--ds-accent: #0f766e;");
    expect(light).toContain("--ds-brand: #0f766e;");
    expect(light).toContain("--ds-on-brand: #ffffff;");

    // The package now provides Obsidian. Admin must not keep a duplicate palette.
    expect(globals).not.toMatch(/--ds-ground\s*:/);
    const dark = Object.fromEntries(
      [...css.matchAll(/\[data-ds-mode=['"]dark['"]\]\s*\{([^}]+)\}/g)].flatMap(([, rule = ""]) =>
        [...rule.matchAll(/(--ds-[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
      ),
    );
    expect(dark).toMatchObject({
      "--ds-ground": "#09090b",
      "--ds-background": "#09090b",
      "--ds-rail": "#111114",
      "--ds-card": "#16161a",
      "--ds-surface": "#16161a",
      "--ds-overlay": "#1a1a1f",
      "--ds-subtle": "#1c1c21",
      "--ds-hover": "#24242b",
      "--ds-muted": "#d4d4d8",
      "--ds-line-strong": "#70707a",
      "--ds-accent": "#5eead4",
      "--ds-brand": "#5eead4",
      "--ds-on-brand": "#09090b",
    });
    expect(globals.match(/%23d4d4d8/g)).toHaveLength(2);
    expect(globals).toContain("--color-surface-subtle: var(--ds-subtle);");
  });

  it("drops vendored @archway-ai/docs-ui imports and dependencies", () => {
    const pkg = readFileSync(path.join(ADMIN_DIR, "package.json"), "utf8");
    const globalsCss = readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8");
    expect(pkg).not.toContain("@archway-ai/docs-ui");
    expect(pkg).not.toContain("./vendor/");
    expect(globalsCss).not.toContain("@archway-ai/docs-ui");
    expect(globalsCss).toContain('@import "@archwayai/ui/styles.css";');
  });

  it("takes @archwayai/ui from the registry at one exact version, and keeps no vendor folder", () => {
    const pkg = JSON.parse(readFileSync(path.join(ADMIN_DIR, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@archwayai/ui"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(existsSync(path.join(ADMIN_DIR, "vendor"))).toBe(false);
  });

  it("maps every custom semantic Tailwind color utility in apps/admin/src inside globals.css @theme inline", () => {
    const globalsCss = readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8");
    const sourceFiles = walkFiles(SRC_DIR)
      .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
      .map((file) => ({ file: path.relative(SRC_DIR, file), text: readFileSync(file, "utf8") }));

    expect(findMissingThemeColorUtilities(globalsCss, sourceFiles)).toEqual([]);

    // Prove the guard fails on the real PR #175 mistake (missing --color-surface-subtle in @theme inline).
    const brokenGlobals = globalsCss.replace(/\s*--color-surface-subtle:[^\n]+;/g, "");
    const caught = findMissingThemeColorUtilities(brokenGlobals, sourceFiles);
    expect(caught.length).toBeGreaterThan(0);
    expect(caught.every((entry) => entry.token === "--color-surface-subtle")).toBe(true);
  });

  it("restricts direct useSidebar imports from @archwayai/ui/shell to the hydration-safe wrapper in admin-shell.tsx", () => {
    const sourceFiles = walkFiles(SRC_DIR)
      .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
      .map((file) => ({ file: path.relative(SRC_DIR, file), text: readFileSync(file, "utf8") }));

    expect(findDirectUseSidebarImports(sourceFiles)).toEqual([]);

    // Prove the guard catches an unguarded direct import outside admin-shell.tsx.
    const caught = findDirectUseSidebarImports([
      {
        file: "app/(admin)/settings/example.tsx",
        text: 'import { useSidebar } from "@archwayai/ui/shell";\nexport function Example() { return useSidebar().viewport; }\n',
      },
    ]);
    expect(caught).toHaveLength(1);
    expect(caught[0]?.detail).toMatch(/useAdminSidebar/);
  });
});

function extractThemeInlineColors(globalsCss: string): Set<string> {
  const cleaned = stripCssComments(globalsCss);
  const block = /@theme\s+inline\s*\{([\s\S]*?)\}/.exec(cleaned)?.[1] ?? "";
  const colors = new Set<string>();
  for (const match of block.matchAll(/--color-([a-z0-9-]+)\s*:/g)) {
    if (match[1]) colors.add(match[1]);
  }
  return colors;
}

const SEMANTIC_COLOR_UTILITY =
  /(?<![A-Za-z0-9_-])(?:bg|text|border|ring|fill|stroke|divide|outline|placeholder|from|via|to|decoration)-(surface(?:-[a-z0-9-]+)?|line(?:-[a-z0-9-]+)?|primary(?:-[a-z0-9-]+)?|on-primary(?:-[a-z0-9-]+)?|fg|muted|dim|hover|success|warning|danger|info|focus|bg)(?:\/[0-9]+)?(?![A-Za-z0-9_-])/g;

function findMissingThemeColorUtilities(
  globalsCss: string,
  files: readonly { file: string; text: string }[],
): { file: string; utility: string; token: string }[] {
  const defined = extractThemeInlineColors(globalsCss);
  const missing: { file: string; utility: string; token: string }[] = [];
  const seen = new Set<string>();
  for (const { file, text } of files) {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const match of code.matchAll(SEMANTIC_COLOR_UTILITY)) {
      const colorName = match[1];
      if (!colorName || defined.has(colorName)) continue;
      const key = `${file}:${match[0]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      missing.push({
        file,
        utility: match[0],
        token: `--color-${colorName}`,
      });
    }
  }
  return missing;
}

const DIRECT_USE_SIDEBAR = /import\s*\{[^}]*\buseSidebar\b[^}]*\}\s*from\s*["']@archwayai\/ui\/shell["']/;

function findDirectUseSidebarImports(
  files: readonly { file: string; text: string }[],
): { file: string; detail: string }[] {
  const violations: { file: string; detail: string }[] = [];
  for (const { file, text } of files) {
    const normalized = file.replace(/\\/g, "/");
    if (normalized === "components/admin-shell.tsx") continue;
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (DIRECT_USE_SIDEBAR.test(code)) {
      violations.push({
        file: normalized,
        detail: "Do not import useSidebar from @archwayai/ui/shell directly (causes React 19 SSR hydration mismatches); use useAdminSidebar() in apps/admin/src/components/admin-shell.tsx.",
      });
    }
  }
  return violations;
}
