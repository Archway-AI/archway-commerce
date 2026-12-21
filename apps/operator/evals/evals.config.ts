import { defineEvalConfig } from "eve/evals";

export default defineEvalConfig({
  maxConcurrency: 1,
  timeoutMs: 120_000,
  setup() {
    if (process.env.ARCHWAY_OPERATOR_EVAL !== "1" || !process.env.ARCHWAY_MCP_TOKEN) {
      throw new Error("Run pnpm eval to start the local mock model and seeded shop.");
    }
  },
});
