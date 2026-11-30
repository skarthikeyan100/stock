import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Modal, Spinner, Table } from 'react-bootstrap';
import { apiFetch, apiPost, readError } from '../utils/api';
import { ReviewRow, lossOfPay, monthLabel, rupees, structureGross } from '../utils/salary';

interface Edit { include: boolean; paidDays: string; bonus: string; lop: string; professionalTax: string; paymentMode: string; paymentRef: string }
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const amount = (raw: string) => (raw.trim() === '' ? 0 : Number(raw));

// Admin reviews a month and releases the salaries: each chosen employee gets a record, marked paid, and a payslip they can view in their profile.
export default function ReleaseSalaries({ show, onHide }: { show: boolean; onHide: () => void }) {
  const [month, setMonth] = useState(thisMonth);
  const [paidOn, setPaidOn] = useState(today);
  const [totalDays, setTotalDays] = useState(30);
  const [rows, setRows] = useState<ReviewRow[] | null>(null);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const latest = useRef(0);

  const load = () => {
    const request = ++latest.current;
    setRows(null);
    if (!month) return;
    apiFetch(`/admin/salaries/release?month=${month}`)
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res)); return res.json(); })
      .then((data: { totalDays: number; rows: ReviewRow[] }) => {
        if (request !== latest.current) return; // a later month was chosen meanwhile
        setTotalDays(data.totalDays);
        setRows(data.rows);
        setEdits(Object.fromEntries(data.rows.map((r) => [r.user, {
          include: !r.released, paidDays: String(r.paidDays), bonus: '', professionalTax: '', paymentMode: 'Bank Transfer', paymentRef: '',
          lop: String(lossOfPay(structureGross(r.structure), r.paidDays, data.totalDays)),
        }])));
      })
      .catch((e) => { if (request === latest.current) setError(e?.message || 'Could not load the month'); });
  };
  useEffect(() => {
    if (!show) return;
    setError(''); setNotice('');
    load();
  }, [show, month]);

  const change = (r: ReviewRow, patch: Partial<Edit>) => setEdits((all) => {
    const next = { ...all[r.user], ...patch };
    // New paid days propose the matching loss of pay; it can still be typed over.
    if (patch.paidDays !== undefined) {
      const days = Number(patch.paidDays);
      if (patch.paidDays.trim() !== '' && days >= 0 && days <= totalDays) next.lop = String(lossOfPay(structureGross(r.structure), days, totalDays));
    }
    return { ...all, [r.user]: next };
  });

  const net = (r: ReviewRow, e: Edit) => structureGross(r.structure) + amount(e.bonus) - amount(e.lop) - amount(e.professionalTax);
  const chosen = (rows ?? []).filter((r) => !r.released && edits[r.user]?.include);
  const total = chosen.reduce((s, r) => s + net(r, edits[r.user]), 0);

  const release = async () => {
    setError(''); setNotice('');
    const body = {
      month, paidOn,
      rows: chosen.map((r) => {
        const e = edits[r.user];
        return { user: r.user, paidDays: e.paidDays.trim() === '' ? undefined : Number(e.paidDays), bonus: amount(e.bonus), otherDeductions: amount(e.lop), professionalTax: amount(e.professionalTax), paymentMode: e.paymentMode, paymentRef: e.paymentRef };
      }),
    };
    if (!window.confirm(`Release ${monthLabel(month)} salary for ${chosen.length} employee(s), net ${rupees(total)}?\n\nIt is recorded as paid on ${paidOn} and cannot be changed here afterwards.`)) return;
    setBusy(true);
    try {
      const res = await apiPost('/admin/salaries/release', body);
      if (!res.ok) throw new Error(await readError(res));
      const out: { released: unknown[]; skipped: Array<{ name: string; reason: string }> } = await res.json();
      setNotice(`Released ${out.released.length} salary slip(s).`);
      if (out.skipped.length) setError(`Not released: ${out.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}`);
      load();
    } catch (e: any) {
      setError(e?.message || 'Could not release the salaries');
    } finally {
      setBusy(false);
    }
  };

  const number = (r: ReviewRow, key: 'paidDays' | 'bonus' | 'lop' | 'professionalTax', label: string, width: number) => (
    <Form.Control size="sm" type="number" min="0" step={key === 'paidDays' ? '0.5' : 'any'} placeholder="0" style={{ width }} aria-label={`${label} of ${r.name}`}
      value={edits[r.user]?.[key] ?? ''} onChange={(e) => change(r, { [key]: e.target.value })} />
  );

  return (
    <Modal show={show} onHide={onHide} size="xl" fullscreen="xl-down" centered>
      <Modal.Header closeButton><Modal.Title>Release salaries</Modal.Title></Modal.Header>
      <Modal.Body>
        <div className="d-flex gap-3 flex-wrap mb-3">
          <Form.Group controlId="release-month">
            <Form.Label className="small mb-1">Salary month</Form.Label>
            <Form.Control size="sm" type="month" max={thisMonth()} value={month} onChange={(e) => setMonth(e.target.value)} />
          </Form.Group>
          <Form.Group controlId="release-paid-on">
            <Form.Label className="small mb-1">Pay date</Form.Label>
            <Form.Control size="sm" type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          </Form.Group>
        </div>
        {error && <Alert variant="danger" dismissible onClose={() => setError('')}>{error}</Alert>}
        {notice && <Alert variant="success" dismissible onClose={() => setNotice('')}>{notice}</Alert>}
        {!rows ? <div className="text-center py-4"><Spinner animation="border" /></div>
          : rows.length === 0 ? <p className="text-center text-muted py-4 mb-0">No enabled employee had joined by this month.</p>
          : (
            <Table size="sm" striped responsive className="mb-0 align-middle">
              <thead>
                <tr><th /><th>Employee</th><th className="text-end">Monthly</th><th>Paid days / {totalDays}</th><th>Bonus (₹)</th><th>Loss of pay (₹)</th><th>Prof. tax (₹)</th><th>Paid by</th><th>Reference</th><th className="text-end">Net</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const e = edits[r.user];
                  const done = r.released;
                  return (
                    <tr key={r.user}>
                      <td><Form.Check aria-label={`Release for ${r.name}`} disabled={!!done} checked={!done && !!e?.include} onChange={(ev) => change(r, { include: ev.target.checked })} /></td>
                      <td>{r.name}<div className="small text-muted">{r.employeeId} · {r.username}</div></td>
                      <td className="text-end">{rupees(structureGross(r.structure))}</td>
                      {done ? (
                        <>
                          <td>{done.paidDays}</td><td>{rupees(done.earnings.bonus)}</td><td>{rupees(done.deductions.otherDeductions)}</td><td>{rupees(done.deductions.professionalTax)}</td>
                          <td>{done.paymentMode}</td><td>{done.paymentRef ?? '–'}</td>
                          <td className="text-end">
                            <strong>{rupees(done.net)}</strong>
                            <div className="small">Released {done.paidOn}{done.hasSlip && <> · <a href={`/users/${encodeURIComponent(r.user)}/salaries/${done._id}/slip`} target="_blank" rel="noreferrer">Slip</a></>}</div>
                          </td>
                        </>
                      ) : (
                        <>
                          <td>{number(r, 'paidDays', 'Paid days', 80)}</td>
                          <td>{number(r, 'bonus', 'Bonus', 100)}</td>
                          <td>{number(r, 'lop', 'Loss of pay', 100)}</td>
                          <td>{number(r, 'professionalTax', 'Professional tax', 90)}</td>
                          <td>
                            <Form.Select size="sm" style={{ width: 140 }} aria-label={`Payment mode of ${r.name}`} value={e?.paymentMode} onChange={(ev) => change(r, { paymentMode: ev.target.value })}>
                              <option>Bank Transfer</option>
                              <option>UPI</option>
                            </Form.Select>
                          </td>
                          <td><Form.Control size="sm" style={{ width: 130 }} aria-label={`Payment reference of ${r.name}`} value={e?.paymentRef ?? ''} onChange={(ev) => change(r, { paymentRef: ev.target.value })} /></td>
                          <td className="text-end fw-bold">{e ? rupees(Math.round(net(r, e) * 100) / 100) : ''}</td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
      </Modal.Body>
      <Modal.Footer>
        <span className="me-auto small text-muted">{chosen.length ? `${chosen.length} selected, net ${rupees(Math.round(total * 100) / 100)}` : 'Nothing selected'}</span>
        <Button variant="secondary" onClick={onHide}>Close</Button>
        <Button disabled={busy || !chosen.length || !paidOn} onClick={release}>{busy ? <Spinner animation="border" size="sm" /> : 'Release'}</Button>
      </Modal.Footer>
    </Modal>
  );
}
