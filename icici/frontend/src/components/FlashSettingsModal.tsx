import { useState, useEffect } from 'react';
import { Modal, Form, Button, Alert, Spinner } from 'react-bootstrap';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../utils/api';
import { useLevelRules } from './LevelTable';

// Flash Trade sends no size / target / stop of its own: the server sizes it from the user's investment mode and applies the user's
// target / stop-loss points (else the global defaults). This popup edits those three user settings in one place.
export default function FlashSettingsModal({ show, onHide, defaultTarget, defaultStopLoss, livePrices }: {
  show: boolean; onHide: () => void; defaultTarget: number | null; defaultStopLoss: number | null;
  /** The live CE / PE prices on the Flash Trade buttons (none when the server has no live price). */
  livePrices: number[];
}) {
  const { user, refreshUser } = useAuth();
  // A Beginner's mode, target and stop-loss are fixed (the server enforces it too); Advanced users and admins edit them.
  const fixed = user?.role !== 'admin' && user?.proficiencyLevel !== 'advanced';
  const { data: levelRules } = useLevelRules();
  const [mode, setMode] = useState<'lotCount' | 'investmentAmount'>('investmentAmount');
  const [lots, setLots] = useState('1');
  const [target, setTarget] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The per-trade loss limit tightens a wider stop when the order is placed (it never reduces the quantity). It exists only in the capital
  // mode, for an account with capital that is not a contractor; there the quantity is about capital / price, so the widest stop honoured is
  // about that percent of the buy price (the server's rule: src/levelLimits.ts).
  const level = user?.proficiencyLevel === 'advanced' ? 'advanced' : 'beginner';
  const capital = user?.accountCapital ?? user?.investmentAmount ?? 0;
  const percent = user?.role !== 'contractor' && mode === 'investmentAmount' && capital > 0 ? levelRules?.limits[level].perTrade : undefined;
  const price = livePrices.length ? Math.min(...livePrices) : undefined;
  // Floored to the 0.05 tick.
  const maxStop = percent !== undefined && price !== undefined ? Math.floor(price * percent / 100 / 0.05 + 1e-9) * 0.05 : undefined;
  const rupeeLimit = percent !== undefined ? `Rs ${Math.round(capital * percent / 100).toLocaleString('en-IN')}` : '';

  useEffect(() => {
    if (!show) return;
    setMode(user?.investmentMode ?? 'investmentAmount');
    setLots(String(user?.lotsPerTrade ?? 1));
    const t = user?.manualTarget ?? user?.defaultManualTarget ?? defaultTarget;
    setTarget(t != null ? String(t) : '');
    const sl = user?.manualCompleteStop ?? user?.defaultManualCompleteStop ?? defaultStopLoss;
    setStopLoss(sl != null ? String(sl) : '');
    setError(null);
  }, [show, user, defaultTarget, defaultStopLoss]);

  const save = async () => {
    const parse = (v: string): number | null | undefined => {
      if (v.trim() === '') return null; // blank = back to the platform default
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const lotCount = Number(lots);
    const lotCap = user?.lotLimit ?? user?.lotCount;
    if (!Number.isInteger(lotCount) || lotCount < 1 || (lotCap !== undefined && lotCount > lotCap)) { setError(`Number of lots must be a whole number from 1${lotCap !== undefined ? ` to ${lotCap}` : ''}.`); return; }
    if (fixed) {
      setSaving(true); setError(null);
      try {
        const res = await apiFetch(`/users/${encodeURIComponent(user!.email)}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lotsPerTrade: lotCount }) });
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? 'Failed to save');
        await refreshUser();
        onHide();
      } catch (e: any) { setError(e?.message ?? 'Failed to save'); } finally { setSaving(false); }
      return;
    }
    const tp = parse(target);
    const sl = parse(stopLoss);
    if (tp === undefined || sl === undefined) { setError('Target and stop loss must be numbers greater than 0 (or blank to go back to the platform default).'); return; }
    if (sl !== null && maxStop !== undefined && sl > maxStop + 1e-9) {
      setError(`Stop loss of ${sl} points will not be honoured. One trade may lose at most ${percent}% of capital (${rupeeLimit}); buying at the current price of Rs ${price!.toFixed(2)} that is a stop of about ${maxStop.toFixed(2)} points (${percent}% of the buy price). Enter ${maxStop.toFixed(2)} or less.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch(`/users/${encodeURIComponent(user!.email)}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(user?.investmentModeLocked ? {} : { investmentMode: mode }), manualTarget: tp, manualCompleteStop: sl, lotsPerTrade: lotCount }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? 'Failed to save');
      await refreshUser();
      onHide();
    } catch (e: any) {
      setError(e?.message ?? 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal show={show} onHide={onHide} centered>
      <Modal.Header closeButton><Modal.Title>Flash Trade settings</Modal.Title></Modal.Header>
      <Modal.Body>
        <Form.Group className="mb-3">
          <Form.Label className="fw-semibold">How many to buy</Form.Label>
          <Form.Select value={fixed ? 'lotCount' : mode} disabled={fixed || user?.investmentModeLocked === true} onChange={(e) => setMode(e.target.value as 'lotCount' | 'investmentAmount')}>
            <option value="lotCount">A fixed number of lots every time</option>
            <option value="investmentAmount">As many lots as my capital allows</option>
          </Form.Select>
          <Form.Text className="text-muted">{fixed ? 'Beginner accounts buy by lots. Advanced accounts can also size by capital. ' : ''}{user?.investmentModeLocked ? 'Locked by an admin - contact them to change it. ' : ''}Your daily loss limit still applies in both choices.{mode === 'investmentAmount' && user?.role !== 'admin' ? ' In this mode you can place at most 3 trades a day.' : ''}</Form.Text>
        </Form.Group>
        {(fixed || mode === 'lotCount') && (
          <Form.Group className="mb-3">
            <Form.Label className="fw-semibold">Number of lots</Form.Label>
            <Form.Control type="number" min="1" step="1" max={user?.lotLimit ?? user?.lotCount} value={lots} onChange={(e) => setLots(e.target.value)} />
            <Form.Text className="text-muted">Lots bought in each trade (a lot is 65 for NIFTY, 20 for SENSEX).{(user?.lotLimit ?? user?.lotCount) !== undefined ? ` Your admin limits you to ${user?.lotLimit ?? user?.lotCount} lots a day.` : ''}</Form.Text>
          </Form.Group>
        )}
        <Form.Group className="mb-3">
          <Form.Label className="fw-semibold">Target points</Form.Label>
          <Form.Control type="number" min="0" value={target} readOnly={fixed} onChange={(e) => setTarget(e.target.value)}
            placeholder="Target points" />
          <Form.Text className="text-muted">Sell automatically when the price rises by this many points. {fixed ? 'Fixed for Beginner accounts. Advanced accounts can set their own.' : 'Saved for your account.'}</Form.Text>
        </Form.Group>
        <Form.Group>
          <Form.Label className="fw-semibold">Stop loss points</Form.Label>
          <Form.Control type="number" min="0" value={stopLoss} readOnly={fixed} onChange={(e) => setStopLoss(e.target.value)}
            placeholder="Stop loss points" />
          <Form.Text className="text-muted">Sell automatically when the price falls by this many points. {fixed ? 'Fixed for Beginner accounts. Advanced accounts can set their own.' : 'Saved for your account.'}</Form.Text>
          {!fixed && percent !== undefined && <Form.Text className="text-muted d-block">One trade may lose at most {percent}% of your capital ({rupeeLimit}). The quantity is not reduced to meet this: a wider stop is tightened instead, so the widest stop is about {percent}% of the option's buy price{maxStop !== undefined ? ` (about ${maxStop.toFixed(2)} points at the current price of Rs ${price!.toFixed(2)})` : ''}.</Form.Text>}
        </Form.Group>
        {error && <Alert variant="danger" className="mt-3 mb-0 py-2">{error}</Alert>}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onHide} disabled={saving}>Cancel</Button>
        <Button variant="primary" onClick={save} disabled={saving}>{saving ? <Spinner animation="border" size="sm" /> : 'Save'}</Button>
      </Modal.Footer>
    </Modal>
  );
}
