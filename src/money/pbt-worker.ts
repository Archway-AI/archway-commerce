// Worker thread runner for parallel PBT1 walks: each OS thread owns its own Hono app, FakeStripe, and Postgres DB.
import { parentPort, workerData } from "node:worker_threads";
import { executeWalk, generateWalk, openPbtWorld } from "./pbt-engine.ts";
import type { WalkFailure, WalkSpec } from "./pbt-engine.ts";

type WorkerInput = {
  workerId: number;
  seeds: number[];
  reportAll: boolean;
  stopBuffer: SharedArrayBuffer;
};

type WorkerOutput = {
  totalSteps: number;
  failures: { spec: WalkSpec; failure: WalkFailure }[];
};

const input = workerData as WorkerInput;
const stopFlag = new Int32Array(input.stopBuffer);

const world = await openPbtWorld(`pbt${input.workerId}`);
let totalSteps = 0;
const failures: { spec: WalkSpec; failure: WalkFailure }[] = [];

try {
  for (const seed of input.seeds) {
    if (!input.reportAll && Atomics.load(stopFlag, 0) !== 0) break;
    const spec = generateWalk(seed);
    const result = await executeWalk(world, spec);
    if (result.ok) {
      totalSteps += result.stepsExecuted;
    } else {
      totalSteps += result.failure.stepIndex + 1;
      failures.push({ spec, failure: result.failure });
      if (!input.reportAll) {
        Atomics.store(stopFlag, 0, 1);
        break;
      }
    }
  }
} finally {
  await world.close();
}

const out: WorkerOutput = { totalSteps, failures };
parentPort!.postMessage(out);
