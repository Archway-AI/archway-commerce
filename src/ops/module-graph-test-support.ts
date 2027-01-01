import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/** Imports `entryRelPath` in a fresh Node subprocess and returns the sorted `src/`-relative `.ts` modules loaded eagerly. */
export function measureEagerModules(entryRelPath: string): string[] {
  const entryUrl = pathToFileURL(resolve(REPO_ROOT, entryRelPath)).href;
  const script = `
    import { registerHooks } from "node:module";
    const loaded = new Set();
    registerHooks({
      load(url, context, nextLoad) {
        const marker = "/src/";
        const idx = url.indexOf(marker);
        if (idx !== -1 && url.endsWith(".ts")) {
          loaded.add(url.slice(idx + marker.length));
        }
        return nextLoad(url, context);
      },
    });
    await import(${JSON.stringify(entryUrl)});
    process.stdout.write(JSON.stringify([...loaded].sort()));
  `;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return JSON.parse(stdout) as string[];
}
