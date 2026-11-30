import { useState, FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Alert, Button, Card, Form, Spinner } from 'react-bootstrap';
import { useAuth } from '../context/AuthContext';
import { useServerReachable } from '../utils/useServerReachable';
import ThemeToggle from '../components/ThemeToggle';

// Employees sign in with the username and password an admin gave them. Analysts use their invitation link; the owner uses /owner-login.
export default function LoginPage() {
  const { loginEmployee, isLoggedIn, isContractor, loading } = useAuth();
  const navigate = useNavigate();
  const serverUp = useServerReachable();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!loading && isLoggedIn) return <Navigate to={isContractor ? '/my' : '/trade'} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      await loginEmployee(username, password);
      navigate('/trade');
    } catch (err: any) {
      setError(err?.message || 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="d-flex flex-column justify-content-center align-items-center min-vh-100 gap-3 px-3">
      <ThemeToggle />
      <Card style={{ width: '100%', maxWidth: 360 }}>
        <Card.Body>
          <h1 className="h5 mb-3">Employee sign in</h1>
          <Form onSubmit={submit}>
            <Form.Group className="mb-2" controlId="username">
              <Form.Label>Username</Form.Label>
              <Form.Control autoComplete="username" autoCapitalize="none" value={username} onChange={(e) => setUsername(e.target.value)} required />
            </Form.Group>
            <Form.Group className="mb-3" controlId="password">
              <Form.Label>Password</Form.Label>
              <Form.Control type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Form.Group>
            <Button type="submit" className="w-100" disabled={busy || !serverUp}>{busy ? <Spinner animation="border" size="sm" /> : 'Sign in'}</Button>
          </Form>
          {!serverUp && <div className="text-muted small mt-2">The server is not reachable.</div>}
          {error && <Alert variant="danger" className="mt-3 mb-0 py-2">{error}</Alert>}
          <div className="text-muted small mt-3">Forgot your password? Ask your administrator to set a new one.</div>
        </Card.Body>
      </Card>
    </div>
  );
}
