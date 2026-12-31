import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { AdminShell, type AdminShellClientProps } from "../../src/components/admin-shell.tsx";
import { commandsForRole, navForRole } from "../../src/lib/nav.ts";

type Search = (query: string, signal: AbortSignal) => Promise<{ label: string; group: string }[]>;
const frame = vi.hoisted(() => vi.fn());
vi.mock("@archwayai/ui/frame", () => ({ AppFrame: frame }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => vi.unstubAllGlobals());

test.each(["owner", "staff", "agent"] as const)("keeps creation shortcuts available to %s before typing", async role => {
  const props: AdminShellClientProps = {
    role, commands: commandsForRole(role), nav: navForRole(role),
    hasSettings: role !== "agent", consoleSession: null, accountName: "Sam",
    storeName: "Test store", storeAction: null, signOutAction: "/sign-out", children: null,
  };
  renderToStaticMarkup(createElement(AdminShell, props));
  const search: Search = frame.mock.lastCall![0].search.onSearchApp;
  vi.stubGlobal("document", { querySelector: () => null });
  const signal = new AbortController().signal;
  const expected = ["Create order", "Add product", "Create discount", "Review pending approvals"];
  if (role !== "agent") expected.push("Create checkout link");
  for (const query of ["", "  "]) {
    const entries = await search(query, signal);
    expect(entries.filter(entry => entry.group === "Do").map(entry => entry.label)).toEqual(expected);
  }
  expect(await search("c", signal)).toContainEqual(expect.objectContaining({ label: "Create order", group: "Create" }));
});
