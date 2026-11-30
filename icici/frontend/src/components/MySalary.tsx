import { useEffect, useState } from 'react';
import { Alert, Card, Spinner, Table } from 'react-bootstrap';
import { apiFetch, readError } from '../utils/api';
import { monthLabel, rupees, SalaryRow } from '../utils/salary';

// The employee's released salaries, each with its payslip.
export default function MySalary({ email }: { email: string }) {
  const [rows, setRows] = useState<SalaryRow[] | null>(null);
  const [error, setError] = useState('');
  const base = `/users/${encodeURIComponent(email)}/salaries`;
  useEffect(() => {
    apiFetch(base)
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res)); return res.json(); })
      .then(setRows)
      .catch((e) => setError(e?.message || 'Could not load your salary slips'));
  }, [base]);

  return (
    <Card>
      <Card.Header className="fw-bold">Salary slips</Card.Header>
      <Card.Body className="p-0">
        {error ? <Alert variant="danger" className="m-3">{error}</Alert>
          : !rows ? <div className="text-center py-4"><Spinner animation="border" /></div>
          : rows.length === 0 ? <p className="text-center text-muted py-4 mb-0">No salary has been released yet.</p>
          : (
            <Table striped responsive className="mb-0 align-middle">
              <thead><tr><th>Month</th><th>Paid on</th><th className="text-end">Gross</th><th className="text-end">Deductions</th><th className="text-end">Net</th><th>Salary slip</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id}>
                    <td>{monthLabel(r.month)}<div className="small text-muted">{r.paidDays} / {r.totalDays} days</div></td>
                    <td>{r.paidOn}<div className="small text-muted">{r.paymentMode}{r.paymentRef ? ` · ${r.paymentRef}` : ''}</div></td>
                    <td className="text-end">{rupees(r.gross)}{r.earnings.bonus > 0 && <div className="small text-muted">bonus {rupees(r.earnings.bonus)}</div>}</td>
                    <td className="text-end">{rupees(r.totalDeductions)}</td>
                    <td className="text-end fw-bold">{rupees(r.net)}</td>
                    <td>{r.hasSlip ? <a href={`${base}/${r._id}/slip`} target="_blank" rel="noreferrer">View</a> : <span className="text-muted small">Not ready</span>}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
      </Card.Body>
    </Card>
  );
}
