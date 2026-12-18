// Contract masters are stored with only the columns the platform reads (smaller files, faster load at every restart).
import fs from 'fs';
import { parse } from 'csv-parse/sync';

// AliceBlue (ANT) JSON rows: the fields AntContractMaster reads.
export const ANT_FIELDS = ['Exch', 'Symbol', 'Token', 'Instrument Type', 'Option Type', 'Strike Price', 'Trading Symbol', 'Trading', 'Expiry Date', 'Lot Size', 'Group Name'];

// ICICI Security Master columns, by header name: what BreezeContractMaster reads. NSE's trading symbol is its "ExchangeCode" column.
export const BREEZE_DERIVATIVE_COLUMNS = ['Token', 'InstrumentName', 'ShortName', 'Series', 'ExpiryDate', 'StrikePrice', 'OptionType', 'LotSize', 'TickSize', 'CompanyName'];
export const BREEZE_CASH_COLUMNS = ['Token', 'ShortName', 'Series', 'CompanyName', 'ExchangeCode'];
export const BREEZE_FILES: Record<string, string[]> = {
    'FONSEScripMaster.txt': BREEZE_DERIVATIVE_COLUMNS,
    'FOBSEScripMaster.txt': BREEZE_DERIVATIVE_COLUMNS,
    'NSEScripMaster.txt': BREEZE_CASH_COLUMNS,
};

// Rows of a Security Master (full or trimmed) as objects of `columns`. A missing column throws: a changed layout must be loud.
export function readBreezeRows(raw: string, columns: string[]): Record<string, string>[] {
    const [header, ...rows]: string[][] = parse(raw, { skip_empty_lines: true, relax_quotes: true, trim: true });
    const at = columns.map((c) => {
        const i = (header ?? []).indexOf(c);
        if (i < 0) throw new Error(`Security Master has no column '${c}'`);
        return i;
    });
    return rows.map((row) => Object.fromEntries(columns.map((c, n) => [c, row[at[n]]])));
}

const quote = (v: string | undefined): string => `"${String(v ?? '').replace(/"/g, '""')}"`;

// Rewrites one Security Master file in place with `columns` only (temp file + rename). Trimming a trimmed file changes nothing.
export function trimBreezeFile(file: string, columns: string[]): void {
    const rows = readBreezeRows(fs.readFileSync(file, 'utf-8'), columns);
    const lines = [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((cells) => cells.map(quote).join(','));
    const tmp = `${file}.trim-${process.pid}`;
    fs.writeFileSync(tmp, lines.join('\n') + '\n');
    fs.renameSync(tmp, file);
}

// CLI, used by scripts/download-all-masters.sh: node dist/util/trimMaster.js <dir holding the extracted Security Master files>
if (require.main === module) {
    const dir = process.argv[2];
    for (const [name, columns] of Object.entries(BREEZE_FILES)) trimBreezeFile(`${dir}/${name}`, columns);
}
