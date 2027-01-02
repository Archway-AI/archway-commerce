import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("markets/admin lazy region initialization", () => {
  test("importing src/markets/admin.ts does not eagerly build KNOWN_COUNTRIES via Intl.DisplayNames; first parseRegions() builds and caches it", () => {
    const entryUrl = pathToFileURL(resolve(REPO_ROOT, "src/markets/admin.ts")).href;
    const script = `
      const OriginalDisplayNames = Intl.DisplayNames;
      let ctorCalls = 0;
      let ofCalls = 0;
      Intl.DisplayNames = function PatchedDisplayNames(locales, options) {
        ctorCalls++;
        const inner = new OriginalDisplayNames(locales, options);
        return {
          of(code) {
            ofCalls++;
            return inner.of(code);
          },
          resolvedOptions() {
            return inner.resolvedOptions();
          },
        };
      };

      const mod = await import(${JSON.stringify(entryUrl)});
      const afterImport = { ctorCalls, ofCalls };

      const empty = mod.parseRegions([]);
      const afterEmpty = { ctorCalls, ofCalls };

      const first = mod.parseRegions(["us", { countryCode: "ca" }]);
      const afterFirst = { ctorCalls, ofCalls };

      const second = mod.parseRegions(["gb"]);
      const afterSecond = { ctorCalls, ofCalls };

      let invalidCode = null;
      try {
        mod.parseRegions(["ZZ"]);
      } catch (err) {
        invalidCode = err.code ?? err.message;
      }

      let dupCode = null;
      try {
        mod.parseRegions(["US", "us"]);
      } catch (err) {
        dupCode = err.code ?? err.message;
      }

      process.stdout.write(JSON.stringify({
        afterImport,
        empty,
        afterEmpty,
        first,
        afterFirst,
        second,
        afterSecond,
        invalidCode,
        dupCode,
      }));
    `;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const out = JSON.parse(stdout) as {
      afterImport: { ctorCalls: number; ofCalls: number };
      empty: string[];
      afterEmpty: { ctorCalls: number; ofCalls: number };
      first: string[];
      afterFirst: { ctorCalls: number; ofCalls: number };
      second: string[];
      afterSecond: { ctorCalls: number; ofCalls: number };
      invalidCode: string | null;
      dupCode: string | null;
    };

    assert.deepEqual(out.afterImport, { ctorCalls: 0, ofCalls: 0 }, "importing markets/admin.ts must not call Intl.DisplayNames eagerly");
    assert.deepEqual(out.empty, []);
    assert.deepEqual(out.afterEmpty, { ctorCalls: 0, ofCalls: 0 }, "empty region list does not need to build KNOWN_COUNTRIES");
    assert.deepEqual(out.first, ["CA", "US"]);
    assert.equal(out.afterFirst.ctorCalls, 1, "first non-empty parseRegions builds KNOWN_COUNTRIES via shared displayNames('region')");
    assert.equal(out.afterFirst.ofCalls, 676);
    assert.deepEqual(out.second, ["GB"]);
    assert.deepEqual(out.afterSecond, out.afterFirst, "subsequent parseRegions calls must reuse cached KNOWN_COUNTRIES without rescanning");
    assert.equal(out.invalidCode, "INVALID");
    assert.equal(out.dupCode, "TAKEN");
  });
});
