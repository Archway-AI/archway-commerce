// The suites `pnpm verify` knows, in --list order. release is not here: it is fast + money + contract + db (+ ui with a browser), see cli.ts.
// chaos is not part of release: it is the nightly / pre-release fault-injection gate (docs/verification-chaos.md).
import type { Suite } from "../run.ts";
import { chaos } from "./chaos.ts";
import { contract } from "./contract.ts";
import { db } from "./db.ts";
import { fast } from "./fast.ts";
import { money } from "./money.ts";
import { stripeSandbox } from "./stripe-sandbox.ts";
import { ui } from "./ui.ts";

export const SUITES: Suite[] = [fast, money, contract, ui, db, stripeSandbox, chaos];
export const RELEASE = { name: "release", parts: ["fast", "money", "contract", "db", "ui"] };
export const SUITE_NAMES = [...SUITES.map((s) => s.name), RELEASE.name];
