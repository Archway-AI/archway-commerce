// A redirect's target goes into a Location header and into a storefront's redirect: no line break, and no scheme but http(s) behind a Liquid tag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { redirectInput } from "./redirects.ts";

const refused = (target: string) => assert.throws(() => redirectInput({ path: "/old", target }), (e) => e instanceof WriteError && e.status === 400, JSON.stringify(target));

test("a target with a line break or another control character is refused", () => {
  for (const target of ["/ok\r\nSet-Cookie: pwn=1", "/ok\nx", "/ok\rx", "https://example.com/\r\nx", "/ok\u0000x", "/products/{{ x }}\r\nSet-Cookie: pwn=1"]) refused(target);
});

test("a target that starts with a Liquid tag may not go on to a scheme other than http(s)", () => {
  for (const target of ["{{''}}javascript:alert(1)", "{% if true %}{% endif %}javascript:alert(1)", "{{ x }}data:text/html,x", "{{''}}JavaScript:alert(1)"]) refused(target);
});

test("Liquid targets, protocol-relative targets and spaces m1/v1 took are still taken", () => {
  for (const target of ["{{ shop.url }}/new", "/products/{{ product.handle }}", "https://{{ shop.domain }}/new", "{{ shop.url }}", "//cdn.example.com/x", "/new page", "/a\\b"]) {
    assert.equal(redirectInput({ path: "/old", target }).target, target);
  }
});

test("templated targets m1/v1 took are still taken: branches, ports and a variable before the port or the scheme", () => {
  for (const target of [
    "{% if shop.locale == 'fr' %}https://fr.example.com{% else %}https://en.example.com{% endif %}",
    "{% if shop.locale == 'fr' %} https://fr.example.com/new {% else %} https://en.example.com/new {% endif %}",
    "{% if staging %}https://staging.example.com:8443/new{% else %}/new{% endif %}",
    "{% assign slug = product.handle %}https://example.com:8080/{{ slug }}",
    "{{ shop.url }}:8443/new", "{{ protocol }}://example.com/new", "{{ shop.url }}/pages/metadata:1",
  ]) assert.equal(redirectInput({ path: "/old", target }).target, target);
});

test("a script scheme in any branch or split by a tag is refused", () => {
  for (const target of ["{% if x %}/ok{% else %}javascript:alert(1){% endif %}", "{{''}}java{{''}}script:alert(1)", "{{''}} vbscript:x"]) refused(target);
});

test("a Liquid string literal is judged by what it renders", () => {
  for (const target of ["{{'java'}}script:alert(1)", "{{ 'java' }}script:alert(1)", "{{'javascript:'}}alert(1)", "{{ 'javascript:alert(1)' }}", '{{ "data:text/html,x" }}',
    "{{ 'java' | append: 'script:' }}alert(1)", "{{ '' }}{{ 'java' }}{{ 'script' }}:alert(1)"]) refused(target);
  for (const target of ["{{ 'https://example.com' }}/new", "{{ '/new' }}", "{{ shop.url | append: '/new' }}", "{% if shop.locale == 'fr' %}/fr{% else %}/en{% endif %}"]) {
    assert.equal(redirectInput({ path: "/old", target }).target, target);
  }
});
