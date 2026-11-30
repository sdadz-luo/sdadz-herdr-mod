export const FIND_LIMIT = 1000;

export function typedLocation(value) {
  const coordinate = /^(\d+)(?::(\d+))?$/.exec(value.trim());
  return coordinate ? { line: Number(coordinate[1]), column: Number(coordinate[2] ?? 1) } : null;
}

export function sourceRange(text, location, partial) {
  const { line, column = 1, expectedLine, match } = location || {};
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1)
    return { error: "请输入正数的行号和列号，例如 12:3。" };

  let start = 0;
  for (let row = 1; row < line; row++) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) return { error: "行号超出已显示的源码范围。" };
    start = newline + 1;
  }
  const newline = text.indexOf("\n", start);
  const end = newline === -1 ? text.length : newline - Number(text[newline - 1] === "\r");
  const content = text.slice(start, end);
  if (match !== undefined && (typeof match !== "string" || !match || typeof expectedLine !== "string"))
    return { error: "选择匹配项需要其文本和预期的源码行。" };
  if (expectedLine !== undefined && (expectedLine !== content || (partial && newline === -1)))
    return { error: "无法在已显示的源码中验证指定的行。" };

  // Columns count Unicode code points. GPUI ranges count UTF-16 code units.
  let offset = 0, remaining = column - 1;
  for (const character of content) {
    if (!remaining) break;
    offset += character.length;
    remaining--;
  }
  if (remaining) return { error: "列号超出已显示的行范围。" };
  if (match !== undefined && (!content.startsWith(match, offset) || /[\uDC00-\uDFFF]/.test(content.charAt(offset + match.length))))
    return { error: "指定的匹配项已不在该列。" };
  return { range: { start: start + offset, end: start + offset + (match?.length ?? 0) } };
}

export function literalMatches(text, query) {
  const ranges = [];
  if (!query) return { ranges, limited: false };
  let offset = 0;
  while ((offset = text.indexOf(query, offset)) !== -1) {
    if (ranges.length === FIND_LIMIT) return { ranges, limited: true };
    const end = offset + query.length;
    ranges.push({ start: offset, end });
    offset = end;
  }
  return { ranges, limited: false };
}
