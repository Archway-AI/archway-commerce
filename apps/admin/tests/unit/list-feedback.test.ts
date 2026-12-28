import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import LoadError from "../../src/app/(admin)/error.tsx";
import PaymentsLoading from "../../src/app/(admin)/payments-check/loading.tsx";
import { loadRecentRecords, searchLiveRecords } from "../../src/lib/command-search.ts";
vi.mock("next/navigation", () => ({ usePathname: () => "/orders", useRouter: () => ({ refresh: vi.fn() }) }));


it("shows a retry without disclosing the thrown message", () => {
  const props = { error: new Error("engine detail"), reset: vi.fn() };
  const html = renderToStaticMarkup(createElement(LoadError, props));
  expect(html).toContain("Could not load this page");
  expect(html).toContain("Try again");
  expect(html).toContain("Try loading the page again.");
  expect(html).not.toContain(props.error.message);
});

it("renders the loading state while payment findings arrive", () => {
  const html = renderToStaticMarkup(createElement(PaymentsLoading));
  expect(html).toContain('aria-busy="true"');
  expect(html).toContain('data-state="loading"');
});

it("links only matching records and respects settings and finance access", async () => {
  const read = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
    if (String(url).endsWith("/draft-orders")) {
      return Response.json({ draftOrders: [{ id: "d1", name: "D123" }, { id: "d2", name: "D456" }] });
    }
    if (String(url).includes("/returns?")) return Response.json({ returns: [{ id: "r1", name: "123-R1" }] });
    return new Response(null, { status: 403 });
  });
  try {
    const recent = loadRecentRecords(false);
    const result = await searchLiveRecords("123", new AbortController().signal, recent);
    await searchLiveRecords("1234", new AbortController().signal, recent);
    expect(result[0]?.group).toBe("Returns");
    expect(read.mock.calls.filter(([url]) => String(url).includes("/returns?"))).toHaveLength(1);
    expect(read.mock.calls.every(([url]) => /[?&](first|limit)=/.test(String(url)))).toBe(true);
    expect(result.map(item => item.href)).toEqual(["/returns/r1"]);
    expect(read.mock.calls.some(([url]) => /finance|settings-pages/.test(String(url)))).toBe(false);
  } finally {
    read.mockRestore();
  }
});
