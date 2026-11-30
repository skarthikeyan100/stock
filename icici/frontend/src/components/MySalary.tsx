import { useEffect, useState } from 'react';
import { Alert, Badge, Card, Spinner, Table } from 'react-bootstrap';
import { apiFetch, readError } from '../utils/api';
import { monthLabel, rupees, SalaryRow } from '../utils/salary';

// The employee's own salary records, with the slip of each once it has been generated.
export default function MySalary({ email }: { email: string }) {
  const [rows, setRows] = useState<SalaryRow[] | null>(null);
  const [error, setError] = useState('');
  const base = `/users/${encodeURIComponent(email)}/salaries`;
  useEffect(() => {
    apiFetch(base)
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res)); return res.json(); })
      .then(setRows)
      .catch((e) => setError(e?.message || 'Could not load your salary records'));
  }, [base]);

  return (
    <Card>
      <Card.Header className="fw-bold">Salary</Card.Header>
      <Card.Body className="p-0">
        {error ? <Alert variant="danger" className="m-3">{error}</Alert>
          : !rows ? <div className="text-center py-4"><Spinner animation="border" /></div>
          : rows.length === 0 ? <p className="text-center text-muted py-4 mb-0">No salary records yet.</p>
          : (
            <Table striped responsive className="mb-0 align-middle">
              <thead><tr><th>Month</th><th className="text-end">Earnings</th><th className="text-end">Deductions</th><th className="text-end">Net</th><th>Status</th><th>Slip</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id}>
                    <td>{monthLabel(r.month)}</td>
                    <td className="text-end">{rupees(r.gross)}<div className="small text-muted">Basic {rupees(r.earnings.basic)}, HRA {rupees(r.earnings.hra)}, Other {rupees(r.earnings.otherAllowance)}</div></td>
                    <td className="text-end">{rupees(r.totalDeductions)}<div className="small text-muted">PF {rupees(r.deductions.pf)}, Prof. tax {rupees(r.deductions.professionalTax)}, TDS {rupees(r.deductions.tds)}</div></td>
                    <td className="text-end fw-bold">{rupees(r.net)}</td>
                    <td><Badge bg={r.status === 'paid' ? 'success' : 'warning'} text={r.status === 'paid' ? undefined : 'dark'}>{r.status}</Badge>{r.paidOn && <div className="small text-muted">on {r.paidOn}</div>}</td>
                    <td>{r.hasSlip ? <a href={`${base}/${r._id}/slip`}>Download</a> : <span className="text-muted small">Not ready</span>}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
      </Card.Body>
    </Card>
  );
}
