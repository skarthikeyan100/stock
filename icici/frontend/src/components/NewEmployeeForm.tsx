import { useState, FormEvent } from 'react';
import { Alert, Button, Card, Col, Form, Row, Spinner } from 'react-bootstrap';
import { apiPost, readError } from '../utils/api';
import { DEFAULT_STRUCTURE, STRUCTURE_FIELDS, SalaryStructure, rupees, structureGross } from '../utils/salary';

const empty = () => ({
  username: '', name: '', password: '', designation: 'Computer Operator', dateOfJoining: new Date().toLocaleDateString('en-CA'), managerName: '', level: 'beginner',
  mobile: '', contactEmail: '',
  basic: String(DEFAULT_STRUCTURE.basic), vda: String(DEFAULT_STRUCTURE.vda), internetAllowance: String(DEFAULT_STRUCTURE.internetAllowance),
  lossLimit: '15000', lotLimit: '10',
});
type Field = keyof ReturnType<typeof empty>;

// Admin creates an employee: sign-in details plus everything the offer letter prints. The letter is generated on creation.
export default function NewEmployeeForm({ onCreated }: { onCreated: () => void }) {
  const [v, setV] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const salary = Object.fromEntries(STRUCTURE_FIELDS.map(([k]) => [k, Number(v[k])])) as SalaryStructure;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const { basic: _b, vda: _v, internetAllowance: _i, lossLimit, lotLimit, ...fields } = v;
      const res = await apiPost('/users', { ...fields, salary, lossLimit: Number(lossLimit), lotLimit: Number(lotLimit) });
      if (!res.ok) throw new Error(await readError(res));
      setV(empty());
      onCreated();
    } catch (err: any) {
      setError(err?.message || 'Could not create the employee');
    } finally {
      setBusy(false);
    }
  };

  const field = (name: Field, label: string, opts: { md?: number; type?: string; required?: boolean; hint?: string; placeholder?: string; autoComplete?: string } = {}) => (
    <Col md={opts.md ?? 4} key={name}>
      <Form.Group className="mb-3" controlId={`new-${name}`}>
        <Form.Label>{label}{opts.required !== false && ' *'}</Form.Label>
        <Form.Control type={opts.type ?? 'text'} required={opts.required !== false} placeholder={opts.placeholder} autoComplete={opts.autoComplete ?? 'off'} autoCapitalize={name === 'username' ? 'none' : undefined}
          value={v[name]} onChange={(e) => setV((prev) => ({ ...prev, [name]: name === 'username' ? e.target.value.toLowerCase() : e.target.value }))} />
        {opts.hint && <Form.Text className="text-muted">{opts.hint}</Form.Text>}
      </Form.Group>
    </Col>
  );

  return (
    <Card className="mb-3">
      <Card.Body>
        <h6>Create New Employee</h6>
        {error && <Alert variant="danger" dismissible onClose={() => setError('')}>{error}</Alert>}
        <Form onSubmit={submit}>
          <div className="small text-muted fw-semibold mb-2">Sign-in</div>
          <Row>
            {field('username', 'Username', { placeholder: 'ramesh01', hint: '3 to 32: letters, digits, . _ -' })}
            {field('password', 'Password', { type: 'password', autoComplete: 'new-password', hint: 'At least 6 characters. The employee can change it.' })}
          </Row>
          <div className="small text-muted fw-semibold mb-2">Offer letter</div>
          <Row>
            {field('name', 'Full name', { placeholder: 'As it should appear on the letter' })}
            {field('designation', 'Designation')}
            {field('dateOfJoining', 'Date of joining', { type: 'date' })}
            {field('managerName', 'Manager name', { required: false, hint: 'Blank: reports to the Proprietor' })}
            {field('mobile', 'Mobile', { placeholder: '+91 98765 43210' })}
            {field('contactEmail', 'Email', { type: 'email', required: false, hint: 'Printed on the letter; nothing is emailed' })}
          </Row>
          <div className="small text-muted fw-semibold mb-2">Monthly salary {STRUCTURE_FIELDS.every(([k]) => salary[k] >= 0) && `(gross ${rupees(structureGross(salary))})`}</div>
          <Row>{STRUCTURE_FIELDS.map(([k, label]) => field(k, `${label} (₹)`, { type: 'number' }))}</Row>
          <div className="small text-muted fw-semibold mb-2">Trading limits</div>
          <Row>
            <Col md={4}>
              <Form.Group className="mb-3" controlId="new-level">
                <Form.Label>Level</Form.Label>
                <Form.Select value={v.level} onChange={(e) => setV((prev) => ({ ...prev, level: e.target.value }))}>
                  <option value="beginner">Beginner</option>
                  <option value="advanced">Advanced</option>
                </Form.Select>
                <Form.Text className="text-muted">Only an admin can change it later.</Form.Text>
              </Form.Group>
            </Col>
            {field('lossLimit', 'Loss limit (₹)', { type: 'number' })}
            {field('lotLimit', 'Lot count', { type: 'number' })}
          </Row>
          <Button type="submit" variant="success" disabled={busy}>{busy ? <Spinner animation="border" size="sm" /> : 'Create employee and offer letter'}</Button>
        </Form>
      </Card.Body>
    </Card>
  );
}
