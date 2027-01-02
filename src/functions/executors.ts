// Governed executors for Wasm functions: install, enable, disable. Each executor re-validates its
// plain-JSON parameters before writing inside the shared governance transaction wrapper.
import { expectedVersion, object, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import { personOnly } from "../governance/person-only.ts";
import type { Executors } from "../governance/run.ts";
import { installFunctionInput } from "./admin-input.ts";
import { deleteFunction, installFunction, setFunctionEnabled } from "./store.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const id = (p: Params) => uuid(p.id, "id");
const version = (p: Params) => expectedVersion({ expectedVersion: p.expectedVersion }, undefined);

export function functionExecutors(write: Write): Executors {
  return {
    "cm.function.install": personOnly("install a function", write(201, (tx, org, p) => {
      const input = installFunctionInput(body(p));
      return installFunction(tx, org, input, input.appId ? uuid(p.installationId, "installationId") : undefined);
    })),
    "cm.function.enable": write(200, (tx, org, p) => setFunctionEnabled(tx, org, id(p), version(p), true)),
    "cm.function.disable": write(200, (tx, org, p) => setFunctionEnabled(tx, org, id(p), version(p), false)),
    "cm.function.delete": write(200, (tx, org, p) => deleteFunction(tx, org, id(p), p.expectedVersion === undefined ? undefined : version(p))),
  };
}
