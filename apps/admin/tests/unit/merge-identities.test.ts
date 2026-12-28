import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { MergeIdentities } from "../../src/app/(admin)/customers/merge/merge-client.tsx";

test("the merge confirmation distinguishes customers with the same name", () => {
  const html = renderToStaticMarkup(createElement(MergeIdentities, {
    kept: { id: "1", firstName: "Lee", email: "one@example.test" },
    removed: { id: "2", firstName: "Lee", email: "two@example.test" },
  }));
  expect(html).toMatch(/Keep<\/dt><dd[^>]*>Lee \(one@example.test\)/);
  expect(html).toMatch(/Merge from<\/dt><dd[^>]*>Lee \(two@example.test\)/);
});
