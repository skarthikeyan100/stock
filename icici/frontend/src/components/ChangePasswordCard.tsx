import { useState, FormEvent } from 'react';
import { Alert, Button, Card, Form, Spinner } from 'react-bootstrap';
import { apiPost, readError } from '../utils/api';

// An employee changes their own password; the server ends their other sessions and keeps this one.
export default function ChangePasswordCard() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(''); setDone(false);
    if (next.length < 8) { setError('The new password needs at least 8 characters'); return; }
    if (next !== again) { setError('The two new passwords are not the same'); return; }
    setBusy(true);
    try {
      const res = await apiPost('/auth/change-password', { currentPassword: current, newPassword: next });
      if (!res.ok) { setError(await readError(res)); return; }
      setCurrent(''); setNext(''); setAgain(''); setDone(true);
    } catch {
      setError('Could not reach the server - try again');
    } finally {
      setBusy(false);
    }
  };

  const field = (id: string, label: string, value: string, set: (v: string) => void, autoComplete: string) => (
    <Form.Group className="mb-2" controlId={id}>
      <Form.Label className="small mb-1">{label}</Form.Label>
      <Form.Control type="password" autoComplete={autoComplete} value={value} onChange={(e) => set(e.target.value)} required />
    </Form.Group>
  );

  return (
    <Card className="mb-3">
      <Card.Header className="fw-bold">Change password</Card.Header>
      <Card.Body>
        <Form onSubmit={submit} style={{ maxWidth: 360 }}>
          {field('current-password', 'Current password', current, setCurrent, 'current-password')}
          {field('new-password', 'New password (at least 8 characters)', next, setNext, 'new-password')}
          {field('new-password-again', 'New password again', again, setAgain, 'new-password')}
          <Button type="submit" size="sm" disabled={busy}>{busy ? <Spinner animation="border" size="sm" /> : 'Change password'}</Button>
        </Form>
        {error && <Alert variant="danger" className="mt-3 mb-0 py-2">{error}</Alert>}
        {done && <Alert variant="success" className="mt-3 mb-0 py-2">Password changed. Other devices have been signed out.</Alert>}
      </Card.Body>
    </Card>
  );
}
