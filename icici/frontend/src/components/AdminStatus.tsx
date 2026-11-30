import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Spinner } from 'react-bootstrap';
import { apiFetch } from '../utils/api';
import LockProfitsButton from './LockProfitsButton';

// The console's `status net` and `status` (GET /admin/status/net, /admin/status): the server returns the console text, shown here as it is,
// in a fixed-width block that scrolls sideways on a narrow screen. Read when the tab is opened and on Refresh; no polling.
const REPORTS = [
  { url: '/admin/status/net', title: 'status net' },
  { url: '/admin/status', title: 'status' },
] as const;

interface Report { text: string; failed: boolean }

async function read(url: string): Promise<Report> {
  try {
    const res = await apiFetch(url);
    const text = await res.text();
    return { text: text || `HTTP ${res.status}`, failed: !res.ok };
  } catch (e) {
    return { text: `Could not reach the server: ${(e as Error).message}`, failed: true };
  }
}

export default function AdminStatus() {
  const [reports, setReports] = useState<Record<string, Report>>({});
  const [loading, setLoading] = useState(false);
  const [readAt, setReadAt] = useState<Date | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    // Each is shown as soon as it answers: `status net` waits for the brokers' books and must not hold back the tables.
    await Promise.all(REPORTS.map(async (r) => {
      const report = await read(r.url);
      setReports((prev) => ({ ...prev, [r.url]: report }));
    }));
    setReadAt(new Date());
    setLoading(false);
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  return (
    <div>
      <LockProfitsButton onDone={() => void refresh()} />
      <div className="d-flex justify-content-between align-items-center mb-2">
        <small className="text-muted">{readAt ? `Read at ${readAt.toLocaleTimeString('en-GB')}` : ''}</small>
        <Button variant="outline-primary" size="sm" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Spinner animation="border" size="sm" /> : 'Refresh'}
        </Button>
      </div>
      {REPORTS.map((r) => {
        const report = reports[r.url];
        return (
          <div key={r.url} className="mb-3">
            <h6 className="text-muted mb-1">{r.title}</h6>
            {!report ? (
              <div className="text-muted small">Reading…</div>
            ) : report.failed ? (
              <Alert variant="warning" className="py-2 mb-0"><pre className="mb-0 small" style={{ overflowX: 'auto' }}>{report.text}</pre></Alert>
            ) : (
              <pre className="border rounded p-2 mb-0 bg-body-tertiary" style={{ overflowX: 'auto', fontSize: '0.75rem' }}>{report.text}</pre>
            )}
          </div>
        );
      })}
    </div>
  );
}
