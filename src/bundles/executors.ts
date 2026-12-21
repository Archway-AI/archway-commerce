// What each bundle action does when governance lets it run. Each re-reads its parameters with the parsers the planners in routes.ts used.
import { object } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { createBundle, deleteBundle, updateBundle } from "./bundles.ts";
import { bundleCreateInput, bundleUpdateInput } from "./input.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;

export function bundleExecutors(write: Write): Executors {
  return {
    "cm.bundle.create": write(201, (tx, org, p) => createBundle(tx, org, bundleCreateInput(body(p)))),
    "cm.bundle.update": write(200, (tx, org, p) => updateBundle(tx, org, text(p, "id"), version(p), bundleUpdateInput(body(p)))),
    "cm.bundle.delete": write(200, (tx, org, p) => deleteBundle(tx, org, text(p, "id"), version(p))),
  };
}
