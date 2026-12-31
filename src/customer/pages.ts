// The pages of the sign-in: email, code, and a plain message. Server-rendered, escaped by default, no scripts. They reuse the checkout's
// frame and stylesheet so a shopper sees one family of pages.
import { esc, page, warningIcon } from "../checkout/pages.ts";

const STYLE = `<style>
#main.signin { font-size: .875rem; max-width: 27.5rem; padding-top: 3.5rem; overflow-wrap: anywhere; }
#main.signin h1 { margin: 0 0 1.5rem; font-weight: 600; font-size: 1.5rem; } .signin p { margin: 0 0 1rem; }
.signin label { display: block; font-size: .8125rem; font-weight: 500; margin: 1rem 0 .35rem; }
.signin input[type=email], .signin input[type=text] { width: 100%; min-height: 2.25rem; padding: .4rem .65rem; border: 1px solid var(--muted); border-radius: var(--radius); background: var(--paper); color: var(--ink); font: inherit; }
.signin input.code { letter-spacing: .35em; font-size: 1.4rem; text-align: center; }
.signin .actions { margin-top: .8rem; } .signin .primary { width: 100%; min-height: 2.5rem; } .signin .quiet a { color: inherit; text-decoration: none; } .signin .quiet { text-align: center; margin-top: 1rem; color: var(--muted); font-size: .8125rem; font-weight: 500; }
.signin input[aria-invalid] { border-color: var(--danger); }
.signin .error { margin: .4rem 0; padding: 0; border: 0; }
#main.signin .unavailable h1 { font-weight: 600; }
.signin .unavailable p { margin-bottom: 1.5rem; }
.signin .message strong { font-size: .9375rem; font-weight: 600; }
.signin .message .hint { font-size: .875rem; }
.signin .message svg { width: 40px; height: 40px; background: var(--panel); border-radius: 8px; padding: 12px; }
.signin .message { text-align: center; padding-block: 5rem; }
.signin .message [role="alert"] { margin-top: .75rem; line-height: 1.8; }
</style>`;

type Shell = { shopName?: string | null; storefrontUrl: string; /** `/authentication/<shop id>`: where the forms post. */ base: string };
const frame = (title: string, body: string, shell: Shell) =>
  page(title, `<main id="main" class="narrow signin"><div class="card">${body}</div></main>`, { shopName: shell.shopName, homeUrl: shell.storefrontUrl, shopNavigation: "guest", head: STYLE });
const alert = (message?: string) => (message ? `<p class="error" id="problem" role="alert">${esc(message)}</p>` : "");

export const emailPage = (ctx: string, shell: Shell, opts: { error?: string; email?: string } = {}) => frame("Sign in", `
<h1>Sign in</h1><p>We’ll email you a six-digit code.</p>
<form method="post" action="${esc(shell.base)}/login/email" novalidate>
<input type="hidden" name="ctx" value="${esc(ctx)}">
<label for="email">Email address</label>
<input id="email" name="email"${opts.error ? ' aria-invalid="true" aria-describedby="problem"' : ""} type="email" autocomplete="email" inputmode="email" required autofocus value="${esc(opts.email ?? "")}">
${alert(opts.error)}<div class="actions"><button class="button primary" type="submit">Send me a code</button></div></form>`, shell);

export const codePage = (ctx: string, email: string, shell: Shell, opts: { error?: string; notice?: string; expired?: boolean } = {}) => opts.expired
  ? frame("The code has expired", `<h1 role="alert">The code has expired.</h1>
<a class="button primary" href="${esc(shell.base)}/login/restart?ctx=${encodeURIComponent(ctx)}">Start again</a>`, shell)
  : frame("Check your email", `
<h1>Check your email</h1><p>${opts.notice ? esc(opts.notice) : `If ${esc(email)} can receive mail, the six-digit code will arrive there. It works for 10 minutes.`}${opts.notice ? " The code works for 10 minutes." : ""}</p>
<form method="post" action="${esc(shell.base)}/login/code" novalidate>
<input type="hidden" name="ctx" value="${esc(ctx)}">
<label for="code">Code</label>
<input id="code" class="code" name="code"${opts.error ? ' aria-invalid="true" aria-describedby="problem"' : ""} type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
${alert(opts.error)}<div class="actions"><button class="button primary" type="submit">Sign in</button></div></form>
<p class="quiet"><a href="${esc(shell.base)}/login/restart?ctx=${encodeURIComponent(ctx)}">Start again</a></p>`, shell);

export function messagePage(title: string, message: string, shell: Shell, link?: { href: string; text: string }) {
  const unavailable = title === "Sign-in is unavailable";
  const action = link ?? (unavailable ? { href: shell.storefrontUrl, text: "Back to the shop" } : null);
  return frame(title, `<div class="${unavailable ? "unavailable" : "message"}">
<h1>${esc(title)}</h1><p role="alert">${esc(message)}</p>
${action ? `<p><a class="button" href="${esc(action.href)}">${esc(action.text)}</a></p>` : ""}</div>`, shell);
}

export const invalidSignInPage = (shell: Shell) => frame("Sign in", `
<h1>Sign in</h1><div class="message">${warningIcon}
<p role="alert"><strong>This sign-in link is invalid</strong><br><span class="hint">Open the shop to try again.</span></p>
<a class="button" href="${esc(shell.storefrontUrl)}">Back to the shop</a></div>`, shell);
