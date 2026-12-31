import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FinanceError, NoFinanceAccess } from "../../src/components/finance.tsx";

it("offers a return from denied Finance and keeps failed reads separate", () => {
  const denied = renderToStaticMarkup(NoFinanceAccess());
  expect(denied).toContain("Finance access required");
  expect(denied).toContain('href="/"');
  expect(renderToStaticMarkup(FinanceError({ what: "your finances" }))).not.toContain("Finance access required");
});
