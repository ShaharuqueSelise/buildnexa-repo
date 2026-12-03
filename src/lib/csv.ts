// CSV in, shared by the file viewer and the punch list import.

/**
 * Splits CSV text into rows, keeping quoted commas and line breaks. Semicolon files (German Excel)
 * and tab-separated text (rows pasted from a spreadsheet) work too: the separator is the one the
 * first line uses most.
 */
export function parseCsv(text: string, maxRows: number) {
  const nl = text.search(/\r?\n/);
  const first = nl < 0 ? text.slice(0, 4000) : text.slice(0, nl);
  const count = (re: RegExp) => first.match(re)?.length ?? 0;
  const sep = count(/\t/g) > count(/[;,]/g) ? "\t" : count(/;/g) > count(/,/g) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if ((cell || row.length) && rows.length < maxRows) { row.push(cell); rows.push(row); }
  return rows;
}
