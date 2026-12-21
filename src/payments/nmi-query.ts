import { parseAmount } from "./gateway-wire.ts";

type Element = { name: string; children: Element[]; text: string };
const fail = (): never => { throw new Error("Malformed NMI query"); };

// A single forward scan of the Query API subset. No attributes, DTDs, processing
// instructions or entity resolution. Identifiers and amounts must be literal.
function document(xml: string): Element {
  if (xml.length > 4_194_304 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(xml)) fail();
  const root: Element = { name: "", children: [], text: "" };
  const stack = [root];
  let i = 0, count = 0;
  if (xml.startsWith("<?xml ")) {
    i = xml.indexOf("?>") + 2;
    if (i <= 1 || i > 128 || !/^<\?xml version=["']1\.0["'](?: encoding=["']UTF-8["'])?\s?\?>$/i.test(xml.slice(0, i))) fail();
  }
  while (i < xml.length) {
    const parent = stack[stack.length - 1];
    if (xml[i] !== "<") {
      const end = xml.indexOf("<", i);
      const text = xml.slice(i, end < 0 ? xml.length : end);
      if (text.trim()) {
        if (!parent.name || parent.children.length || text.length > 16384 || /&(?!(?:amp|lt|gt|quot|apos);)/.test(text)) fail();
        parent.text = text;
      }
      i += text.length;
      continue;
    }
    const end = xml.indexOf(">", i);
    if (end < 0 || end - i > 100) fail();
    const tag = xml.slice(i + 1, end);
    i = end + 1;
    if (tag.startsWith("/")) {
      if (!parent.name || parent.name !== tag.slice(1)) fail();
      stack.pop();
      continue;
    }
    const empty = tag.endsWith("/");
    const name = empty ? tag.slice(0, -1).trimEnd() : tag;
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) || stack.length > 12 || ++count > 100000 || parent.text) fail();
    const child = { name, children: [], text: "" };
    parent.children.push(child);
    if (!empty) stack.push(child);
  }
  const node = root.children[0];
  if (stack.length !== 1 || root.children.length !== 1 || node.name !== "nm_response" || node.text) fail();
  return node;
}

function field(node: Element, name: string) {
  const all = node.children.filter(x => x.name === name);
  if (all.length > 1 || all[0]?.children.length) fail();
  return all[0]?.text ?? "";
}

const conditions = new Set(["pending", "pendingsettlement", "complete", "canceled", "failed", "abandoned",
  "unknown", "in_progress", "pendingapproval", "pendingcapture", "pendingreview"]);
const actionTypes = new Set(["sale", "auth", "capture", "void", "refund", "credit", "verify"]);

export function nmiTransactions(xml: string) {
  return document(xml).children.map(t => {
    const id = field(t, "transaction_id");
    const orderId = field(t, "order_id");
    const currency = field(t, "currency");
    const condition = field(t, "condition");
    if (t.name !== "transaction" || !/^\d{1,32}$/.test(id) || !conditions.has(condition) || (orderId && !/^[A-Za-z0-9_-]{1,40}$/.test(orderId)) || !/^[A-Z]{3}$/.test(currency)) fail();
    const nodes = t.children.filter(x => x.name === "action");
    if (!nodes.length) fail();
    const actions = nodes.flatMap(a => {
      const type = field(a, "action_type");
      if (!type) fail();
      if (!actionTypes.has(type)) return [];
      const success = field(a, "success");
      const date = field(a, "date");
      const batch = field(a, "batch_id") || field(t, "batch_id");
      if ((date && !/^\d{14}$/.test(date)) || (batch && !/^\d{1,32}$/.test(batch))) fail();
      if (!["0", "1"].includes(success)) fail();
      return { type, success: success === "1", amount: parseAmount(field(a, "amount"), currency),
        date, batch };
    });
    return { id, orderId, condition, actions };
  });
}
