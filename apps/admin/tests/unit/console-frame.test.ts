import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConsoleFrame, type ConsoleFrameState } from "../../src/lib/console-frame.ts";
import { DocShim, type NodeShim } from "./dom-shim.ts";

const CONSOLE = "https://console.example.test";

function makeFrame(orgId: string, orgName: string, nullableLinks = false): ConsoleFrame {
  return {
    schema: "archway.console-frame.v1",
    org: { id: orgId, name: orgName, role: "owner" },
    otherOrgs: [],
    apps: [{ slug: "campaigns", name: "Campaigns", url: "https://campaigns.example.test", group: "engage", storeScope: "required", storeIds: ["store_1"] }],
    stores: [{ id: "store_1", name: `${orgName} Store`, host: "archway" }],
    attention: { total: 0, byApp: {}, incomplete: [] },
    links: {
      home: "/",
      stores: "/stores",
      attention: "/attention",
      people: nullableLinks ? null : "/people",
      orgSettings: nullableLinks ? null : "/settings",
      mySettings: "/settings/profile",
    },
  };
}

type PendingRequest = {
  signal: AbortSignal | undefined;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
};

let doc: DocShim;
let container: NodeShim;
let root: ReturnType<typeof createRoot> | null = null;
let seen: ConsoleFrameState[];
let requests: PendingRequest[];

function Probe({ sessionKey }: { sessionKey: string | null }) {
  const value = useConsoleFrame(sessionKey);
  seen.push(value);
  return null;
}

const latest = () => seen.at(-1)!;
const flush = () => act(async () => { await new Promise((r) => setImmediate(r)); });

async function renderKey(sessionKey: string | null) {
  await act(async () => {
    root!.render(createElement(Probe, { sessionKey }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  seen = [];
  requests = [];
  doc = new DocShim();
  container = doc.createElement("div");
  doc.body.appendChild(container);
  const win = { document: doc, HTMLIFrameElement: class HTMLIFrameElement {} };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("fetch", vi.fn((_input: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    requests.push({ signal: init?.signal ?? undefined, resolve, reject });
  })));
  root = createRoot(container as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => { current.unmount(); });
  }
  vi.unstubAllGlobals();
});

describe("useConsoleFrame", () => {
  it("asks nobody when the session did not come from Console", async () => {
    await renderKey(null);
    expect(latest()).toBe("none");
    expect(requests).toHaveLength(0);
  });

  it("turns Console's relative paths into whole addresses on Console's origin, keeping null links null", async () => {
    await renderKey("shop_a:key_1");
    expect(latest()).toBe("loading");
    expect(requests).toHaveLength(1);
    requests[0]!.resolve(Response.json({ frame: makeFrame("org_a", "Alpha Group"), consoleUrl: CONSOLE }));
    await flush();
    const frame = latest();
    expect(typeof frame).toBe("object");
    if (typeof frame === "object") {
      expect(frame.links).toEqual({
        home: `${CONSOLE}/`,
        stores: `${CONSOLE}/stores`,
        attention: `${CONSOLE}/attention`,
        people: `${CONSOLE}/people`,
        orgSettings: `${CONSOLE}/settings`,
        mySettings: `${CONSOLE}/settings/profile`,
      });
    }

    await renderKey("shop_b:key_2");
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(Response.json({ frame: makeFrame("org_b", "Beta Group", true), consoleUrl: CONSOLE }));
    await flush();
    const second = latest();
    expect(typeof second).toBe("object");
    if (typeof second === "object") {
      expect(second.links.people).toBeNull();
      expect(second.links.orgSettings).toBeNull();
      expect(second.links.home).toBe(`${CONSOLE}/`);
    }
  });

  it("clears the old organization's menu at once when the session changes, with no moment beside the new store", async () => {
    await renderKey("shop_a:key_1");
    requests[0]!.resolve(Response.json({ frame: makeFrame("org_a", "Alpha Group"), consoleUrl: CONSOLE }));
    await flush();
    const first = latest();
    expect(typeof first === "object" && first.org.name).toBe("Alpha Group");

    // Switching to another store or organization drops Org A on the very first render, before Org B answers.
    seen = [];
    await renderKey("shop_b:key_2");
    expect(seen.every((value) => value === "loading")).toBe(true);
    expect(requests).toHaveLength(2);

    requests[1]!.resolve(Response.json({ frame: makeFrame("org_b", "Beta Group"), consoleUrl: CONSOLE }));
    await flush();
    const second = latest();
    expect(typeof second === "object" && second.org.name).toBe("Beta Group");

    // Switching to a staff key and back to a new Console session never flashes Beta Group.
    await renderKey(null);
    expect(latest()).toBe("none");
    seen = [];
    await renderKey("shop_c:key_3");
    expect(seen.every((value) => value === "loading")).toBe(true);
    expect(requests).toHaveLength(3);
  });

  it("drops a late answer that arrives for a previous session", async () => {
    await renderKey("shop_a:key_1");
    expect(requests).toHaveLength(1);
    const oldRequest = requests[0]!;

    await renderKey("shop_b:key_2");
    expect(requests).toHaveLength(2);
    expect(oldRequest.signal?.aborted).toBe(true);

    // Late answer for Org A arrives before Org B: ignored.
    oldRequest.resolve(Response.json({ frame: makeFrame("org_a", "Alpha Group"), consoleUrl: CONSOLE }));
    await flush();
    expect(latest()).toBe("loading");

    // Org B answers: shown.
    requests[1]!.resolve(Response.json({ frame: makeFrame("org_b", "Beta Group"), consoleUrl: CONSOLE }));
    await flush();
    const current = latest();
    expect(typeof current === "object" && current.org.name).toBe("Beta Group");

    // Even when a new session settles first and an older session's request resolves afterward, the newer session stays.
    await renderKey("shop_c:key_3");
    const lateSecond = requests[2]!;
    await renderKey("shop_d:key_4");
    requests[3]!.resolve(Response.json({ frame: makeFrame("org_d", "Delta Group"), consoleUrl: CONSOLE }));
    await flush();
    lateSecond.resolve(Response.json({ frame: makeFrame("org_c", "Gamma Group"), consoleUrl: CONSOLE }));
    await flush();
    const settled = latest();
    expect(typeof settled === "object" && settled.org.name).toBe("Delta Group");
  });

  it("falls back to unavailable when /api/console/frame fails or returns no frame", async () => {
    await renderKey("shop_a:key_1");
    requests[0]!.resolve(Response.json({ frame: null, consoleUrl: null }));
    await flush();
    expect(latest()).toBe("unavailable");

    await renderKey("shop_b:key_2");
    requests[1]!.reject(new TypeError("fetch failed"));
    await flush();
    expect(latest()).toBe("unavailable");
  });
});
