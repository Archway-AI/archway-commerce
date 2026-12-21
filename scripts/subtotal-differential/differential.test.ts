// The subtotal differential in CI (IMPSUB4): a few fixed seeds of generated orders (cases.ts), imported with this tree's code and read by it, and
// read again with the history m1/v1's import kept (an order imported before the upgrade). Every money field must be no further from the truth
// than m1/v1 showed it (compare.ts). m1/v1's figures, histories and stored rows are fixtures recorded by run.ts --record against an m1/v1 checkout:
// both imports store the same row and lines, so this tree's import with m1/v1's history is the order m1/v1 imported.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { generate, type Currency } from "./cases.ts";
import { compareShown, compareStored, type Finding } from "./compare.ts";
import { casesHash, CI_SEEDS, FIXTURES } from "./fixtures.ts";
import { importCases, loaderOf, readShown, setHistory, type Shown } from "./tree.ts";

type Recorded = { shown: Shown; history: unknown; stored: unknown };
const head = loaderOf(fileURLToPath(new URL("../../", import.meta.url)));

for (const seed of CI_SEEDS) {
  test(`seed ${seed}: every money field of every imported order is no further from the truth than m1/v1's`, async () => {
    const fixture = JSON.parse(readFileSync(`${FIXTURES}seed-${seed}.json`, "utf8")) as { count: number; cases: string; orders: Record<string, Recorded> };
    const cases = generate(seed, fixture.count);
    assert.equal(casesHash(cases), fixture.cases, "the generator makes other cases than the fixture's: record it again (run.ts --record)");
    const findings: Finding[] = [];
    for (const currency of ["USD", "JPY"] as Currency[]) {
      const group = cases.filter((c) => c.order.currency === currency);
      if (!group.length) continue;
      const shop = await importCases(head, currency, group, `difci${seed}${currency.toLowerCase()}`, true);
      try {
        const asHead = await readShown(head, shop.url, shop.orgId);
        await setHistory(head, shop.url, shop.orgId, Object.fromEntries(group.map((c) => [`#${c.order.n}`, fixture.orders[`#${c.order.n}`].history])));
        const asOld = await readShown(head, shop.url, shop.orgId);
        for (const c of group) {
          const base = fixture.orders[`#${c.order.n}`];
          findings.push(
            ...compareStored(c, base.stored, asHead[`#${c.order.n}`].stored),
            ...compareShown(c, base.shown, asHead[`#${c.order.n}`].shown, "imported and read by the head"),
            ...compareShown(c, base.shown, asOld[`#${c.order.n}`].shown, "imported by m1/v1, read by the head"),
          );
        }
      } finally {
        await shop.done();
      }
    }
    assert.deepEqual(findings, []);
  });
}
