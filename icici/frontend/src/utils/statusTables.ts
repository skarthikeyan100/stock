// Turns the console text of scripts/strategy-status.sh (`status`, `status net`) into tables for the admin Status tab. The script stays the one
// definition of both reports; a line this does not recognise is kept as text, so nothing the console says is lost.

export interface PnlRow { name: string; realized: string; unrealized: string; open?: string; closed?: string }

export type StatusBlock =
  | { kind: 'net'; value: string; excludes?: string }
  | { kind: 'pnl'; title: string; rows: PnlRow[]; total?: PnlRow; net?: string }
  | { kind: 'grid'; title: string; header: string[]; rows: string[][]; total?: string }
  | { kind: 'text'; lines: string[] };

const NET = /^(-?[\d,]+\.\d\d)(?:\s+\(EXCLUDES (.*)\))?$/;
const PNL = /^ {2}(.+?)\s+realized\s+(\S+)\s+unrealized\s+(\S+)(?:\s+\(open (-?\d+), closed (-?\d+)\))?$/;
const PNL_NET = /^ {2}NET \(realized \+ unrealized\)\s+(\S+)$/;
const cells = (line: string) => line.trim().split(/\s{2,}/);

export function parseStatus(text: string): StatusBlock[] {
  const lines = text.replace(/\n+$/, '').split('\n');
  const blocks: StatusBlock[] = [];
  const addText = (line: string) => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'text') last.lines.push(line);
    else blocks.push({ kind: 'text', lines: [line] });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const net = NET.exec(line);
    if (net) { blocks.push({ kind: 'net', value: net[1], excludes: net[2] }); continue; }

    const next = lines[i + 1] ?? '';
    const isTitle = !line.startsWith(' ');
    if (isTitle && PNL.test(next)) {
      const block: Extract<StatusBlock, { kind: 'pnl' }> = { kind: 'pnl', title: line, rows: [] };
      for (let m: RegExpExecArray | null; (m = PNL.exec(lines[i + 1] ?? '') ?? PNL_NET.exec(lines[i + 1] ?? '')); i++) {
        if (m.length === 2) { block.net = m[1]; continue; }
        const [, name, realized, unrealized, open, closed] = m;
        const row = { name, realized, unrealized, open, closed };
        if (name === 'TOTAL' && open === undefined) block.total = row;
        else block.rows.push(row);
      }
      blocks.push(block);
      continue;
    }

    // The position table: a header row, then rows of the same number of columns (two or more spaces apart), then TOTAL.
    if (isTitle && /^ {2}broker\s{2,}strategy\s{2,}/.test(next)) {
      const header = cells(next);
      const block: Extract<StatusBlock, { kind: 'grid' }> = { kind: 'grid', title: line, header, rows: [] };
      let j = i + 2;
      for (; j < lines.length && lines[j].startsWith('  '); j++) {
        const row = cells(lines[j]);
        if (row[0] === 'TOTAL') block.total = row[row.length - 1];
        else if (row.length === header.length) block.rows.push(row);
        else break;
      }
      blocks.push(block);
      i = j - 1;
      continue;
    }

    addText(line);
  }
  return blocks;
}
