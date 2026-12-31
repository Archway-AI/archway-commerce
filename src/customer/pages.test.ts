import assert from "node:assert/strict";
import test from "node:test";
import { codePage, emailPage, messagePage } from "./pages.ts";

const shell = { base: "/account", storefrontUrl: "/" };

test("sign-in keeps context and associates each refusal with its field", () => {
  for (const html of [emailPage("a&b", shell, { error: "<retry>" }), codePage("a&b", "a@example.org", shell, { error: "<retry>" })]) {
    assert.ok(html.includes('<a href="/">Shop</a>'));
    assert.match(html, /name="ctx" value="a&amp;b"/);
    assert.match(html, /aria-describedby="problem"[^>]*>\s*<p class="error" id="problem" role="alert">&lt;retry&gt;/);
  }
  const code = codePage("a&b", "a@example.org", shell);
  assert.match(code, /If a@example.org can receive mail/);
  assert.match(code, /\/account\/login\/restart\?ctx=a%26b/);
  assert.match(messagePage("Invalid", "Retry", shell, { href: "/", text: "Back" }), /href="\/">Back/);
});

test("sign-in email identifies the shop and explains single use in both formats", async () => {
  const { renderLoginCode } = await import("./mail.ts");
  const mail = renderLoginCode({ shopName: "<shop>", code: "000012" });
  assert.match(mail.html, /&lt;shop&gt;/);
  assert.match(mail.html, /000<span style="padding-left:.3em">012/);
  for (const body of [mail.html.replace(/<[^>]+>/g, ""), mail.text]) {
    assert.match(body, /000012.*once, for 10 minutes/s);
    assert.match(body, /ignore this email/);
  }
});

test("expired codes keep the restart link but cannot be submitted again", () => {
  const html = codePage("a&b", "a@example.org", shell, { expired: true });
  assert.match(html, /The code has expired.*restart\?ctx=a%26b">Start again<\/a>/s);
  assert.doesNotMatch(html, /<form|<input|six-digit|Get a new code|Check your email/);
  assert.doesNotMatch(html, /works for 10 minutes/);
});
