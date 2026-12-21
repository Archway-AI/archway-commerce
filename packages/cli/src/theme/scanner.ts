// Reads a Shopify theme directory without running any of it. Only the seven theme directories are read, every path is checked to stay
// inside the theme, symbolic links anywhere in that tree are refused, and the file count and byte sizes are capped.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";

export const THEME_DIRS = ["assets", "config", "layout", "locales", "sections", "snippets", "templates"] as const;
export type ThemeDir = (typeof THEME_DIRS)[number];

export type ThemeFile = { path: string; dir: ThemeDir; text: string };
export type Diagnostic = { path: string; message: string };
export type ThemeScan = { files: ThemeFile[]; diagnostics: Diagnostic[] };

export type ScanLimits = { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };
export const DEFAULT_LIMITS: ScanLimits = { maxFiles: 5_000, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 };

/** Shopify only accepts these characters in theme file names. Anything else is skipped, so no name reaches a report or a generated file unchecked. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The files whose text the analysis reads. Images, fonts and other assets are counted but never opened. */
const TEXT_FILE = /\.(?:liquid|json|js)$/;
/** Shopify allows one level of folders, under templates/ (`templates/customers/`). */
const NESTED_DIRS = new Set<ThemeDir>(["templates"]);

function refuseLink(path: string, rel: string) {
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing the symbolic link ${JSON.stringify(rel)} in the theme`);
}

function readText(path: string, rel: string, listed: Stats, limit: number): string {
  // O_NOFOLLOW: a link swapped in after the directory listing fails here instead of being followed. O_NONBLOCK: a FIFO swapped in opens
  // without waiting for a writer, and is then refused as not a regular file.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${JSON.stringify(rel)} is not a regular file`);
    if (stat.dev !== listed.dev || stat.ino !== listed.ino) throw new Error(`${JSON.stringify(rel)} changed while the theme was being read`);
    if (stat.size > limit) throw new RangeError("too large");
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = readSync(fd, buffer, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function scanTheme(themeDir: string, limits: ScanLimits = DEFAULT_LIMITS): ThemeScan {
  let root;
  try {
    root = lstatSync(themeDir);
  } catch {
    throw new Error(`Could not read the theme directory ${JSON.stringify(themeDir)}`);
  }
  if (root.isSymbolicLink()) throw new Error("Refusing a theme directory that is a symbolic link");
  if (!root.isDirectory()) throw new Error(`${JSON.stringify(themeDir)} is not a directory`);

  const files: ThemeFile[] = [];
  const diagnostics: Diagnostic[] = [];
  let count = 0;
  let total = 0;

  const visit = (abs: string, rel: string, dir: ThemeDir, depth: number) => {
    const entries = readdirSync(abs, { withFileTypes: true }).map((e) => e.name).sort();
    for (const name of entries) {
      // Every entry counts, skipped ones included, so a theme cannot make the walk or its diagnostics unbounded.
      if (++count > limits.maxFiles) throw new Error(`The theme has more than ${limits.maxFiles} files and folders`);
      const childRel = `${rel}/${name}`;
      const childAbs = join(abs, name);
      refuseLink(childAbs, childRel);
      if (!FILE_NAME.test(name)) {
        diagnostics.push({ path: rel, message: `Skipped the entry ${JSON.stringify(name)}: Shopify theme file names use only letters, digits, ".", "_" and "-"` });
        continue;
      }
      const stat = lstatSync(childAbs);
      if (stat.isDirectory()) {
        if (depth === 0 && NESTED_DIRS.has(dir)) visit(childAbs, childRel, dir, depth + 1);
        else diagnostics.push({ path: childRel, message: "Skipped a folder Shopify does not load" });
        continue;
      }
      if (!stat.isFile()) {
        diagnostics.push({ path: childRel, message: "Skipped an entry that is not a regular file" });
        continue;
      }
      if (!TEXT_FILE.test(name)) continue;
      if (stat.size > limits.maxFileBytes) {
        diagnostics.push({ path: childRel, message: `Skipped a file larger than ${limits.maxFileBytes} bytes` });
        continue;
      }
      total += stat.size;
      if (total > limits.maxTotalBytes) throw new Error(`The theme's text files exceed ${limits.maxTotalBytes} bytes`);
      let text: string;
      try {
        text = readText(childAbs, childRel, stat, limits.maxFileBytes);
      } catch (e) {
        if (e instanceof RangeError) {
          diagnostics.push({ path: childRel, message: `Skipped a file larger than ${limits.maxFileBytes} bytes` });
          continue;
        }
        if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`Refusing the symbolic link ${JSON.stringify(childRel)} in the theme`);
        throw e;
      }
      files.push({ path: childRel, dir, text });
    }
  };

  for (const dir of THEME_DIRS) {
    const abs = join(themeDir, dir);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error(`Refusing the symbolic link ${JSON.stringify(dir)} in the theme`);
    if (!stat.isDirectory()) {
      diagnostics.push({ path: dir, message: "Expected a folder" });
      continue;
    }
    visit(abs, dir, dir, 0);
  }
  if (!files.some((f) => f.dir === "templates" || f.dir === "layout")) {
    throw new Error("No layout/ or templates/ files found: is this a Shopify theme directory?");
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, diagnostics };
}
