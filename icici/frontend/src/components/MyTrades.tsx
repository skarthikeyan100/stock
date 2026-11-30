import { useEffect, useRef, useState } from 'react';
import { Card, Alert, Spinner } from 'react-bootstrap';
import DateRangeFilter, { DateRange, resolveDateRange, formatRangeLabel } from './DateRangeFilter';
import TradeTables from './TradeTables';
import { apiFetch, readError } from '../utils/api';

// The trader's own trades with the same Day / Week / Month filter and P&L summary as Admin > Trades.
export default function MyTrades({ email }: { email: string }) {
  const [range, setRange] = useState<DateRange>(() => resolveDateRange('day', '', ''));
  const [open, setOpen] = useState<any[]>([]);
  const [closed, setClosed] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const base = `/users/${encodeURIComponent(email)}/trades`;

  useEffect(() => {
    const id = ++requestId.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ from: range.from, to: range.to });
        const [openRes, closedRes] = await Promise.all([apiFetch(`${base}/open`), apiFetch(`${base}/closed?${qs}`)]);
        if (!openRes.ok) throw new Error(await readError(openRes));
        if (!closedRes.ok) throw new Error(await readError(closedRes));
        const [o, c] = await Promise.all([openRes.json(), closedRes.json()]);
        if (id !== requestId.current) return;
        setOpen(Array.isArray(o) ? o : []);
        setClosed(Array.isArray(c) ? c : []);
      } catch (e: any) {
        if (id !== requestId.current) return;
        setOpen([]); setClosed([]);
        setError(e.message || 'Failed to load trades');
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [base, range.mode, range.from, range.to]);

  const total = closed.reduce((s, t) => s + (t.realizedPnL || 0), 0);

  return (
    <>
      <Card className="mb-3">
        <Card.Body>
          <DateRangeFilter value={range} onChange={setRange} size="sm" modes={['day', 'week', 'month']} />
          <div className="d-flex align-items-center gap-2 mt-2">
            <small className="text-muted">{formatRangeLabel(range)}</small>
            {loading && <Spinner animation="border" size="sm" />}
          </div>
          {error && <Alert variant="danger" dismissible onClose={() => setError(null)} className="mt-2 mb-0">{error}</Alert>}
        </Card.Body>
      </Card>

      <Card className="mb-3">
        <Card.Header className="fw-bold">P&amp;L Summary</Card.Header>
        <Card.Body>
          <div className={`fs-4 fw-bold ${total >= 0 ? 'text-success' : 'text-danger'}`}>{total >= 0 ? '+' : ''}₹{total.toFixed(2)}</div>
        </Card.Body>
      </Card>

      <TradeTables open={open} closed={closed} />
    </>
  );
}
