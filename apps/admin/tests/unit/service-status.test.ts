import { expect, it } from "vitest";
import { serviceStatus } from "../../src/lib/service-status.ts";

it("counts failures even after a destination was disconnected", () => {
  const events = [{ status: "connected", failed7d: 1 }, { status: "not_connected", failed7d: 2 }];
  expect(serviceStatus({ events }).events).toEqual({ label: "3 events failed in the last 7 days", tone: "danger" });
});

it("distinguishes unread, idle, failed and active services", () => {
  for (const state of Object.values(serviceStatus({}))) expect(state.label).toBe("Not known");
  const states = serviceStatus({
    media: { problem: "Storage unavailable" }, email: { provider: "log", problem: null },
    channels: [{ enabled: true }, { enabled: false }], runs: [{ status: "running" }, { status: "failed" }],
  });
  expect(states.media).toEqual({ label: "Storage unavailable", tone: "danger" });
  expect(states.email.label).toBe("Log only");
  expect(states.channels.label).toBe("1 channel");
  expect(states.runs).toEqual({ label: "1 failed · 1 running", tone: "danger" });
  expect(serviceStatus({ runs: [] }).runs.label).toBe("None running");
});
