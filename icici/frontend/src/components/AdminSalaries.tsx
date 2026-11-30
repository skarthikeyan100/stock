import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Card, Col, Form, Modal, Row, Spinner, Table } from 'react-bootstrap';
import { AuthUser } from '../context/AuthContext';
import { apiFetch, apiPost, readError } from '../utils/api';
import { DEDUCTION_FIELDS, EARNING_FIELDS, SALARY_FIELDS, SalaryField, SalaryRow, monthLabel, rupees } from '../utils/salary';

type Amounts = Record<SalaryField, string>;
const emptyAmounts = (): Amounts => Object.fromEntries(SALARY_FIELDS.map(([k]) => [k, ''])) as Amounts;
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

// Admin: keep each employee's monthly structure, record a month's salary (prefilled, editable for loss of pay), mark it paid. The slip PDFs are
// made by `npm run salary-slips -- --month=YYYY-MM` on the server.
export default function AdminSalaries({ users, onChanged }: { users: AuthUser[]; onChanged: () => void }) {
  const employees = users.filter((u) => u.role === 'employee');
  const [email, setEmail] = useState('');
  const [month, setMonth] = useState(thisMonth);
  const [amounts, setAmounts] = useState<Amounts>(emptyAmounts);
  const [rows, setRows] = useState<SalaryRow[] | null>(null);
  const [filterMonth, setFilterMonth] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [paying, setPaying] = useState<SalaryRow | null>(null);
  const [paidOn, setPaidOn] = useState(today);
  const [paymentRef, setPaymentRef] = useState('');

  const load = () => {
    apiFetch(`/admin/salaries${filterMonth ? `?month=${filterMonth}` : ''}`)
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res)); return res.json(); })
      .then(setRows)
      .catch((e) => setError(e?.message || 'Could not load the salary records'));
  };
  useEffect(load, [filterMonth]);

  // Choosing an employee fills the boxes with their saved structure.
  const choose = (next: string) => {
    setEmail(next);
    const structure = employees.find((u) => u.email === next)?.salaryStructure;
    setAmounts(structure ? (Object.fromEntries(SALARY_FIELDS.map(([k]) => [k, String(structure[k])])) as Amounts) : emptyAmounts());
  };

  const entered = () => {
    const out: Partial<Record<SalaryField, number>> = {};
    for (const [k, label] of SALARY_FIELDS) {
      const n = Number(amounts[k]);
      if (amounts[k].trim() === '' || !Number.isFinite(n) || n < 0) throw new Error(`Enter ${label} (0 or more)`);
      out[k] = n;
    }
    return out;
  };

  const act = async (done: string, run: () => Promise<Response>) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await run();
      if (!res.ok) throw new Error(await readError(res));
      setNotice(done);
      load();
      return true;
    } catch (e: any) {
      setError(e?.message || 'Something went wrong');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const gross = EARNING_FIELDS.reduce((s, [k]) => s + (Number(amounts[k]) || 0), 0);
  const deducted = DEDUCTION_FIELDS.reduce((s, [k]) => s + (Number(amounts[k]) || 0), 0);

  return (
    <>
      {error && <Alert variant="danger" dismissible onClose={() => setError('')}>{error}</Alert>}
      {notice && <Alert variant="success" dismissible onClose={() => setNotice('')}>{notice}</Alert>}

      <Card className="mb-3">
        <Card.Header className="fw-bold">Record a salary</Card.Header>
        <Card.Body>
          <Row className="g-2 mb-2">
            <Col md={6}>
              <Form.Label className="small mb-1">Employee</Form.Label>
              <Form.Select size="sm" value={email} onChange={(e) => choose(e.target.value)}>
                <option value="">Select employee…</option>
                {employees.map((u) => <option key={u.email} value={u.email}>{u.name} ({u.username})</option>)}
              </Form.Select>
            </Col>
            <Col md={3}>
              <Form.Label className="small mb-1">Month</Form.Label>
              <Form.Control size="sm" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            </Col>
          </Row>
          <Row className="g-2">
            {SALARY_FIELDS.map(([k, label]) => (
              <Col xs={6} md={2} key={k}>
                <Form.Label className="small mb-1">{label} (₹)</Form.Label>
                <Form.Control size="sm" type="number" min="0" value={amounts[k]} onChange={(e) => setAmounts((a) => ({ ...a, [k]: e.target.value }))} />
              </Col>
            ))}
          </Row>
          <div className="small text-muted my-2">Earnings {rupees(gross)} · Deductions {rupees(deducted)} · <strong>Net {rupees(gross - deducted)}</strong></div>
          <div className="d-flex gap-2 flex-wrap">
            <Button size="sm" disabled={busy || !email || !month} onClick={() => act('Salary recorded', async () => apiPost('/admin/salaries', { user: email, month, ...entered() }))}>Record salary for the month</Button>
            <Button size="sm" variant="outline-secondary" disabled={busy || !email} onClick={async () => { if (await act('Monthly structure saved', async () => apiPost(`/users/${encodeURIComponent(email)}/salary-structure`, entered()))) onChanged(); }}>Save as monthly structure</Button>
          </div>
        </Card.Body>
      </Card>

      <Card>
        <Card.Header className="fw-bold d-flex justify-content-between align-items-center gap-2 flex-wrap">
          Salary records
          <div className="d-flex gap-2 align-items-center">
            <Form.Control size="sm" type="month" style={{ width: 180 }} value={filterMonth} onChange={(e) => setFilterMonth(e.target.value)} aria-label="Month filter" />
            {filterMonth && <Button size="sm" variant="link" onClick={() => setFilterMonth('')}>All months</Button>}
          </div>
        </Card.Header>
        <Card.Body className="p-0">
          {!rows ? <div className="text-center py-4"><Spinner animation="border" /></div>
            : rows.length === 0 ? <p className="text-center text-muted py-4 mb-0">No salary records.</p>
            : (
              <Table striped hover responsive className="mb-0 align-middle">
                <thead><tr><th>Employee</th><th>Month</th><th className="text-end">Gross</th><th className="text-end">Deductions</th><th className="text-end">Net</th><th>Status</th><th>Slip</th><th /></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r._id}>
                      <td>{r.name ?? r.user}{r.username && <span className="text-muted small"> {r.username}</span>}</td>
                      <td>{monthLabel(r.month)}</td>
                      <td className="text-end">{rupees(r.gross)}</td>
                      <td className="text-end">{rupees(r.totalDeductions)}</td>
                      <td className="text-end fw-bold">{rupees(r.net)}</td>
                      <td><Badge bg={r.status === 'paid' ? 'success' : 'warning'} text={r.status === 'paid' ? undefined : 'dark'}>{r.status}</Badge>{r.paidOn && <div className="small text-muted">{r.paidOn}{r.paymentRef ? ` · ${r.paymentRef}` : ''}</div>}</td>
                      <td>{r.hasSlip ? <a href={`/users/${encodeURIComponent(r.user)}/salaries/${r._id}/slip`}>Download</a> : <span className="text-muted small">–</span>}</td>
                      <td className="text-end text-nowrap">
                        {r.status === 'pending' && (
                          <>
                            <Button size="sm" variant="success" className="me-1" disabled={busy} onClick={() => { setPaidOn(today()); setPaymentRef(''); setPaying(r); }}>Mark paid</Button>
                            <Button size="sm" variant="outline-danger" disabled={busy} onClick={() => { if (window.confirm(`Delete the ${monthLabel(r.month)} record of ${r.name ?? r.user}?`)) act('Record deleted', () => apiFetch(`/admin/salaries/${r._id}`, { method: 'DELETE' })); }}>Delete</Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          <div className="small text-muted p-2 border-top">Slips are made on the server for paid records: <code>npm run salary-slips -- --month=YYYY-MM</code></div>
        </Card.Body>
      </Card>

      <Modal show={!!paying} onHide={() => setPaying(null)} centered>
        <Modal.Header closeButton><Modal.Title>Mark salary paid</Modal.Title></Modal.Header>
        <Modal.Body>
          {paying && <p>{paying.name ?? paying.user}, {monthLabel(paying.month)}: <strong>{rupees(paying.net)}</strong></p>}
          <Form.Label className="small mb-1">Paid on</Form.Label>
          <Form.Control type="date" className="mb-2" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          <Form.Label className="small mb-1">Payment reference (optional)</Form.Label>
          <Form.Control value={paymentRef} onChange={(e) => setPaymentRef(e.target.value)} />
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setPaying(null)}>Cancel</Button>
          <Button variant="success" disabled={busy || !paidOn} onClick={async () => { if (paying && await act('Marked paid', () => apiPost(`/admin/salaries/${paying._id}/pay`, { paidOn, paymentRef }))) setPaying(null); }}>Mark paid</Button>
        </Modal.Footer>
      </Modal>
    </>
  );
}
