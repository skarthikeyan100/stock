import { useEffect, useState } from 'react';
import { Alert, Button, Form, Modal } from 'react-bootstrap';
import { apiPost, readError } from '../utils/api';
import { SalaryStructure, STRUCTURE_FIELDS, StructureField, rupees, structureGross } from '../utils/salary';

type Entry = Record<StructureField, string>;
const toEntry = (s?: SalaryStructure) => Object.fromEntries(STRUCTURE_FIELDS.map(([k]) => [k, s ? String(s[k]) : ''])) as Entry;

// Admin revises an employee's monthly salary; months already released keep their amounts.
export default function SalaryStructureModal({ employee, onHide, onSaved }: { employee: { email: string; name: string; salaryStructure?: SalaryStructure } | null; onHide: () => void; onSaved: () => void }) {
  const [entry, setEntry] = useState<Entry>(toEntry());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setEntry(toEntry(employee?.salaryStructure)); setError(''); }, [employee?.email]);

  const values = Object.fromEntries(STRUCTURE_FIELDS.map(([k]) => [k, Number(entry[k])])) as SalaryStructure;
  const complete = STRUCTURE_FIELDS.every(([k]) => entry[k].trim() !== '' && values[k] >= 0);
  const save = async () => {
    if (!employee) return;
    setBusy(true); setError('');
    try {
      const res = await apiPost(`/users/${encodeURIComponent(employee.email)}/salary-structure`, values);
      if (!res.ok) throw new Error(await readError(res));
      onSaved(); onHide();
    } catch (e: any) {
      setError(e?.message || 'Could not save the salary');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal show={!!employee} onHide={onHide} centered>
      <Modal.Header closeButton><Modal.Title>Monthly salary</Modal.Title></Modal.Header>
      <Modal.Body>
        <p className="small">{employee?.name}. Used from the next release; released months and the offer letter keep their amounts.</p>
        {STRUCTURE_FIELDS.map(([k, label]) => (
          <Form.Group className="mb-2" key={k} controlId={`structure-${k}`}>
            <Form.Label className="small mb-1">{label} (₹)</Form.Label>
            <Form.Control type="number" min="0" value={entry[k]} onChange={(e) => setEntry((v) => ({ ...v, [k]: e.target.value }))} />
          </Form.Group>
        ))}
        {complete && <div className="small text-muted">Gross {rupees(structureGross(values))} a month</div>}
        {error && <Alert variant="danger" className="mt-3 mb-0 py-2">{error}</Alert>}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onHide}>Cancel</Button>
        <Button disabled={busy || !complete} onClick={save}>Save</Button>
      </Modal.Footer>
    </Modal>
  );
}
