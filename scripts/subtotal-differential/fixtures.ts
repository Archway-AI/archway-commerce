import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Case } from "./cases.ts";

/** Where run.ts --record writes m1/v1's figures of a seed, and differential.test.ts reads them. */
export const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
/** The seeds CI runs. */
export const CI_SEEDS = [1, 2, 3];

/** A digest of a seed's cases: a fixture recorded from other cases (the generator changed) is refused, not compared. */
export const casesHash = (cases: Case[]) => createHash("sha256").update(JSON.stringify(cases, (_, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");
