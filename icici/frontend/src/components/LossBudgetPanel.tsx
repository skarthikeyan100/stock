import { useEffect, useState } from 'react';
import { Card, Form, Button, Alert, Table } from 'react-bootstrap';
import { apiFetch, apiPost, readError } from '../utils/api';

const LEVELS = ['beginner', 'advanced'] as const;
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

// Admin: settings.levelRules.<level>.maxLossPerTradePercent. The platform tightens a manual buy's stop so the loss at the stop stays within
// percent x the user's account capital (real investmentAmount accounts only; strategies and contractors have no such budget).
export default function LossBudgetPanel() {
  const [saved, setSaved] = useState<Record<string, number> | null>(null);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [capital, setCapital] = useState('100000');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await apiFetch('/admin/level-loss-budget');
      if (!res.ok) throw new Error(await readError(res));
      const d = await res.json();
      setSaved(d);
      setVals({ beginner: String(d.beginner), advanced: String(d.advanced) });
    } catch (e: any) { setMsg({ ok: false, text: e?.message ?? 'load failed' }); }
  };
  useEffect(() => { load(); }, []);

  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      const res = await apiPost('/admin/level-loss-budget', { beginner: vals.beginner, advanced: vals.advanced });
      if (!res.ok) throw new Error(await readError(res));
      const d = await res.json();
      setSaved(d);
      setVals({ beginner: String(d.beginner), advanced: String(d.advanced) });
      setMsg({ ok: true, text: 'Saved. Applies to the next buy; no restart needed.' });
    } catch (e: any) { setMsg({ ok: false, text: e?.message ?? 'save failed' }); }
    finally { setBusy(false); }
  };

  const cap = Number(capital);
  const rupees = (pct: string) => { const p = Number(String(pct).replace('%', '')); return cap > 0 && p > 0 ? inr(cap * p / 100) : '—'; };

  return (
    <Card className="mb-3">
      <Card.Header className="fw-bold">Max loss per trade (% of account capital)</Card.Header>
      <Card.Body>
        <p className="text-muted small">
          A manual buy's stop is tightened so the loss at the stop does not exceed this percent of the user's account capital. Real accounts in investment-amount mode only; strategies and contractors have no such budget.
        </p>
        {msg && <Alert variant={msg.ok ? 'success' : 'danger'}>{msg.text}</Alert>}
        <Form.Group className="mb-3" style={{ maxWidth: 260 }}>
          <Form.Label>Account capital (for the example)</Form.Label>
          <Form.Control type="number" min="0" value={capital} onChange={e => setCapital(e.target.value)} />
        </Form.Group>
        <Table size="sm" style={{ maxWidth: 560 }}>
          <thead><tr><th>Level</th><th>Current</th><th>New value (%)</th><th>Budget at that capital</th></tr></thead>
          <tbody>
            {LEVELS.map(lv => (
              <tr key={lv}>
                <td className="text-capitalize">{lv}</td>
                <td>{saved ? `${saved[lv]}% (${rupees(String(saved[lv]))})` : '…'}</td>
                <td><Form.Control size="sm" value={vals[lv] ?? ''} onChange={e => setVals({ ...vals, [lv]: e.target.value })} /></td>
                <td>{rupees(vals[lv] ?? '')}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        <Button onClick={save} disabled={busy || !saved}>Save</Button>
      </Card.Body>
    </Card>
  );
}
