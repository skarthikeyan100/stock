import { Table } from 'react-bootstrap';
import { parseStatus, type PnlRow, type StatusBlock } from '../utils/statusTables';

// The text of one console report (`status` / `status net`) as tables.
const tone = (v: string) => (/[1-9]/.test(v) ? (v.startsWith('-') ? 'text-danger' : 'text-success') : '');
const num = 'text-end text-nowrap';
// Columns of the position table that hold numbers.
const NUMERIC = new Set(['qty', 'bought', 'ltp', 'resting sell', 'unrealized']);

function PnlCells({ row }: { row: PnlRow }) {
  return (
    <>
      <td className="text-nowrap">{row.name}</td>
      <td className={`${num} ${tone(row.realized)}`}>{row.realized}</td>
      <td className={`${num} ${tone(row.unrealized)}`}>{row.unrealized}</td>
      <td className={num}>{row.open}</td>
      <td className={num}>{row.closed}</td>
    </>
  );
}

function Block({ block }: { block: StatusBlock }) {
  if (block.kind === 'text') {
    return <div className="small text-muted mb-2" style={{ whiteSpace: 'pre-wrap' }}>{block.lines.join('\n')}</div>;
  }
  if (block.kind === 'net') {
    return (
      <Table bordered size="sm" responsive className="small w-auto mb-2">
        <tbody>
          <tr>
            <th>Net P&amp;L (realized + unrealized)</th>
            <td className={`${num} fw-bold ${tone(block.value)}`}>{block.value}</td>
          </tr>
          {block.excludes && (
            <tr>
              <th>Excludes</th>
              <td className="text-warning-emphasis">{block.excludes}</td>
            </tr>
          )}
        </tbody>
      </Table>
    );
  }
  return (
    <div className="mb-3">
      <div className="small fw-semibold mb-1">{block.title}</div>
      <Table bordered hover size="sm" responsive className="small mb-0">
        {block.kind === 'pnl' ? (
          <>
            <thead>
              <tr>
                <th>{block.title === 'BY BROKER' ? 'Broker' : 'Strategy'}</th>
                {['Realized', 'Unrealized', 'Open', 'Closed'].map((h) => <th key={h} className="text-end">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((r) => <tr key={r.name}><PnlCells row={r} /></tr>)}
            </tbody>
            <tfoot className="fw-bold">
              {block.total && <tr><PnlCells row={block.total} /></tr>}
              {block.net !== undefined && (
                <tr>
                  <td>NET (realized + unrealized)</td>
                  <td colSpan={2} className={`${num} ${tone(block.net)}`}>{block.net}</td>
                  <td colSpan={2} />
                </tr>
              )}
            </tfoot>
          </>
        ) : (
          <>
            <thead>
              <tr>{block.header.map((h) => <th key={h} className={`text-nowrap ${NUMERIC.has(h) ? 'text-end' : ''}`}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, k) => (
                    <td key={block.header[k]} className={`${NUMERIC.has(block.header[k]) ? num : 'text-nowrap'} ${block.header[k] === 'unrealized' ? tone(c) : ''}`}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
            {block.total !== undefined && (
              <tfoot className="fw-bold">
                <tr>
                  <td colSpan={block.header.length - 1}>TOTAL</td>
                  <td className={`${num} ${tone(block.total)}`}>{block.total}</td>
                </tr>
              </tfoot>
            )}
          </>
        )}
      </Table>
    </div>
  );
}

export default function StatusReport({ text }: { text: string }) {
  return <>{parseStatus(text).map((b, i) => <Block key={i} block={b} />)}</>;
}
