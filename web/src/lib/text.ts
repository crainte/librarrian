/** Split a summary into its parts at "; " and " | ", but not inside brackets, so "(560 skipped)" stays with its sentence. */
export function parts(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    const sep = depth === 0 && ((ch === ";" && text[i + 1] === " ") || (ch === " " && text[i + 1] === "|" && text[i + 2] === " ") || ch === "\n");
    if (sep) {
      out.push(cur);
      cur = "";
      i += ch === ";" ? 1 : ch === " " ? 2 : 0;
    } else cur += ch;
  }
  out.push(cur);
  return out.map((p) => p.trim()).filter(Boolean);
}
