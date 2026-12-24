import { useEffect, useState } from 'react';
import { Card, Spinner, Badge } from 'react-bootstrap';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../utils/api';
import LevelTable from './LevelTable';

interface LevelStatus {
  level: 'beginner' | 'advanced';
  advancedSince: string | null;
}

// Profile card: the user's level and, for a Beginner, the Beginner / Advanced comparison.
export default function AccountLevelCard() {
  const { user } = useAuth();
  const [status, setStatus] = useState<LevelStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = () => {
    apiFetch('/user/level-status')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
      .then((s: LevelStatus) => { setStatus(s); setLoadFailed(false); })
      .catch(() => setLoadFailed(true));
  };
  useEffect(load, [user?.proficiencyLevel]);

  const advanced = status?.level === 'advanced';

  return (
    <Card className="mb-3">
      <Card.Header className="fw-bold d-flex justify-content-between align-items-center">
        <span>Account level</span>
        {status && <Badge bg={advanced ? 'success' : 'secondary'}>{advanced ? 'Advanced' : 'Beginner'}</Badge>}
      </Card.Header>
      <Card.Body>
        {loadFailed && <p className="text-muted small mb-0">Your level could not be loaded right now.</p>}
        {!status && !loadFailed && <Spinner animation="border" size="sm" />}
        {status && !advanced && (
          <>
            <p className="small">You are a <strong>Beginner</strong>: Flash Trade only, with fixed target and stop-loss. Advanced adds Search &amp; Buy, your own target and stop-loss, and a larger capital. <strong>Advanced is permanent</strong>; you cannot go back.</p>
            <LevelTable highlight="beginner" />
          </>
        )}
        {status && advanced && (
          <>
            <p className="small mb-0">You are <strong>Advanced</strong>{status.advancedSince ? ` since ${new Date(status.advancedSince).toLocaleDateString('en-IN')}` : ''}.</p>
          </>
        )}
      </Card.Body>
    </Card>
  );
}
