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

  it("keeps the Content editor save bar sticky and the list controls and statuses distinct", () => {
    const css = stripCssComments(readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8"));
    expect(css).toMatch(/\.cms-save\s*\{[^}]*\bsticky\b[^}]*\btop-\d/);
    expect(css).toMatch(/\.cms-tools[^{}]*\{[^}]*\bflex\b[^}]*\bgap-\d/);
    for (const control of ["button", "select"]) {
      expect(css).toMatch(new RegExp(`[.]cms-tools ${control}[^{}]*[{][^}]*\\bmin-h-\\d[^}]*\\bborder\\b`));
    }
    expect(css).toMatch(/\.cms-status::before\s*\{[^}]*bg-current/);
    expect(css).toMatch(/\.cms-status-published\s*\{[^}]*text-success/);
    expect(css).toMatch(/\.cms-status-draft\s*\{[^}]*text-info/);
    expect(css).toMatch(/\.cms-status-scheduled\s*\{[^}]*text-warning/);
  });

  it("uses the Archway app surface with its default light and dark ink tokens", () => {
    const layout = readFileSync(path.join(SRC_DIR, "app/layout.tsx"), "utf8");
    expect(layout).toContain('data-ds-surface="app"');
    expect(layout).toContain('data-ds-theme="archway"');
    expect(layout).toContain('data-ds-mode="light"');
    expect(layout).not.toContain("data-ds-preset");
    const css = stripCssComments(readFileSync(path.join(UI_DIST_DIR, "styles.css"), "utf8"));
    const globals = stripCssComments(readFileSync(path.join(SRC_DIR, "app/globals.css"), "utf8"));
    const light = css.split("[data-ds-preset='teal'],")[1]?.split("}")[0];
    expect(light).toContain("--ds-accent: var(--ds-foreground);");
    expect(light).toContain("--ds-brand: var(--ds-foreground);");
    expect(light).toContain("--ds-on-brand: var(--ds-on-ink);");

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
      "--ds-foreground": "#fafaf9",
      "--ds-chart-teal": "#5eead4",
      "--ds-on-ink": "#09090b",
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

  it("draws one menu and one h1: the shared frame's, in admin-shell.tsx", () => {
    const sourceFiles = walkFiles(SRC_DIR)
      .filter((file) => file.endsWith(".tsx"))
      .map((file) => ({ file: path.relative(SRC_DIR, file).replace(/\\/g, "/"), text: readFileSync(file, "utf8") }));

    expect(findSecondMenus(sourceFiles)).toEqual([]);

    // Prove the guard catches each kind.
    expect(findSecondMenus([
      { file: "components/example.tsx", text: 'import { Sidebar } from "@archwayai/ui/shell";' },
      { file: "app/(admin)/example/page.tsx", text: "export default () => <h1>Example</h1>;" },
    ])).toEqual(["components/example.tsx", "app/(admin)/example/page.tsx"]);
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

const OLD_MENU = /import\s*\{[^}]*\b(?:Sidebar\w*|useSidebar|ArchwayAppShell|AppShell|Header|OrgSwitcher|NavUser)\b[^}]*\}\s*from\s*["']@archwayai\/ui\/shell["']/;

/** Files that draw a menu of their own, or an h1 inside the shared menu. A page gives its title to the title bar with <Page> or <FramePage>. */
function findSecondMenus(files: readonly { file: string; text: string }[]): string[] {
  return files
    .filter(({ file, text }) => {
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const insideMenu = file.startsWith("app/(admin)/") || file.startsWith("components/");
      return OLD_MENU.test(code) || (insideMenu && /<h1[\s>]/.test(code));
    })
    .map(({ file }) => file);
}
