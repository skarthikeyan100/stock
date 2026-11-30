import { useRef, useState } from 'react';
import { Alert, Button, Modal, Spinner } from 'react-bootstrap';
import { apiPost, readError } from '../utils/api';

// The console's "lock profits" (POST /order/lock-profits, admin only): every enabled strategy is disabled in config.yml and every open long of a
// strategy or a listed frontend user is limit-sold at the locked price. Asked to confirm first; the reply is shown as the server reported it.

interface Position {
  user: string; broker: string; tsym: string; quantity: number; limitPrice: number | null;
  filledQuantity: number; restingQuantity: number; status: 'filled' | 'resting' | 'partial' | 'failed'; note?: string;
}
interface Reply {
  disabledStrategies: string[];
  lock: {
    positions: Position[];
    cancelledBuys: { broker: string; tsym: string; orderId: string; error?: string }[];
    totalLockedPnl: number;
    notCovered: { broker: string; tsym: string; quantity: number }[];
    notCoveredErrors: string[];
  };
}

function report({ disabledStrategies, lock }: Reply): string {
  const lines = [
    `Strategies disabled: ${disabledStrategies.join(', ') || 'none (none was enabled)'}`,
    `Total locked P&L: ${lock.totalLockedPnl.toFixed(2)}`,
    '',
    lock.positions.length ? 'Positions' : 'No open position to sell.',
    ...lock.positions.map((p) => `  ${p.status.toUpperCase().padEnd(8)} ${p.broker} ${p.tsym} ${p.user}: qty ${p.quantity}, filled ${p.filledQuantity}, resting ${p.restingQuantity} at ${p.limitPrice ?? '-'}${p.note ? ` (${p.note})` : ''}`),
  ];
  if (lock.cancelledBuys.length) lines.push('', 'Resting buys cancelled', ...lock.cancelledBuys.map((b) => `  ${b.broker} ${b.tsym} ${b.orderId}${b.error ? `: NOT cancelled - ${b.error}` : ''}`));
  if (lock.notCovered.length) lines.push('', 'Open at the broker and NOT sold by this lock', ...lock.notCovered.map((n) => `  ${n.broker} ${n.tsym} qty ${n.quantity}`));
  if (lock.notCoveredErrors.length) lines.push('', 'Could not check for other open positions', ...lock.notCoveredErrors.map((e) => `  ${e}`));
  return lines.join('\n');
}

export default function LockProfitsButton({ onDone }: { onDone: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ text: string; variant: 'success' | 'warning' | 'danger' } | null>(null);
  const sent = useRef(false); // a double click on Confirm lands before `running` is rendered

  const lock = async () => {
    if (sent.current) return;
    sent.current = true;
    setConfirming(false);
    setRunning(true);
    setResult(null);
    try {
      const res = await apiPost('/order/lock-profits');
      if (!res.ok) {
        setResult({ text: `Lock profits failed: ${await readError(res)}\nCheck the open positions at your brokers: part of the lock may have run.`, variant: 'danger' });
      } else {
        const reply = (await res.json()) as Reply;
        const incomplete = reply.lock.positions.some((p) => p.status === 'partial' || p.status === 'failed') || reply.lock.notCovered.length > 0
          || reply.lock.notCoveredErrors.length > 0 || reply.lock.cancelledBuys.some((b) => b.error);
        setResult({ text: report(reply), variant: incomplete ? 'warning' : 'success' });
      }
    } catch (e) {
      setResult({ text: `No answer from the server: ${(e as Error).message}\nThe lock may have run: check the open positions at your brokers.`, variant: 'danger' });
    } finally {
      sent.current = false;
      setRunning(false);
      onDone();
    }
  };

  return (
    <div className="mb-3">
      <Button variant="danger" size="sm" onClick={() => setConfirming(true)} disabled={running}>
        {running ? <><Spinner animation="border" size="sm" /> Locking…</> : 'Lock profits'}
      </Button>
      {result && (
        <Alert variant={result.variant} className="py-2 mt-2 mb-0" dismissible onClose={() => setResult(null)}>
          <pre className="mb-0 small" style={{ overflowX: 'auto' }}>{result.text}</pre>
        </Alert>
      )}
      <Modal show={confirming} onHide={() => setConfirming(false)} centered>
        <Modal.Header closeButton><Modal.Title>Lock profits?</Modal.Title></Modal.Header>
        <Modal.Body>
          <p>This disables <strong>every enabled strategy</strong>, cancels their resting buys and places limit sells for every open position of the
            strategies and the listed frontend users, on all brokers, at the current price.</p>
          <p className="mb-0 text-muted small">A sell is never moved lower, so it may stay unfilled. Other positions at a broker are not sold.</p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline-secondary" onClick={() => setConfirming(false)}>Cancel</Button>
          <Button variant="danger" onClick={() => void lock()}>Lock profits</Button>
        </Modal.Footer>
      </Modal>
    </div>
  );
}
