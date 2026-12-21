type RichNode = { type: string; [key: string]: unknown };

function isNode(value: unknown): value is RichNode {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function plainParagraph(block: unknown): string | null {
  if (!isNode(block) || block.type !== "paragraph" || Object.keys(block).length !== 2
    || !Array.isArray(block.children) || block.children.length !== 1) return null;
  const text: unknown = block.children[0];
  return isNode(text) && text.type === "text" && Object.keys(text).length === 2 && typeof text.value === "string" ? text.value : null;
}

function paragraph(value: string): RichNode {
  return { type: "paragraph", children: [{ type: "text", value }] };
}

export function SectionRichText({ name, raw, required, onChange }: {
  name: string; raw: string; required: boolean; onChange: (value: string) => void;
}) {
  const root: { type: "root"; children: unknown[] } = raw ? JSON.parse(raw) : { type: "root", children: [] };
  const blocks = root.children;
  const lines = blocks.map(plainParagraph);
  if (lines.every(line => line !== null)) {
    return <label className="cms-field">{name}<textarea rows={4} required={required}
      value={lines.join("\n")}
      onChange={e => onChange(e.target.value ? JSON.stringify({ ...root, children: e.target.value.split("\n").map(paragraph) }) : "")} /></label>;
  }

  const runs: { node: RichNode; text: string; label: string }[] = [];
  function visit(node: unknown, label: string) {
    if (!isNode(node)) return;
    if (node.type === "text" && typeof node.value === "string") {
      runs.push({ node, text: node.value, label: [label, node.bold && "bold", node.italic && "italic"].filter(Boolean).join(" · ") });
      return;
    }
    const context = node.type === "link" && typeof node.url === "string" ? `Link to ${node.url}` : node.type;
    if (Array.isArray(node.children)) node.children.forEach(child => visit(child, label ? `${label} · ${context}` : context));
  }
  blocks.forEach(block => visit(block, ""));
  return <fieldset className="space-y-2"><legend>{name}</legend>
    {runs.map(({ node, text, label }, i) => <label className="cms-field" key={i}>{label}
      <textarea rows={2} aria-label={`${name} · ${label}`} value={text}
        required={required && i === 0 && !runs.some(run => run.text)}
        onChange={e => { node.value = e.target.value; onChange(JSON.stringify(root)); }} /></label>)}
    <button type="button" className="cms-button" onClick={() => onChange(JSON.stringify({ ...root, children: [...blocks, paragraph("")] }))}>Add paragraph</button>
  </fieldset>;
}
