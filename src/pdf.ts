// A4, 10pt Courier. Encode every text operand as hex so content can never introduce PDF operators.
// Keep unsupported glyphs legible as code points instead of silently replacing names or amounts.
const winAnsi = "€\u0000‚ƒ„…†‡ˆ‰Š‹Œ\u0000Ž\u0000\u0000‘’“”•–—˜™š›œ\u0000žŸ";
function encodeLine(line: string) {
  let result = "";
  for (const ch of line.normalize("NFC")) {
    const code = ch.codePointAt(0)!;
    if (code >= 32 && code <= 126 || code >= 160 && code <= 255) result += ch;
    else if (ch === "\t") result += "    ";
    else if (code > 0 && winAnsi.includes(ch)) result += String.fromCharCode(128 + winAnsi.indexOf(ch));
    else result += "[U+" + code.toString(16).toUpperCase().padStart(4, "0") + "]";
  }
  return result;
}

export function textPdf(documents: string[][]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>",
  ];
  const kids: string[] = [];
  for (const document of documents) {
    const lines = document.flatMap(text => text.split(/\r\n?|\n/).flatMap(line => encodeLine(line).match(/.{1,88}/g) ?? [""]));
    for (let i = 0; i < lines.length; i += 56) {
      const body = lines.slice(i, i + 56).map(line => "<" + Buffer.from(line, "latin1").toString("hex") + "> Tj T*").join("\n");
      const stream = "BT /F1 10 Tf 14 TL 34 800 Td\n" + body + "\nET\n";
      const id = objects.length + 1;
      kids.push(id + " 0 R");
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
      );
    }
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(pdf + `xref\n0 ${offsets.length}\n${offsets.join("\n")}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`, "ascii");
}
