// Lists every type.field the Storefront query corpus selects.
import { parse, visit } from "graphql";
import { loadStorefrontQueries } from "./lib/oracle.ts";

const out = new Map();
for (const d of loadStorefrontQueries()) {
  if (!d.query) continue;
  const path = [];
  visit(parse(d.query), {
    Field: {
      enter(n) {
        path.push(n.name.value);
        const p = path.slice(-2).join(".");
        out.set(p, (out.get(p) ?? new Set()).add(d.op));
      },
      leave() {
        path.pop();
      },
    },
  });
}
const parents = new Map();
for (const k of out.keys()) {
  const [a, b] = k.split(".");
  if (!b) continue;
  (parents.get(a) ?? parents.set(a, new Set()).get(a)).add(b);
}
for (const [a, s] of [...parents].sort()) console.log(a.padEnd(22), [...s].sort().join(" "));
