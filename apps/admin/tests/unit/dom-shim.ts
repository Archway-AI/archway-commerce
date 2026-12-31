/** Minimal DOM for React 19 createRoot and createPortal in vitest's node environment. */
export class NodeShim {
  nodeType = 1;
  parentNode: NodeShim | null = null;
  childNodes: NodeShim[] = [];
  ownerDocument: DocShim;
  attrs = new Map<string, string>();
  tagName = "";
  nodeName = "";
  data = "";
  dataset: Record<string, string> = {};
  tabIndex = 0;
  scrollTop = 0;
  style: Record<string, string> = {};
  constructor(doc: DocShim) { this.ownerDocument = doc; }
  closest(tag: string): NodeShim | null {
    return this.tagName.toLowerCase() === tag.toLowerCase() ? this : this.parentNode?.closest(tag) ?? null;
  }
  get firstChild(): NodeShim | null { return this.childNodes[0] ?? null; }
  get lastChild(): NodeShim | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): NodeShim | null {
    const s = this.parentNode?.childNodes ?? [];
    const i = s.indexOf(this);
    return i >= 0 ? s[i + 1] ?? null : null;
  }
  get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.childNodes = []; if (v) this.appendChild(this.ownerDocument.createTextNode(v)); }
  get nodeValue() { return this.data; }
  set nodeValue(v: string) { this.data = v; }
  appendChild(c: NodeShim) { return this.insertBefore(c, null); }
  insertBefore(c: NodeShim, before: NodeShim | null) {
    c.parentNode?.removeChild(c);
    const i = before ? this.childNodes.indexOf(before) : -1;
    if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
    c.parentNode = this;
    return c;
  }
  removeChild(c: NodeShim) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  getClientRects() { return []; }
  focus() {}
  descendants(): NodeShim[] {
    const out: NodeShim[] = [];
    for (const c of this.childNodes) { out.push(c, ...c.descendants()); }
    return out;
  }
}

export class DocShim {
  nodeType = 9;
  documentElement: NodeShim;
  body: NodeShim;
  activeElement: NodeShim | null = null;
  constructor() {
    this.documentElement = this.createElement("html");
    this.documentElement.dataset.dsMode = "light";
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    const el = new NodeShim(this);
    el.tagName = tag.toUpperCase();
    el.nodeName = el.tagName;
    return el;
  }
  createElementNS(_ns: string, tag: string) { return this.createElement(tag); }
  createTextNode(text: string) {
    const el = new NodeShim(this);
    el.nodeType = 3;
    el.nodeName = "#text";
    el.data = String(text);
    return el;
  }
  createComment(text: string) {
    const el = new NodeShim(this);
    el.nodeType = 8;
    el.nodeName = "#comment";
    el.data = String(text);
    return el;
  }
  getElementById() { return null; }
  querySelector() { return null; }
  addEventListener() {}
  removeEventListener() {}
}
