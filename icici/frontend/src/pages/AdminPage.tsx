import { useState, useEffect, useRef, CSSProperties } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Container, Table, Form, Button, Spinner, Tabs, Tab, Card, Row, Col, Alert, OverlayTrigger, Tooltip, Modal, Accordion } from 'react-bootstrap';
import { useAuth, AuthUser } from '../context/AuthContext';
import DateRangeFilter, { DateRange, resolveDateRange, formatRangeLabel } from '../components/DateRangeFilter';
import { apiFetch, apiPost, readError } from '../utils/api';
import TradeTables from '../components/TradeTables';
import { periodEndShown } from '../utils/period';
import ThemeToggle from '../components/ThemeToggle';
import LevelRequestsPanel from '../components/LevelRequestsPanel';
import AdminStatus from '../components/AdminStatus';

interface UserRow extends AuthUser {
  sessionPnL: number;
  hasActiveTrade: boolean;
}

// Config key -> the exact `user` value trades are tagged with, for the
// Strategy Configuration tab's per-strategy Realized/Unrealized P&L badge.
// Derived from `StrategyFactory.STRATEGY_REGISTRY` + config.yml (userId
// defaults to `type` when no explicit `userId:` override exists, which is the
// case for every one of these). `buySellStrategy`/`intermittentStrategy` have
// no config.yml entry at all (legacy/dead UI - see docs/guides/strategies.md) so they get
// no badge. `ruleBasedStrategy` is also left out: its actual runtime userId
// is dynamically derived per indicator group by `expandRuleBasedConfig`
// (e.g. 'Rule-RSI_5_80_20, EMA_5_13'), not the literal class name, so a
// single fixed mapping here would silently show an always-empty P&L.
const STRATEGY_PNL_USER: Record<string, string> = {
  continuousStrategy: 'ContinuousStrategy',
  sentimentStrategy: 'SentimentStrategy',
  rateOfChangeStrategy: 'RateOfChangeStrategy',
  gapStrategy: 'GapStrategy',
  goodMorningStrategy: 'GoodMorningStrategy',
  goodMorningSensexStrategy: 'GoodMorningSensexStrategy',
  supportResistanceStrategy: 'SupportResistanceStrategy',
  targetReachStrategy: 'TargetReachStrategy',
  bulkPcrStrategy: 'BulkPcrStrategy',
  topStockOptionsOpeningGapStrategy: 'TopStockOptionsOpeningGapStrategy',
};

// Today's realized (closed trades, from a Mongo exitTime-bounded query) +
// unrealized (currently-open trades, marked to last trade price and filtered
// to those opened today - open positions have no historical/Mongo concept,
// see /admin/trades/open's comment in server.ts, so "today's unrealized" is
// just "currently open, opened today").
// Calendar day in IST (the trading day), independent of the browser's own zone - UTC would drop trades opened
// 00:00-05:30 IST and disagree with the local-date range the closed-trades query uses.
function istDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function isToday(dateStr: string | undefined): boolean {
  if (!dateStr) return false;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return false;
  return istDay(d) === istDay(new Date());
}

// Paths (and new values) at which `next` differs from `base` - arrays and scalars are leaves. Lets a config save send
// only what the admin actually changed, applied on top of the server's CURRENT config.
function diffPaths(base: any, next: any, prefix: string[] = []): { path: string[]; value: any }[] {
  const isObj = (v: any) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(base) || !isObj(next)) {
    return JSON.stringify(base) === JSON.stringify(next) ? [] : [{ path: prefix, value: next }];
  }
  const out: { path: string[]; value: any }[] = [];
  for (const key of Object.keys(next)) out.push(...diffPaths(base[key], next[key], [...prefix, key]));
  return out;
}
function setIn(target: any, path: string[], value: any) {
  let cur = target;
  for (let i = 0; i < path.length - 1; i++) {
    if (!cur[path[i]] || typeof cur[path[i]] !== 'object') cur[path[i]] = {};
    cur = cur[path[i]];
  }
  cur[path[path.length - 1]] = value;
}

// Pins the Actions column to the right edge of the horizontally-scrollable
// users table so Done/Edit stay reachable without scrolling, regardless of
// how many columns precede it.
const stickyActionsStyle: CSSProperties = {
  position: 'sticky',
  right: 0,
  background: 'var(--bs-body-bg)',
  boxShadow: '-2px 0 4px rgba(0, 0, 0, 0.1)',
};

async function patchVerify(email: string, field: 'email' | 'phone' | 'address' | 'dob' | 'pan', verified: boolean) {
  const res = await apiFetch(`/users/${encodeURIComponent(email)}/verify`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ field, verified }),
  });
  // A refused verify used to look like a no-op: say so.
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    window.alert(`Could not ${verified ? 'verify' : 'unverify'} ${field} for ${email}: ${body?.error ?? `HTTP ${res.status}`}`);
  }
}

interface UserEditRow {
  lossLimit: string; lotLimit: string; role: string; enabled: boolean; useGTT: boolean;
  profitSplitPercent: string; perOrderCap: string; strategyCapital: string; targetPoints: string;
  stopLossPoints: string; accountCapital: string;
  investmentMode: 'lotCount' | 'investmentAmount'; investmentModeLocked: boolean;
  brokers: string[];
}

const USER_BROKER_CHOICES = ['kite', 'ant', 'breeze'] as const;
// The brokers a user's frontend buys go to: the saved list, else just the one `broker` (default kite).
const brokersOfUser = (u: { broker?: string; brokers?: string[] }): string[] => (u.brokers && u.brokers.length > 0 ? u.brokers : [u.broker ?? 'kite']);

// Legacy broker names still present in older config.yml files; mirrors src/util/brokerName.ts.
const LEGACY_BROKER_ALIASES: Record<string, string> = { zerodha: 'kite', aliceblue: 'ant', icici: 'breeze', shoonya: 'prism' };

export default function AdminPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Record<string, UserEditRow>>({});
  const [config, setConfig] = useState<any>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configSuccess, setConfigSuccess] = useState(false);
  const [configSaveError, setConfigSaveError] = useState<string | null>(null);
  const [configSaving, setConfigSaving] = useState(false);
  // The config as last loaded/saved: a save sends only the leaves that differ from it, applied on top of the server's
  // CURRENT config - so a flag a strategy flipped itself since this page loaded (enabled:false after a one-shot entry)
  // is never overwritten with a stale value.
  const configBaseRef = useRef<any>(null);
  const [numDrafts, setNumDrafts] = useState<Record<string, string>>({});
  const [indicatorsJsonError, setIndicatorsJsonError] = useState<string | null>(null);
  const [antConnecting, setAntConnecting] = useState(false);
  const [antResult, setAntResult] = useState<{ success: boolean; message: string } | null>(null);
  const [activeTab, setActiveTab] = useState('users');
  const [showAddUser, setShowAddUser] = useState(false);
  const [newUser, setNewUser] = useState({ email: '', name: '', lossLimit: '15000', lotLimit: '10', role: 'user' });
  const [userError, setUserError] = useState<string | null>(null);

  // Payments tab
  const [payoutUser, setPayoutUser] = useState('');
  const [payoutPeriod, setPayoutPeriod] = useState<DateRange>(() => resolveDateRange('day', '', ''));
  const [computing, setComputing] = useState(false);
  const [computeError, setComputeError] = useState<string | null>(null);
  const [computed, setComputed] = useState<any>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [adminPayouts, setAdminPayouts] = useState<any[]>([]);
  const [payoutsFilter, setPayoutsFilter] = useState('');
  const [payoutsLoading, setPayoutsLoading] = useState(true);

  // Trades tab
  const [strategies, setStrategies] = useState<{ type: string; userId: string; enabled: boolean }[]>([]);
  const [tradeUser, setTradeUser] = useState(() => searchParams.get('tradeUser') || '__all__');
  const [tradeDateRange, setTradeDateRange] = useState<DateRange>(() => {
    const mode = (searchParams.get('tradeMode') as DateRange['mode']) || 'day';
    return resolveDateRange(mode, searchParams.get('tradeFrom') || '', searchParams.get('tradeTo') || '');
  });
  const [openTradesList, setOpenTradesList] = useState<any[]>([]);
  const [closedTradesList, setClosedTradesList] = useState<any[]>([]);
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [tradesLoading, setTradesLoading] = useState(false);
  const [tradesError, setTradesError] = useState<string | null>(null);
  const [pnlSummary, setPnlSummary] = useState<any>(null);

  // Strategy Configuration tab - per-strategy Status modal (fetched on demand
  // when the Status button is clicked, not polled continuously).
  const [strategyStatusModal, setStrategyStatusModal] = useState<{ configKey: string; title: string } | null>(null);
  const [strategyStatusLoading, setStrategyStatusLoading] = useState(false);
  const [strategyStatusData, setStrategyStatusData] = useState<{ realized: number; unrealized: number; openTrades: any[] } | null>(null);

  const openStrategyStatus = async (configKey: string, title: string) => {
    setStrategyStatusModal({ configKey, title });
    setStrategyStatusData(null);
    setStrategyStatusLoading(true);
    try {
      const pnlUser = STRATEGY_PNL_USER[configKey];
      const today = resolveDateRange('day', '', '').from;
      const [closedRes, openRes] = await Promise.all([
        apiFetch(`/admin/trades/closed?user=${encodeURIComponent(pnlUser)}&from=${today}&to=${today}`),
        apiFetch(`/admin/trades/open?user=${encodeURIComponent(pnlUser)}`),
      ]);
      if (!closedRes.ok || !openRes.ok) throw new Error('status fetch failed');
      const [closedData, openData] = await Promise.all([closedRes.json(), openRes.json()]);
      const closedToday = Array.isArray(closedData) ? closedData : [];
      const openToday = (Array.isArray(openData) ? openData : []).filter((t: any) => isToday(t.entryTime || t.openedAt || t.date));
      const realized = closedToday.reduce((s: number, t: any) => s + (t.realizedPnL || 0), 0);
      const unrealized = openToday.reduce((s: number, t: any) => s + ((t.lastTradePrice - t.price) * t.quantity || 0), 0);
      setStrategyStatusData({ realized, unrealized, openTrades: openToday });
    } catch {
      setStrategyStatusData(null);
    } finally {
      setStrategyStatusLoading(false);
    }
  };

  const fetchAdminPayouts = () => {
    setPayoutsLoading(true);
    const qs = payoutsFilter ? `?status=${encodeURIComponent(payoutsFilter)}` : '';
    apiFetch(`/admin/payouts${qs}`)
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
      .then(data => { if (Array.isArray(data)) setAdminPayouts(data); })
      .catch(() => {})
      .finally(() => setPayoutsLoading(false));
  };

  useEffect(() => {
    if (activeTab !== 'payments') return;
    fetchAdminPayouts();
  }, [activeTab, payoutsFilter]);

  useEffect(() => {
    if (activeTab !== 'trades') return;
    apiFetch('/strategies')
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
      .then(data => { if (Array.isArray(data)) setStrategies(data); })
      .catch(() => {});
  }, [activeTab]);

  // Overlapping loads (user/date changes in quick succession): only the newest request may write state.
  const tradesRequestId = useRef(0);
  const loadTrades = async () => {
    const requestId = ++tradesRequestId.current;
    setTradesError(null);
    setTradesLoading(true);
    try {
      const userQs = tradeUser === '__all__' ? '' : `user=${encodeURIComponent(tradeUser)}`;
      const closedQs = new URLSearchParams();
      if (tradeUser !== '__all__') closedQs.set('user', tradeUser);
      if (tradeDateRange.from) closedQs.set('from', tradeDateRange.from);
      if (tradeDateRange.to) closedQs.set('to', tradeDateRange.to);
      const [openRes, closedRes] = await Promise.all([
        apiFetch(`/admin/trades/open${userQs ? `?${userQs}` : ''}`),
        apiFetch(`/admin/trades/closed?${closedQs.toString()}`),
      ]);
      if (!openRes.ok) throw new Error(await readError(openRes));
      if (!closedRes.ok) throw new Error(await readError(closedRes));
      const [openData, closedData] = await Promise.all([openRes.json(), closedRes.json()]);
      if (requestId !== tradesRequestId.current) return; // a newer load superseded this one
      setOpenTradesList(Array.isArray(openData) ? openData : []);
      setClosedTradesList(Array.isArray(closedData) ? closedData : []);
    } catch (e: any) {
      if (requestId !== tradesRequestId.current) return;
      // Don't leave the previous selection's rows on screen next to an error.
      setOpenTradesList([]);
      setClosedTradesList([]);
      setTradesError(e.message || 'Failed to load trades');
    } finally {
      if (requestId === tradesRequestId.current) setTradesLoading(false);
    }
  };


  // Auto-fetch (debounced) on user/date-range change instead of a manual Load
  // click - see docs/archive/analysis/Analysis.md's admin-trade-filtering finding.
  useEffect(() => {
    if (activeTab !== 'trades') return;
    const timer = setTimeout(loadTrades, 300);
    return () => clearTimeout(timer);
  }, [activeTab, tradeUser, tradeDateRange.from, tradeDateRange.to]);

  // "Eligible" P&L (excludes forfeited profit) - only meaningful for a single
  // user, since forfeiture is checked against that user's investmentAmount.
  // Day mode needs no fetch (see the plain-sum banner rendered below).
  useEffect(() => {
    if (activeTab !== 'trades') return;
    if (tradeUser === '__all__' || tradeDateRange.mode === 'day') {
      setPnlSummary(null);
      return;
    }
    const qs = new URLSearchParams({ user: tradeUser, from: tradeDateRange.from, to: tradeDateRange.to });
    if (tradeDateRange.mode === 'month') qs.set('breakdown', 'week');
    setPnlSummary(null); // never show the previous selection's summary under new filters
    let stale = false;
    const timer = setTimeout(() => {
      apiFetch(`/admin/trades/pnl-summary?${qs.toString()}`)
        .then(res => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
        .then(data => { if (!stale && data && typeof data.eligibleTotal === 'number') setPnlSummary(data); })
        .catch(() => { if (!stale) setPnlSummary(null); });
    }, 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [activeTab, tradeUser, tradeDateRange.mode, tradeDateRange.from, tradeDateRange.to]);

  useEffect(() => {
    if (activeTab !== 'trades') return;
    const next = new URLSearchParams(searchParams);
    next.set('tradeUser', tradeUser);
    next.set('tradeMode', tradeDateRange.mode);
    next.set('tradeFrom', tradeDateRange.from);
    next.set('tradeTo', tradeDateRange.to);
    setSearchParams(next, { replace: true });
  }, [activeTab, tradeUser, tradeDateRange]);

  // The preview is computed automatically whenever the user or period changes (no Compute button). A response that arrives
  // after the selection changed again is dropped.
  const computeSeq = useRef(0);
  const computePayout = async () => {
    const seq = ++computeSeq.current;
    setComputeError(null);
    setComputed(null);
    if (!payoutUser || !payoutPeriod.from || !payoutPeriod.to) {
      setComputing(false);
      return;
    }
    setComputing(true);
    try {
      const res = await apiFetch('/admin/payouts/compute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: payoutUser, periodStart: payoutPeriod.from, periodEnd: payoutPeriod.to }),
      });
      const data = await res.json();
      if (seq !== computeSeq.current) return;
      if (!res.ok) throw new Error(data.error || 'Failed to compute payout');
      setComputed(data);
    } catch (e: any) {
      if (seq === computeSeq.current) setComputeError(e.message);
    } finally {
      if (seq === computeSeq.current) setComputing(false);
    }
  };

  useEffect(() => { computePayout(); }, [payoutUser, payoutPeriod.from, payoutPeriod.to]); // eslint-disable-line react-hooks/exhaustive-deps

  const [decisionNote, setDecisionNote] = useState('');
  const decidePayout = async (id: string, status: 'rejected') => {
    if (decidingId) return;
    if (!window.confirm('Reject this payout? This cannot be undone.')) return;
    setDecidingId(id);
    try {
      const res = await apiFetch(`/admin/payouts/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, note: decisionNote }),
      });
      if (!res.ok) throw new Error(await readError(res));
      setDecisionNote('');
    } catch (e: any) {
      setComputeError(e.message || 'Failed to update payout');
    } finally {
      setDecidingId(null);
      fetchAdminPayouts();
    }
  };

  const markInvoiceReceived = async (id: string) => {
    if (decidingId) return;
    setDecidingId(id);
    try {
      const res = await apiPost(`/admin/payouts/${encodeURIComponent(id)}/invoice-received`);
      if (!res.ok) throw new Error(await readError(res));
    } catch (e: any) {
      setComputeError(e.message || 'Failed to mark the invoice received');
    } finally {
      setDecidingId(null);
      fetchAdminPayouts();
    }
  };

  const fetchUsers = () => {
    apiFetch('/users')
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
      .then(data => {
        if (Array.isArray(data)) setUsers(data);
      })
      .catch(err => console.error('Failed to load users:', err))
      .finally(() => setLoading(false));
  };

  // Per-row debounce timers for the Users table's autosave.
  const editAutoSaveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // Per-row save status shown next to the Done button: 'saving' = debounce timer or request pending.
  const [rowSave, setRowSave] = useState<Record<string, { state: 'saving' | 'saved' | 'error'; msg?: string }>>({});
  const rowInflight = useRef<Record<string, number>>({});
  const settleRowSave = (email: string, state: 'saved' | 'error', msg?: string) => {
    rowInflight.current[email] = Math.max(0, (rowInflight.current[email] ?? 1) - 1);
    // A newer change is still waiting or in flight: stay on 'saving' until that one settles.
    if (rowInflight.current[email] > 0 || editAutoSaveTimers.current[email]) return;
    setRowSave(prev => ({ ...prev, [email]: { state, msg } }));
  };


  useEffect(() => {
    fetchUsers();
    if (activeTab !== 'users') return;
    const interval = setInterval(fetchUsers, 5000);
    return () => clearInterval(interval);
  }, [activeTab]);

  const fetchConfig = () => {
    setConfigLoading(true);
    setConfigError(null);
    apiFetch('/config')
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
      .then(data => {
        configBaseRef.current = JSON.parse(JSON.stringify(data));
        setNumDrafts({});
        setConfig(data);
      })
      .catch(err => {
        console.error('Failed to load config:', err);
        setConfigError('Failed to load configuration');
      })
      .finally(() => setConfigLoading(false));
  };

  useEffect(() => {
    fetchConfig();
  }, []);

  // Resolved (actual, in-effect) values for the per-user override fields -
  // what the user gets right now when they have no explicit override.
  const userDefaults = {
    allottedCapital: config?.continuousStrategy?.allottedCapital,
    targetPoints: config?.settings?.targetPoints ?? config?.settings?.targetPriceDiff,
    stopLossPoints: config?.settings?.stopLossPoints ?? config?.settings?.stopLossPriceDiff,
  };

  // Admin "use as another user": the server sets an acting-as cookie; a full page load then starts every context fresh as that user.
  const handleActAs = async (u: UserRow) => {
    if (!window.confirm(`Use the app as ${u.name} (${u.email})?\n\nOrders you place are real orders in their account and are mirrored as usual.`)) return;
    try {
      const res = await apiPost('/admin/act-as', { email: u.email });
      if (!res.ok) throw new Error(await readError(res));
      window.location.assign('/trade');
    } catch (e: any) {
      setUserError(e.message || 'Could not start acting as this user');
    }
  };

  const startEdit = (u: UserRow) => {
    setEditing(prev => ({
      ...prev,
      [u.email]: {
        investmentMode: u.investmentMode ?? 'investmentAmount', investmentModeLocked: u.investmentModeLocked === true,
        brokers: brokersOfUser(u),
        lossLimit: String(u.lossLimit), lotLimit: String(u.lotLimit ?? u.lotCount ?? ''), role: u.role, enabled: u.enabled ?? true, useGTT: u.useGTT ?? true,
        profitSplitPercent: String(u.profitSplitPercent ?? 40), perOrderCap: u.perOrderCap !== undefined ? String(u.perOrderCap) : '',
        // Show the actual value in effect (override, else the resolved
        // default) rather than a blank field with a "default" placeholder.
        strategyCapital: String(u.strategyCapital ?? u.allottedCapital ?? userDefaults.allottedCapital ?? ''),
        targetPoints: String(u.targetPoints ?? userDefaults.targetPoints ?? ''),
        stopLossPoints: String(u.stopLossPoints ?? userDefaults.stopLossPoints ?? ''),
        accountCapital: String(u.accountCapital ?? u.investmentAmount ?? 100000),
      },
    }));
  };

  // Flushes any pending autosave for this row, then locks it back to read-only.
  const cancelEdit = (email: string) => {
    if (editAutoSaveTimers.current[email]) {
      clearTimeout(editAutoSaveTimers.current[email]);
      delete editAutoSaveTimers.current[email];
      saveEdit(email);
    }
    setRowSave(prev => { const next = { ...prev }; delete next[email]; return next; });
    setEditing(prev => {
      const next = { ...prev };
      delete next[email];
      return next;
    });
  };

  // `valsOverride` lets a caller pass an exact snapshot instead of reading
  // `editing[email]` - needed by the autosave debounce, since by the time its
  // timer fires the `editing` state closure it would otherwise read from can
  // be one keystroke stale relative to what was just typed.
  // Saves run strictly one after another: overlapping requests could otherwise land out of order (last write wins).
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const saveEdit = (email: string, valsOverride?: UserEditRow): Promise<void> => {
    const vals = valsOverride ?? editing[email];
    if (!vals) return Promise.resolve();
    rowInflight.current[email] = (rowInflight.current[email] ?? 0) + 1;
    setRowSave(prev => ({ ...prev, [email]: { state: 'saving' } }));
    const run = saveChainRef.current.then(() => doSaveEdit(email, vals));
    saveChainRef.current = run.catch(() => undefined);
    return run;
  };

  // '' / non-numeric => undefined (the field is simply not sent; a half-typed or cleared box must never become 0).
  const numOrUndef = (raw: string): number | undefined => {
    if (raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const doSaveEdit = async (email: string, vals: UserEditRow) => {
    try {
      // An override box left blank, or equal to its resolved default, means "no override": send null so the server
      // clears any stored override (undefined would be dropped and the old override would silently survive).
      const override = (raw: string, resolvedDefault: number | undefined): number | null | undefined => {
        if (raw.trim() === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n)) return undefined; // garbage: leave as is
        return n === resolvedDefault ? null : n;
      };
      const body: Record<string, unknown> = {
        enabled: vals.enabled,
        investmentMode: vals.investmentMode,
        investmentModeLocked: vals.investmentModeLocked,
        useGTT: vals.useGTT,
        lossLimit: numOrUndef(vals.lossLimit),
        lotLimit: numOrUndef(vals.lotLimit),
        profitSplitPercent: numOrUndef(vals.profitSplitPercent),
        accountCapital: numOrUndef(vals.accountCapital),
        perOrderCap: override(vals.perOrderCap, undefined),
        strategyCapital: override(vals.strategyCapital, userDefaults.allottedCapital),
        targetPoints: override(vals.targetPoints, userDefaults.targetPoints),
        stopLossPoints: override(vals.stopLossPoints, userDefaults.stopLossPoints),
      };
      // Sent only when it changed, so an unrelated save never touches (or trips the admin-only rule on) the broker list.
      const before = users.find(u => u.email === email);
      const beforeBrokers = before ? brokersOfUser(before) : [];
      if (vals.brokers.length === 0) throw new Error('Pick at least one broker');
      if (vals.brokers.length !== beforeBrokers.length || vals.brokers.some(b => !beforeBrokers.includes(b))) body.brokers = vals.brokers;
      const res = await apiPost(`/users/${encodeURIComponent(email)}/settings`, body);
      if (!res.ok) throw new Error(await readError(res));
      // Update role if changed
      const currentUser = users.find(u => u.email === email);
      if (currentUser && currentUser.role !== vals.role) {
        if (email === user?.email && vals.role !== 'admin') {
          throw new Error('You cannot remove your own admin role');
        }
        if (!window.confirm(`Change ${email}'s role to ${vals.role}?`)) {
          setEditing(prev => (prev[email] ? { ...prev, [email]: { ...prev[email], role: currentUser.role } } : prev));
        } else {
          const roleRes = await apiFetch(`/users/${encodeURIComponent(email)}/role`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: vals.role }),
          });
          if (!roleRes.ok) throw new Error(await readError(roleRes));
        }
      }
      setUserError(null);
      settleRowSave(email, 'saved');
      fetchUsers();
    } catch (err: any) {
      console.error('Save failed:', err);
      setUserError(`Saving ${email} failed: ${err?.message ?? err}`);
      settleRowSave(email, 'error', String(err?.message ?? err));
      fetchUsers(); // show what the server actually has
    }
  };

  // Updates one field of a row's edit buffer and (re)schedules its debounced
  // autosave - no explicit "Save" click needed. The merged row is captured
  // now and handed to saveEdit directly (see its comment) rather than left
  // for the timer to re-read from state later.
  const updateEditingField = (email: string, patch: Partial<UserEditRow>) => {
    const merged = { ...editing[email], ...patch };
    setEditing(prev => ({ ...prev, [email]: merged }));
    setRowSave(prev => ({ ...prev, [email]: { state: 'saving' } }));
    if (editAutoSaveTimers.current[email]) clearTimeout(editAutoSaveTimers.current[email]);
    editAutoSaveTimers.current[email] = setTimeout(() => {
      delete editAutoSaveTimers.current[email];
      saveEdit(email, merged);
    }, 800);
  };

  const configDirty = config != null && configBaseRef.current != null && diffPaths(configBaseRef.current, config).length > 0;

  const saveConfig = async () => {
    if (configSaving || !config) return;
    setConfigSaveError(null);
    setConfigSuccess(false);
    const changes = diffPaths(configBaseRef.current, config);
    if (changes.length === 0) return;
    setConfigSaving(true);
    try {
      // Merge onto the server's current config, not the snapshot fetched at page load.
      const latestRes = await apiFetch('/config');
      if (!latestRes.ok) throw new Error(await readError(latestRes));
      const merged = await latestRes.json();
      for (const c of changes) setIn(merged, c.path, c.value);
      const res = await apiPost('/config', merged);
      if (!res.ok) throw new Error(await readError(res));
      configBaseRef.current = JSON.parse(JSON.stringify(merged));
      setConfig(merged); // show exactly what is now live (includes anything changed server-side meanwhile)
      setNumDrafts({});
      setConfigSuccess(true);
      setTimeout(() => setConfigSuccess(false), 3000);
    } catch (err: any) {
      console.error('Config save failed:', err);
      // A banner above the form - the form (and the admin's edits) stay put so they can fix and retry.
      setConfigSaveError(err?.message || 'Failed to save configuration');
    } finally {
      setConfigSaving(false);
    }
  };

  const connectAnt = async () => {
    setAntConnecting(true);
    setAntResult(null);
    try {
      const res = await apiPost('/ant/connect');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.details || data.error || 'Failed to connect');
      }
      setAntResult({ success: true, message: 'Connected to ANT streaming.' });
    } catch (err: any) {
      setAntResult({ success: false, message: err.message || 'Failed to connect to ANT streaming' });
    } finally {
      setAntConnecting(false);
    }
  };

  const updateConfigValue = (path: string[], value: any) => {
    setConfig((prev: any) => {
      const updated = JSON.parse(JSON.stringify(prev ?? {}));
      setIn(updated, path, value); // creates any missing intermediate objects instead of throwing mid-render
      return updated;
    });
  };

  const handleAddUser = async () => {
    setUserError(null);
    if (!newUser.email || !newUser.name) {
      setUserError('Email and name are required');
      return;
    }
    try {
      const res = await apiFetch('/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: newUser.email,
          name: newUser.name,
          lossLimit: Number(newUser.lossLimit),
          lotLimit: Number(newUser.lotLimit),
          role: newUser.role,
        }),
      });
      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to create user');
      }
      setNewUser({ email: '', name: '', lossLimit: '15000', lotLimit: '10', role: 'user' });
      setShowAddUser(false);
      fetchUsers();
    } catch (err: any) {
      setUserError(err.message);
    }
  };

  const handleDeleteUser = async (email: string) => {
    if (!confirm(`Are you sure you want to delete user ${email}?`)) return;
    try {
      const res = await apiFetch(`/users/${encodeURIComponent(email)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete user');
      fetchUsers();
    } catch (err) {
      console.error('Delete user error:', err);
      alert('Failed to delete user');
    }
  };

  const handleResetContinuousStrategy = async () => {
    if (!confirm('Reset Continuous Strategy? This clears ALL in-memory leg tracking (open positions become untracked at the app level, though they remain open at the broker) and re-arms new entries from scratch. Only use this if you understand the current open-position state.')) return;
    try {
      const res = await apiPost('/strategies/ContinuousStrategy/reset');
      if (!res.ok) throw new Error('Failed to reset strategy');
    } catch (err) {
      console.error('Reset strategy error:', err);
      alert('Failed to reset strategy');
    }
  };

  const handleResetBulkPcrStrategy = async () => {
    if (!confirm('Reset Bulk PCR Strategy? This clears its persisted per-broker state (including any broker stuck in manual-review/error) and re-arms a fresh entry from scratch. Only use this if you have independently confirmed every broker is actually flat - this does NOT square off any live position, it only clears the app\'s own tracking.')) return;
    try {
      const res = await apiPost('/strategies/BulkPcrStrategy/reset');
      if (!res.ok) throw new Error('Failed to reset strategy');
    } catch (err) {
      console.error('Reset strategy error:', err);
      alert('Failed to reset strategy');
    }
  };

  const handleResetTopStockOptionsOpeningGapStrategy = async () => {
    if (!confirm("Reset Top Stock Options Opening Gap Strategy? This only clears the in-memory phase tracking - it does NOT clear today's already-fired record or re-enable the strategy if it durably disabled itself after entering. If it already traded today, flip Enabled back on above and this will still skip until tomorrow (same-day re-entry is blocked by a separate on-disk marker, not this reset). Only use this if you understand the current state.")) return;
    try {
      const res = await apiPost('/strategies/TopStockOptionsOpeningGapStrategy/reset');
      if (!res.ok) throw new Error('Failed to reset strategy');
    } catch (err) {
      console.error('Reset strategy error:', err);
      alert('Failed to reset strategy');
    }
  };

  if (loading) {
    return (
      <div className="d-flex justify-content-center align-items-center min-vh-100">
        <Spinner animation="border" />
      </div>
    );
  }

  // One-line description + possible-values hint per config field, shown in a
  // hover tooltip next to its label. Keyed by path.join('.') so renderConfigField
  // (and the hand-written Indicators textarea below) can look themselves up -
  // no call site needs to pass this explicitly. A field with no entry here just
  // renders without a tooltip icon (see fieldLabel).
  const FIELD_HELP: Record<string, { description: string; values: string }> = {
    'settings.minPrice': { description: "Skip generating a buy signal when the option's LTP is below this floor.", values: 'Integer, in ₹ (e.g. 20).' },
    'settings.maxPrice': { description: "Skip generating a buy signal when the option's LTP is above this ceiling.", values: 'Integer, in ₹ (e.g. 30000).' },
    'settings.cooldownSeconds': { description: 'Minimum wait after an exit before a new entry can be attempted.', values: 'Integer seconds (e.g. 60).' },
    'settings.maxProfit.kite': { description: 'Global max profit in ₹ for the kite broker, applied to EVERY strategy on it separately (each strategy gets its own cap). When a strategy reaches it, its open positions are sold at the price that locks the cap and it places no new orders for the day. A strategy block\'s own maxProfit overrides it. Absent = off (remove that broker line in config.yml to turn it off).', values: 'Positive number of ₹, e.g. 5000.' },
    'settings.maxProfit.ant': { description: 'Global max profit in ₹ for the ant broker, applied to EVERY strategy on it separately (each strategy gets its own cap). When a strategy reaches it, its open positions are sold at the price that locks the cap and it places no new orders for the day. A strategy block\'s own maxProfit overrides it. Absent = off (remove that broker line in config.yml to turn it off).', values: 'Positive number of ₹, e.g. 5000.' },
    'settings.maxProfit.breeze': { description: 'Global max profit in ₹ for the breeze broker, applied to EVERY strategy on it separately (each strategy gets its own cap). When a strategy reaches it, its open positions are sold at the price that locks the cap and it places no new orders for the day. A strategy block\'s own maxProfit overrides it. Absent = off (remove that broker line in config.yml to turn it off).', values: 'Positive number of ₹, e.g. 5000.' },
    'settings.maxProfit.prism': { description: 'Global max profit in ₹ for the prism broker, applied to EVERY strategy on it separately (each strategy gets its own cap). When a strategy reaches it, its open positions are sold at the price that locks the cap and it places no new orders for the day. A strategy block\'s own maxProfit overrides it. Absent = off (remove that broker line in config.yml to turn it off).', values: 'Positive number of ₹, e.g. 5000.' },
    'settings.mirrorPercentage': { description: 'Share of every frontend user\'s lots that the admin account mirrors with its own real order (same contract, same target/stop-loss, follows the user\'s exits). Whole lots only, rounded down: at 30%, 1-3 lots mirror nothing and 4 lots mirror 1.', values: '0-100 (0 = no mirror), e.g. 100 or 30%.' },
    'settings.trailingDistance': { description: 'Distance the trailing stop trails behind the best price seen since entry.', values: 'Integer points.' },
    'settings.logQuotes': { description: "Persist every incoming option tick to Mongo's OptionQuote collection.", values: 'On/Off — heavy write volume when enabled.' },

    'buySellStrategy.enabled': { description: 'Turn this strategy on/off — disabled strategies never place new entries.', values: 'On/Off.' },
    'buySellStrategy.initialQuantity': { description: 'Lot size of the first entry.', values: 'Integer, must match the instrument lot size.' },
    'buySellStrategy.incrementQuantity': { description: 'Additional quantity added on each averaging step.', values: 'Integer.' },
    'buySellStrategy.averageThreshold': { description: 'Adverse points moved (below last buy price) before averaging into the position.', values: 'Integer points.' },
    'buySellStrategy.targetPrice': { description: 'Profit target, in points above average entry, that closes the position.', values: 'Integer points.' },
    'buySellStrategy.maxIterationCount': { description: 'Maximum number of times this strategy will average into a losing position before giving up.', values: 'Integer, e.g. 3.' },
    'buySellStrategy.right': { description: 'Restrict entries to calls or puts, or leave unset for either.', values: "'CE', 'PE', or 'none'." },
    'buySellStrategy.stopEnabled': { description: 'Enforce a hard stop-loss exit in addition to averaging.', values: 'On/Off.' },
    'buySellStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'continuousStrategy.enabled': { description: 'Turn this strategy on/off. Disabled: no new T1 entries, but already-open legs keep hedging/averaging/exiting normally.', values: 'On/Off.' },
    'continuousStrategy.initialQuantity': { description: 'Lot size of the root T1 entry.', values: 'Integer, must match the instrument lot size.' },
    'continuousStrategy.slDistance': { description: 'Adverse-move step size (premium points) between each hedge/average level (levels 1-4).', values: 'Integer points, e.g. 10.' },
    'continuousStrategy.squareOffDistance': { description: 'Adverse move (premium points) from entry at which the leg is force-sold at market and abandoned for good, regardless of hedging/averaging already in place.', values: 'Integer points, independent of SL Distance. Default 50.' },
    'continuousStrategy.minPremium': { description: 'Lowest option premium a contract must have to be eligible for a T1 entry or hedge spawn.', values: 'Integer, in ₹ premium, default 100.' },
    'continuousStrategy.maxInvestment': { description: 'Total capital (qty × price, across all open legs + pending refills) this strategy may deploy before new orders are permanently blocked for the session.', values: 'Integer, in ₹.' },
    'continuousStrategy.spawnQuantityMode': { description: "Multiplier applied to a leg's current size when spawning an opposite-direction hedge at an adverse level.", values: 'Positive number, e.g. 2 = double. Falls back to 1 if missing/non-numeric/≤0.' },
    'continuousStrategy.maxProfit': { description: 'Cumulative realized+unrealized profit, as a % of Max Investment, at which every open leg is closed and new entries are permanently blocked for the session.', values: 'Percent, e.g. 2. Leave unset to disable.' },
    'continuousStrategy.right': { description: 'Restrict T1 entries to calls or puts, or resolve the direction automatically from PCR.', values: "'CE', 'PE', or 'none' for PCR-based auto-resolve." },
    'continuousStrategy.cooldownSeconds': { description: 'Minimum wait after a T1 entry before another T1 entry can be attempted.', values: 'Integer seconds, default 60.' },
    'continuousStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines (spawn/average/refill messages).", values: 'On/Off.' },

    'sentimentStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'sentimentStrategy.averageThreshold': { description: 'Adverse points moved (below last buy price) before averaging into the position.', values: 'Integer points.' },
    'sentimentStrategy.targetPrice': { description: 'Profit target, in points above average entry, that closes the position.', values: 'Integer points.' },
    'sentimentStrategy.orderQuantity': { description: 'Lot size used for every entry/average.', values: 'Integer, must match the instrument lot size.' },
    'sentimentStrategy.sentiment': { description: 'Fixed market direction this strategy always trades.', values: "'call', 'put', or 'any' to let each entry decide." },
    'sentimentStrategy.loopCount': { description: 'Maximum number of entry cycles per day before this strategy stops for the session.', values: 'Integer, e.g. 3.' },

    'intermittentStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'intermittentStrategy.loopCount': { description: 'Maximum number of entry cycles per day before this strategy stops for the session.', values: 'Integer, e.g. 3.' },
    'intermittentStrategy.targetPrice': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'intermittentStrategy.quantity': { description: 'Lot size used for every entry.', values: 'Integer, must match the instrument lot size.' },
    'intermittentStrategy.threshold': { description: 'Adverse points moved (below last price) that triggers the next buy.', values: 'Integer points.' },
    'intermittentStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'rateOfChangeStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'rateOfChangeStrategy.pointsThreshold': { description: "NIFTY's velocity (points moved over the datapoint window) must reach this magnitude to trigger an entry.", values: 'Integer points, checked as ±value.' },
    'rateOfChangeStrategy.accelerationThreshold': { description: "NIFTY's acceleration (change in velocity) must reach this magnitude to trigger/confirm an entry.", values: 'Integer points, checked as ±value.' },
    'rateOfChangeStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size.' },
    'rateOfChangeStrategy.numberOfDatapointsReceived': { description: 'Number of recent NIFTY ticks used to compute velocity/acceleration.', values: 'Integer count of datapoints, e.g. 50.' },
    'rateOfChangeStrategy.targetPrice': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'rateOfChangeStrategy.stopLossPrice': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'rateOfChangeStrategy.maxHoldTimeMinutes': { description: 'Force-close the position after this much time in the trade regardless of price.', values: 'Integer minutes.' },
    'rateOfChangeStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'gapStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'gapStrategy.pointsThreshold': { description: "Today's opening gap from previous close must reach this magnitude to trigger an entry.", values: 'Integer points, checked as ±value.' },
    'gapStrategy.numberOfDatapointsReceived': { description: 'Number of recent NIFTY ticks required before the gap check is evaluated.', values: 'Integer count of datapoints, e.g. 50.' },
    'gapStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size.' },
    'gapStrategy.targetPrice': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'gapStrategy.stopLossPrice': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'gapStrategy.maxHoldTimeMinutes': { description: 'Force-close the position after this much time in the trade regardless of price.', values: 'Integer minutes.' },
    'gapStrategy.gapReversalThreshold': { description: 'When Gap Reversal Mode is on, a gap larger than this is treated as likely to reverse (fade the gap) instead of continue.', values: 'Integer points.' },
    'gapStrategy.gapReversalMode': { description: 'Fade large gaps (trade against the gap direction) instead of always trading with the gap.', values: 'On/Off.' },
    'gapStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'goodMorningStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'goodMorningStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size.' },
    'goodMorningStrategy.targetPoints': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'goodMorningStrategy.stopLossPoints': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'goodMorningStrategy.previousClose': { description: "Baseline NIFTY close price this strategy compares the snapshot-time price against. Auto-updated after each trade/skip cycle.", values: 'Integer, in NIFTY points.' },
    'goodMorningStrategy.snapshotTime': { description: 'Time of day the strategy records its reference NIFTY price.', values: "'HH:mm' 24h format, e.g. '10:00'." },
    'goodMorningStrategy.confirmTime': { description: 'Time of day the strategy checks whether the move from the snapshot price has held, and enters if so.', values: "'HH:mm' 24h format, e.g. '10:30'." },
    'goodMorningStrategy.minMovementPoints': { description: 'Minimum NIFTY movement between snapshot and confirm time required to enter.', values: 'Integer points.' },
    'goodMorningStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'goodMorningSensexStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'goodMorningSensexStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size.' },
    'goodMorningSensexStrategy.targetPoints': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'goodMorningSensexStrategy.stopLossPoints': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'goodMorningSensexStrategy.previousClose': { description: 'Baseline SENSEX close price this strategy compares the snapshot-time price against. Auto-updated after each trade/skip cycle.', values: 'Integer, in SENSEX points.' },
    'goodMorningSensexStrategy.snapshotTime': { description: 'Time of day the strategy records its reference SENSEX price.', values: "'HH:mm' 24h format, e.g. '09:40'." },
    'goodMorningSensexStrategy.confirmTime': { description: 'Time of day the strategy checks whether the move from the snapshot price has held, and enters if so.', values: "'HH:mm' 24h format, e.g. '09:45'." },
    'goodMorningSensexStrategy.minMovementPoints': { description: 'Minimum SENSEX movement between snapshot and confirm time required to enter.', values: 'Integer points.' },
    'goodMorningSensexStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'supportResistanceStrategy.enabled': { description: 'Turn this strategy on/off. Entries fire off the dynamic support/resistance breach detector (see the srHypothesis section above), not a fixed NIFTY level.', values: 'On/Off.' },
    'supportResistanceStrategy.quantity': { description: 'Lot size of the root entry.', values: 'Integer, must match the instrument lot size.' },
    'supportResistanceStrategy.slDistance': { description: 'Adverse-move step size (premium points) between each hedge/average level.', values: 'Integer points, e.g. 10.' },
    'supportResistanceStrategy.squareOffDistance': { description: 'Adverse move (premium points) from entry at which the leg is force-sold at market and abandoned for good.', values: 'Integer points, independent of SL Distance.' },
    'supportResistanceStrategy.maxLevels': { description: 'Number of stacked hedge/average levels between entry and the hard square-off.', values: 'Integer, e.g. 4.' },
    'supportResistanceStrategy.minPremium': { description: 'Lowest option premium a contract must have to be eligible for an entry or hedge spawn.', values: 'Integer, in ₹ premium.' },
    'supportResistanceStrategy.maxInvestment': { description: 'Total capital (qty × price, across all open legs + pending refills) this strategy may deploy before new orders are permanently blocked for the session.', values: 'Integer, in ₹.' },
    'supportResistanceStrategy.maxProfit': { description: 'Cumulative realized+unrealized profit, as a % of Max Investment, at which every open leg is closed and new entries are permanently blocked for the session.', values: 'Percent, e.g. 2. Leave unset to disable.' },
    'supportResistanceStrategy.spawnQuantityMode': { description: "Multiplier applied to a leg's current size when spawning an opposite-direction hedge at an adverse level.", values: 'Positive number, e.g. 2 = double. Falls back to 1 if missing/non-numeric/≤0.' },
    'supportResistanceStrategy.cooldownSeconds': { description: 'Minimum wait after an entry before another entry can be attempted.', values: 'Integer seconds, default 60.' },
    'supportResistanceStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'targetReachStrategy.enabled': { description: 'Turn this strategy on/off.', values: 'On/Off.' },
    'targetReachStrategy.symbol': { description: 'Underlying index for the specific option contract this strategy watches.', values: "'NIFTY' or 'SENSEX'." },
    'targetReachStrategy.strike': { description: 'Strike price of the exact option contract this strategy watches.', values: 'Integer strike price.' },
    'targetReachStrategy.expiry': { description: 'Expiry date of the exact option contract this strategy watches.', values: "Date string, e.g. '2026-01-01'." },
    'targetReachStrategy.optionType': { description: 'Whether the watched contract is a call or a put.', values: "'CE' or 'PE'." },
    'targetReachStrategy.targetPrice': { description: "Entry trigger: the strategy buys once this contract's own LTP reaches this price.", values: 'Integer, in ₹ premium.' },
    'targetReachStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size.' },
    'targetReachStrategy.targetPoints': { description: 'Profit target, in points above entry, that closes the position (applied after entry, separate from the entry trigger above).', values: 'Integer points.' },
    'targetReachStrategy.stopLossPoints': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'targetReachStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'ruleBasedStrategy.enabled': { description: 'Turn this rule on/off.', values: 'On/Off.' },
    'ruleBasedStrategy.quantity': { description: 'Lot size used for the entry.', values: 'Integer, must match the instrument lot size, e.g. 65 for NIFTY.' },
    'ruleBasedStrategy.target': { description: 'Profit target, in points above entry, that closes the position.', values: 'Integer points.' },
    'ruleBasedStrategy.stopLoss': { description: 'Loss, in points below entry, that force-closes the position.', values: 'Integer points.' },
    'ruleBasedStrategy.maxHoldTimeMinutes': { description: 'Force-close the position after this much time in the trade regardless of price.', values: 'Integer minutes.' },
    'ruleBasedStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },
    'ruleBasedStrategy.indicators': { description: 'Technical indicators this rule evaluates to decide entries — one string per indicator, encoding its parameters.', values: "e.g. 'RSI_5_80_20' (RSI, period 5, overbought 80, oversold 20), 'MACD_12_26_9', 'EMA_5_13', 'Bollinger_20_2', 'ADX_14', 'Stochastic_14_3'. Must be valid JSON array of strings." },

    'bulkPcrStrategy.enabled': { description: 'Turn this one-shot strategy on/off. It durably disables itself (writes enabled: false back to config.yml) after completing one full buy → target → sell cycle.', values: 'On/Off.' },
    'bulkPcrStrategy.brokers': { description: 'Which broker(s) place this block order. Checking more than one places the FULL configured quantity independently on each broker at once (not a split) - e.g. 13975 qty on Kite AND 13975 qty on Breeze. One PCR decision drives all of them; the cycle only self-disables once every checked broker is fully sold.', values: 'One or more of: Kite, Breeze.' },
    'bulkPcrStrategy.quantity': { description: 'Total quantity bought in one go, on each selected broker; split into exchange-compliant chunks automatically (NIFTY freeze quantity is 1755).', values: 'Integer, must be a multiple of the instrument lot size. Default 13975 (215 lots × 65).' },
    'bulkPcrStrategy.targetPoints': { description: 'Profit target, in points above entry average, that triggers the exit. There is no stop-loss — the position holds indefinitely until this is hit.', values: 'Integer points.' },
    'bulkPcrStrategy.right': { description: 'Fixed entry direction, or auto-resolve from PCR (put/call OI ratio) when left as none.', values: "'call', 'put', or 'none' for PCR-based auto-resolve." },
    'bulkPcrStrategy.maxInvestment': { description: 'Capital cap in ₹ PER BROKER: every broker checked above gets this amount (with 2 brokers checked the combined exposure is twice this figure).', values: 'Integer, in ₹.' },
    'bulkPcrStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },

    'topStockOptionsOpeningGapStrategy.enabled': { description: 'Turn this one-shot strategy on/off. It durably disables itself (writes enabled: false back to config.yml) once at least one leg actually enters on a trading day - flip back on manually to arm another run.', values: 'On/Off.' },
    'topStockOptionsOpeningGapStrategy.rankStart': { description: "Rank (by |gap %|, 1 = biggest gap) of the first stock in the window of gap-screener candidates this strategy trades.", values: 'Integer ≥ 1, e.g. 3 to skip the 2 biggest gappers.' },
    'topStockOptionsOpeningGapStrategy.rankCount': { description: 'How many consecutively-ranked stocks (starting at Rank Start) this strategy enters a leg for.', values: 'Integer ≥ 1, e.g. 5.' },
    'topStockOptionsOpeningGapStrategy.lots': { description: 'Lot multiplier applied to each leg\'s own instrument lot size.', values: 'Integer, e.g. 1.' },
    'topStockOptionsOpeningGapStrategy.logEnabled': { description: "Write this strategy's own decision/trade log lines.", values: 'On/Off.' },
  };

  // Adds a hover ⓘ icon next to a field's label showing its FIELD_HELP entry
  // (description + possible values), looked up by the field's own config path -
  // so renderConfigField's call sites never need to pass this explicitly. Falls
  // back to the plain label when no entry exists (safe for any field not yet
  // covered above).
  const fieldLabel = (label: string, path: string[]): React.ReactNode => {
    const help = FIELD_HELP[path.join('.')];
    if (!help) return label;
    return (
      <OverlayTrigger placement="top" overlay={<Tooltip>{help.description} Possible values: {help.values}</Tooltip>}>
        <span style={{ cursor: 'help', borderBottom: '1px dotted var(--bs-secondary-color)' }}>
          {label} <span style={{ color: 'var(--bs-secondary-color)' }}>&#9432;</span>
        </span>
      </OverlayTrigger>
    );
  };

  const renderConfigField = (label: string, path: string[], value: any, type: 'number' | 'boolean' | 'text' | 'select' = 'number', options?: string[]) => {
    if (type === 'boolean') {
      return (
        <Form.Check
          type="switch"
          label={fieldLabel(label, path)}
          checked={!!value}
          onChange={e => updateConfigValue(path, e.target.checked)}
        />
      );
    }
    if (type === 'select') {
      return (
        <Form.Group className="mb-3">
          <Form.Label>{fieldLabel(label, path)}</Form.Label>
          <Form.Select value={value ?? ''} onChange={e => updateConfigValue(path, e.target.value)}>
            {(options || []).map(opt => <option key={opt} value={opt}>{opt}</option>)}
          </Form.Select>
        </Form.Group>
      );
    }
    const draftKey = path.join('.');
    if (type === 'number') {
      // Keep what is being typed as text: a cleared box or half-typed number must not be stored as 0/NaN. A valid
      // number is committed to the form state; an invalid one reverts on blur.
      const shown = draftKey in numDrafts ? numDrafts[draftKey] : (value ?? '');
      return (
        <Form.Group className="mb-3">
          <Form.Label>{fieldLabel(label, path)}</Form.Label>
          <Form.Control
            type="number"
            value={shown}
            onChange={e => {
              const raw = e.target.value;
              setNumDrafts(prev => ({ ...prev, [draftKey]: raw }));
              if (raw.trim() !== '' && Number.isFinite(Number(raw))) updateConfigValue(path, Number(raw));
            }}
            onBlur={() => setNumDrafts(prev => {
              const next = { ...prev };
              delete next[draftKey];
              return next;
            })}
          />
        </Form.Group>
      );
    }
    return (
      <Form.Group className="mb-3">
        <Form.Label>{fieldLabel(label, path)}</Form.Label>
        <Form.Control
          type={type}
          value={value ?? ''}
          onChange={e => updateConfigValue(path, e.target.value)}
        />
      </Form.Group>
    );
  };

  // Shared table renderers for open/closed trades - used by both the Trades

  return (
    <div className="min-vh-100 bg-body-tertiary">
      <div className="bg-dark bg-opacity-10 border-bottom">
        <Container className="py-2 d-flex justify-content-between align-items-center">
          <span className="fw-bold">Admin Dashboard</span>
          <div className="d-flex align-items-center gap-3">
            <ThemeToggle />
            <Button variant="outline-secondary" size="sm" onClick={() => navigate('/trade')}>← Trading</Button>
            <span className="text-muted small">{user?.email}</span>
          </div>
        </Container>
      </div>

      <Container className="py-4">
        <Tabs activeKey={activeTab} onSelect={(k) => setActiveTab(k || 'users')} className="mb-3">
          <Tab eventKey="users" title="User Management">
            <div className="d-flex justify-content-between align-items-center mb-3">
              <h5 className="mb-0">Users</h5>
              <Button variant="primary" size="sm" onClick={() => setShowAddUser(!showAddUser)}>
                {showAddUser ? 'Cancel' : 'Add User'}
              </Button>
            </div>

            {!showAddUser && userError && <Alert variant="danger" dismissible onClose={() => setUserError(null)}>{userError}</Alert>}

            {showAddUser && (
              <Card className="mb-3">
                <Card.Body>
                  <h6>Create New User</h6>
                  {userError && <Alert variant="danger" dismissible onClose={() => setUserError(null)}>{userError}</Alert>}
                  <Row>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Email *</Form.Label>
                        <Form.Control
                          type="email"
                          placeholder="user@example.com"
                          value={newUser.email}
                          onChange={e => setNewUser(prev => ({ ...prev, email: e.target.value }))}
                        />
                      </Form.Group>
                    </Col>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Name *</Form.Label>
                        <Form.Control
                          type="text"
                          placeholder="Full Name"
                          value={newUser.name}
                          onChange={e => setNewUser(prev => ({ ...prev, name: e.target.value }))}
                        />
                      </Form.Group>
                    </Col>
                    <Col md={4}>
                      <Form.Group className="mb-3">
                        <Form.Label>Loss Limit (₹)</Form.Label>
                        <Form.Control
                          type="number"
                          value={newUser.lossLimit}
                          onChange={e => setNewUser(prev => ({ ...prev, lossLimit: e.target.value }))}
                        />
                      </Form.Group>
                    </Col>
                    <Col md={4}>
                      <Form.Group className="mb-3">
                        <Form.Label>Lot Count</Form.Label>
                        <Form.Control
                          type="number"
                          value={newUser.lotLimit}
                          onChange={e => setNewUser(prev => ({ ...prev, lotLimit: e.target.value }))}
                        />
                      </Form.Group>
                    </Col>
                    <Col md={4}>
                      <Form.Group className="mb-3">
                        <Form.Label>Role</Form.Label>
                        <Form.Select
                          value={newUser.role}
                          onChange={e => setNewUser(prev => ({ ...prev, role: e.target.value }))}
                        >
                          <option value="user">User</option>
                          <option value="admin">Admin</option>
                        </Form.Select>
                      </Form.Group>
                    </Col>
                  </Row>
                  <Button variant="success" onClick={handleAddUser}>Create User</Button>
                </Card.Body>
              </Card>
            )}

            <Table striped bordered hover responsive>
              <thead>
                <tr>
                  <th>User</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Loss Limit</th>
                  <th>Lot Count</th>
                  <th>Investment Mode</th>
                  <th>Investment Amount</th>
                  <th>Profit Split %</th>
                  <th>Per-Order Cap</th>
                  <th>Allotted Capital</th>
                  <th>Target Pts</th>
                  <th>Stop-Loss Pts</th>
                  <th>Use GTT</th>
                  <th>Brokers</th>
                  <th>Session P&amp;L</th>
                  <th>Active</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>KYC</th>
                  <th style={stickyActionsStyle}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => {
                  const isEditing = !!editing[u.email];
                  const pnlColor = u.sessionPnL >= 0 ? 'text-success' : 'text-danger';
                  return (
                    <tr key={u.email}>
                      <td>
                        <div className="d-flex align-items-center gap-2">
                          {u.picture && <img src={u.picture} alt="" width={28} height={28} className="rounded-circle" />}
                          <span>{u.name}</span>
                        </div>
                      </td>
                      <td>{u.email}</td>
                      <td>
                        {isEditing ? (
                          <Form.Select
                            size="sm"
                            value={editing[u.email].role}
                            onChange={e => updateEditingField(u.email, { role: e.target.value })}
                            style={{ width: 100 }}
                          >
                            <option value="user">User</option>
                            <option value="admin">Admin</option>
                          </Form.Select>
                        ) : (
                          <span className={`badge ${u.role === 'admin' ? 'bg-danger' : 'bg-secondary'}`}>
                            {u.role}
                          </span>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Check
                            type="switch"
                            id={`enabled-${u.email}`}
                            label={editing[u.email].enabled ? 'Enabled' : 'Disabled'}
                            checked={editing[u.email].enabled}
                            onChange={e => updateEditingField(u.email, { enabled: e.target.checked })}
                          />
                        ) : (
                          <span className={`badge ${(u.enabled ?? true) ? 'bg-success' : 'bg-danger'}`}>
                            {(u.enabled ?? true) ? 'Enabled' : 'Disabled'}
                          </span>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].lossLimit}
                            onChange={e => updateEditingField(u.email, { lossLimit: e.target.value })}
                            style={{ width: 100 }}
                          />
                        ) : (
                          <>&#8377;{u.lossLimit.toLocaleString()}</>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].lotLimit}
                            onChange={e => updateEditingField(u.email, { lotLimit: e.target.value })}
                            style={{ width: 80 }}
                          />
                        ) : (
                          u.lotLimit ?? u.lotCount
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <div className="d-flex flex-column gap-1">
                            <Form.Select
                              size="sm"
                              value={editing[u.email].investmentMode}
                              onChange={e => updateEditingField(u.email, { investmentMode: e.target.value as 'lotCount' | 'investmentAmount' })}
                              style={{ width: 150 }}
                            >
                              <option value="investmentAmount">Investment amount</option>
                              <option value="lotCount">Lot count</option>
                            </Form.Select>
                            <Form.Check
                              type="switch"
                              id={`modeLock-${u.email}`}
                              label="Locked"
                              title="Locked: the user cannot change their own investment mode"
                              checked={editing[u.email].investmentModeLocked}
                              onChange={e => updateEditingField(u.email, { investmentModeLocked: e.target.checked })}
                            />
                          </div>
                        ) : (
                          <>
                            {(u.investmentMode ?? 'investmentAmount') === 'investmentAmount' ? 'Amount' : 'Lots'}
                            {u.investmentModeLocked && <span className="badge bg-warning text-dark ms-1" title="Locked by admin">Locked</span>}
                          </>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].accountCapital}
                            onChange={e => updateEditingField(u.email, { accountCapital: e.target.value })}
                            style={{ width: 110 }}
                          />
                        ) : (
                          <>&#8377;{(u.accountCapital ?? u.investmentAmount ?? 100000).toLocaleString()}</>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].profitSplitPercent}
                            onChange={e => updateEditingField(u.email, { profitSplitPercent: e.target.value })}
                            style={{ width: 80 }}
                          />
                        ) : (
                          `${u.profitSplitPercent ?? 40}%`
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            placeholder="none"
                            value={editing[u.email].perOrderCap}
                            onChange={e => updateEditingField(u.email, { perOrderCap: e.target.value })}
                            style={{ width: 100 }}
                          />
                        ) : (
                          u.perOrderCap != null ? <>&#8377;{u.perOrderCap.toLocaleString()}</> : '—'
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].strategyCapital}
                            onChange={e => updateEditingField(u.email, { strategyCapital: e.target.value })}
                            style={{ width: 120 }}
                          />
                        ) : (
                          ((u.strategyCapital ?? u.allottedCapital) ?? userDefaults.allottedCapital) != null
                            ? <span title={(u.strategyCapital ?? u.allottedCapital) == null ? 'strategy default' : undefined}>&#8377;{((u.strategyCapital ?? u.allottedCapital) ?? userDefaults.allottedCapital)!.toLocaleString()}</span>
                            : '—'
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].targetPoints}
                            onChange={e => updateEditingField(u.email, { targetPoints: e.target.value })}
                            style={{ width: 100 }}
                          />
                        ) : (
                          (u.targetPoints ?? userDefaults.targetPoints) != null
                            ? <span title={u.targetPoints == null ? 'global default' : undefined}>{u.targetPoints ?? userDefaults.targetPoints}</span>
                            : '—'
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Control
                            size="sm"
                            type="number"
                            value={editing[u.email].stopLossPoints}
                            onChange={e => updateEditingField(u.email, { stopLossPoints: e.target.value })}
                            style={{ width: 100 }}
                          />
                        ) : (
                          (u.stopLossPoints ?? userDefaults.stopLossPoints) != null
                            ? <span title={u.stopLossPoints == null ? 'global default' : undefined}>{u.stopLossPoints ?? userDefaults.stopLossPoints}</span>
                            : '—'
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <Form.Check
                            type="switch"
                            id={`useGTT-${u.email}`}
                            title="Broker GTT at entry vs. in-app target/SL monitoring (ANT manual buys are always watched in-app)"
                            checked={editing[u.email].useGTT}
                            onChange={e => updateEditingField(u.email, { useGTT: e.target.checked })}
                          />
                        ) : (
                          <span className={`badge ${(u.useGTT ?? true) ? 'bg-secondary' : 'bg-info'}`}>
                            {(u.useGTT ?? true) ? 'GTT' : 'In-app'}
                          </span>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <div className="d-flex flex-column gap-1" title="Every buy this user places from the frontend goes to each ticked broker, independently. More than one broker is for an admin account only.">
                            {USER_BROKER_CHOICES.map(b => (
                              <Form.Check
                                key={b}
                                type="checkbox"
                                id={`broker-${u.email}-${b}`}
                                label={b.toUpperCase()}
                                checked={editing[u.email].brokers.includes(b)}
                                onChange={e => updateEditingField(u.email, { brokers: e.target.checked ? [...editing[u.email].brokers, b] : editing[u.email].brokers.filter(x => x !== b) })}
                              />
                            ))}
                          </div>
                        ) : (
                          brokersOfUser(u).map(b => <span key={b} className="badge bg-dark me-1 text-uppercase">{b}</span>)
                        )}
                      </td>
                      <td className={pnlColor}>
                        {u.sessionPnL >= 0 ? '+' : ''}&#8377;{u.sessionPnL.toFixed(2)}
                      </td>
                      <td>{u.hasActiveTrade ? 'Yes' : 'No'}</td>
                      <td>
                        <span className={`badge ${u.emailVerified ? 'bg-success' : 'bg-secondary'}`}>
                          {u.emailVerified ? 'Verified' : 'Pending'}
                        </span>
                        {isEditing && (
                          <Button
                            size="sm"
                            variant={u.emailVerified ? 'outline-danger' : 'outline-success'}
                            className="ms-1"
                            onClick={async () => { await patchVerify(u.email, 'email', !u.emailVerified); fetchUsers(); }}
                          >
                            {u.emailVerified ? 'Unverify' : 'Verify'}
                          </Button>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${u.phoneVerified ? 'bg-success' : 'bg-secondary'}`}>
                          {u.phoneVerified ? 'Verified' : 'Pending'}
                        </span>
                        {isEditing && (
                          <Button
                            size="sm"
                            variant={u.phoneVerified ? 'outline-danger' : 'outline-success'}
                            className="ms-1"
                            onClick={async () => { await patchVerify(u.email, 'phone', !u.phoneVerified); fetchUsers(); }}
                          >
                            {u.phoneVerified ? 'Unverify' : 'Verify'}
                          </Button>
                        )}
                      </td>
                      <td>
                        {(['address', 'dob', 'pan'] as const).map(doc => {
                          const verifiedKey = `${doc}Verified` as 'addressVerified' | 'dobVerified' | 'panVerified';
                          const label = doc === 'address' ? 'Addr' : doc === 'dob' ? 'DOB' : 'PAN';
                          const isVerified = u[verifiedKey] ?? false;
                          return (
                            <div key={doc} className="d-flex align-items-center gap-1 mb-1">
                              <small className="text-muted" style={{ width: 32 }}>{label}</small>
                              <span className={`badge ${isVerified ? 'bg-success' : 'bg-secondary'}`}>
                                {isVerified ? '✓' : '–'}
                              </span>
                              {isEditing && (
                                <Button
                                  size="sm"
                                  variant={isVerified ? 'outline-danger' : 'outline-success'}
                                  className="py-0 px-1"
                                  style={{ fontSize: '0.7rem' }}
                                  onClick={async () => { await patchVerify(u.email, doc, !isVerified); fetchUsers(); }}
                                >
                                  {isVerified ? 'Unverify' : 'Verify'}
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </td>
                      <td style={stickyActionsStyle}>
                        <div className="d-flex gap-1">
                          {isEditing ? (
                            <>
                              <Button size="sm" variant="secondary" onClick={() => cancelEdit(u.email)} title="Changes save automatically; this just closes the editor">Done</Button>
                              {rowSave[u.email] && (
                                <span
                                  className={`small align-self-center ${rowSave[u.email].state === 'error' ? 'text-danger' : rowSave[u.email].state === 'saved' ? 'text-success' : 'text-body-secondary'}`}
                                  role="status"
                                >
                                  {rowSave[u.email].state === 'saving' ? 'Saving…' : rowSave[u.email].state === 'saved' ? 'Saved' : `Save failed: ${rowSave[u.email].msg ?? ''}`}
                                </span>
                              )}
                            </>
                          ) : (
                            <>
                              <Button size="sm" variant="outline-primary" onClick={() => startEdit(u)}>Edit</Button>
                              {u.role !== 'admin' && u.enabled !== false && (
                                <Button size="sm" variant="outline-warning" onClick={() => handleActAs(u)} title="Open the app as this user">Use as</Button>
                              )}
                              <Button
                                size="sm"
                                variant="outline-danger"
                                onClick={() => handleDeleteUser(u.email)}
                                disabled={u.email === user?.email || u.role === 'admin'}
                                title={u.role === 'admin' ? 'An admin account cannot be deleted' : undefined}
                              >
                                Delete
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
            {users.length === 0 && (
              <p className="text-center text-muted">No users registered yet.</p>
            )}
          </Tab>

          <Tab eventKey="config" title="Strategy Configuration">
            {configLoading ? (
              <div className="text-center py-5">
                <Spinner animation="border" />
              </div>
            ) : configError ? (
              <Alert variant="danger">{configError}</Alert>
            ) : config ? (
              <>
                {configSuccess && <Alert variant="success">Configuration saved successfully!</Alert>}
                {configSaveError && <Alert variant="danger" dismissible onClose={() => setConfigSaveError(null)}>Could not save: {configSaveError}</Alert>}
                {configDirty && <Alert variant="warning" className="py-2">You have unsaved changes - nothing is applied to the live config until you press Save.</Alert>}

                <Card className="mb-3">
                  <Card.Header className="fw-bold">ANT Streaming</Card.Header>
                  <Card.Body>
                    <div className="d-flex justify-content-between align-items-center flex-wrap gap-3">
                      <div>
                        <div className="fw-semibold">Alice Blue live market data</div>
                        <div className="text-muted small">
                          Starts the ANT websocket feed for this server process. Run this again after every server
                          restart — the connection does not persist across restarts.
                        </div>
                      </div>
                      <Button variant="primary" onClick={connectAnt} disabled={antConnecting}>
                        {antConnecting ? 'Connecting…' : 'Connect'}
                      </Button>
                    </div>
                    {antResult && (
                      <Alert
                        className="mt-3 mb-0"
                        variant={antResult.success ? 'success' : 'danger'}
                        dismissible
                        onClose={() => setAntResult(null)}
                      >
                        {antResult.message}
                      </Alert>
                    )}
                  </Card.Body>
                </Card>

                <Card className="mb-3">
                  <Card.Header className="fw-bold">Global Settings</Card.Header>
                  <Card.Body>
                    <Row>
                      <Col md={6}>
                        {renderConfigField('Minimum Price', ['settings', 'minPrice'], config.settings?.minPrice)}
                      </Col>
                      <Col md={6}>
                        {renderConfigField('Maximum Price', ['settings', 'maxPrice'], config.settings?.maxPrice)}
                      </Col>
                      <Col md={6}>
                        {renderConfigField('Cooldown (sec)', ['settings', 'cooldownSeconds'], config.settings?.cooldownSeconds)}
                        {renderConfigField('Admin mirror %', ['settings', 'mirrorPercentage'], config.settings?.mirrorPercentage)}
                        {renderConfigField('Max profit ₹ (kite)', ['settings', 'maxProfit', 'kite'], config.settings?.maxProfit?.kite)}
                        {renderConfigField('Max profit ₹ (ant)', ['settings', 'maxProfit', 'ant'], config.settings?.maxProfit?.ant)}
                        {renderConfigField('Max profit ₹ (breeze)', ['settings', 'maxProfit', 'breeze'], config.settings?.maxProfit?.breeze)}
                        {renderConfigField('Max profit ₹ (prism)', ['settings', 'maxProfit', 'prism'], config.settings?.maxProfit?.prism)}
                      </Col>
                      <Col md={6}>
                        {renderConfigField('Trailing Distance', ['settings', 'trailingDistance'], config.settings?.trailingDistance)}
                      </Col>
                    </Row>
                    {renderConfigField('Log Option Quotes to DB', ['settings', 'logQuotes'], config.settings?.logQuotes ?? false, 'boolean')}
                  </Card.Body>
                </Card>

                {(() => {
                  const strategyDefs: { configKey: string; title: string; headerExtra?: React.ReactNode; renderFields: () => React.ReactNode }[] = [
                    {
                      configKey: 'buySellStrategy',
                      title: 'Buy-Sell Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Initial Quantity', ['buySellStrategy', 'initialQuantity'], config.buySellStrategy?.initialQuantity)}</Col>
                            <Col md={6}>{renderConfigField('Increment Quantity', ['buySellStrategy', 'incrementQuantity'], config.buySellStrategy?.incrementQuantity)}</Col>
                            <Col md={6}>{renderConfigField('Average Threshold', ['buySellStrategy', 'averageThreshold'], config.buySellStrategy?.averageThreshold)}</Col>
                            <Col md={6}>{renderConfigField('Target Price', ['buySellStrategy', 'targetPrice'], config.buySellStrategy?.targetPrice)}</Col>
                            <Col md={6}>{renderConfigField('Max Iteration Count', ['buySellStrategy', 'maxIterationCount'], config.buySellStrategy?.maxIterationCount)}</Col>
                            <Col md={6}>{renderConfigField('Right', ['buySellStrategy', 'right'], config.buySellStrategy?.right, 'text')}</Col>
                          </Row>
                          {renderConfigField('Stop Enabled', ['buySellStrategy', 'stopEnabled'], config.buySellStrategy?.stopEnabled, 'boolean')}
                          {renderConfigField('Log Enabled', ['buySellStrategy', 'logEnabled'], config.buySellStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'continuousStrategy',
                      title: 'Continuous Strategy',
                      headerExtra: (
                        <Button
                          size="sm"
                          variant="outline-danger"
                          onClick={e => { e.stopPropagation(); handleResetContinuousStrategy(); }}
                        >
                          Reset
                        </Button>
                      ),
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Initial Quantity', ['continuousStrategy', 'initialQuantity'], config.continuousStrategy?.initialQuantity)}</Col>
                            <Col md={6}>{renderConfigField('SL Distance', ['continuousStrategy', 'slDistance'], config.continuousStrategy?.slDistance)}</Col>
                            <Col md={6}>{renderConfigField('Square-off Distance', ['continuousStrategy', 'squareOffDistance'], config.continuousStrategy?.squareOffDistance)}</Col>
                            <Col md={6}>{renderConfigField('Minimum Premium', ['continuousStrategy', 'minPremium'], config.continuousStrategy?.minPremium)}</Col>
                            <Col md={6}>{renderConfigField('Max Investment', ['continuousStrategy', 'maxInvestment'], config.continuousStrategy?.maxInvestment)}</Col>
                            <Col md={6}>{renderConfigField('Spawn Quantity Mode', ['continuousStrategy', 'spawnQuantityMode'], config.continuousStrategy?.spawnQuantityMode)}</Col>
                            <Col md={6}>{renderConfigField('Max Profit %', ['continuousStrategy', 'maxProfit'], config.continuousStrategy?.maxProfit)}</Col>
                            <Col md={6}>{renderConfigField('Right', ['continuousStrategy', 'right'], config.continuousStrategy?.right, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Cooldown (sec)', ['continuousStrategy', 'cooldownSeconds'], config.continuousStrategy?.cooldownSeconds)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['continuousStrategy', 'logEnabled'], config.continuousStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'sentimentStrategy',
                      title: 'Sentiment Strategy',
                      renderFields: () => (
                        <Row>
                          <Col md={6}>{renderConfigField('Average Threshold', ['sentimentStrategy', 'averageThreshold'], config.sentimentStrategy?.averageThreshold)}</Col>
                          <Col md={6}>{renderConfigField('Target Price', ['sentimentStrategy', 'targetPrice'], config.sentimentStrategy?.targetPrice)}</Col>
                          <Col md={6}>{renderConfigField('Order Quantity', ['sentimentStrategy', 'orderQuantity'], config.sentimentStrategy?.orderQuantity)}</Col>
                          <Col md={6}>{renderConfigField('Sentiment', ['sentimentStrategy', 'sentiment'], config.sentimentStrategy?.sentiment, 'text')}</Col>
                          <Col md={6}>{renderConfigField('Loop Count', ['sentimentStrategy', 'loopCount'], config.sentimentStrategy?.loopCount)}</Col>
                        </Row>
                      ),
                    },
                    {
                      configKey: 'intermittentStrategy',
                      title: 'Intermittent Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Loop Count', ['intermittentStrategy', 'loopCount'], config.intermittentStrategy?.loopCount)}</Col>
                            <Col md={6}>{renderConfigField('Target Price', ['intermittentStrategy', 'targetPrice'], config.intermittentStrategy?.targetPrice)}</Col>
                            <Col md={6}>{renderConfigField('Quantity', ['intermittentStrategy', 'quantity'], config.intermittentStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Threshold', ['intermittentStrategy', 'threshold'], config.intermittentStrategy?.threshold)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['intermittentStrategy', 'logEnabled'], config.intermittentStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'rateOfChangeStrategy',
                      title: 'Rate of Change Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Points Threshold', ['rateOfChangeStrategy', 'pointsThreshold'], config.rateOfChangeStrategy?.pointsThreshold)}</Col>
                            <Col md={6}>{renderConfigField('Acceleration Threshold', ['rateOfChangeStrategy', 'accelerationThreshold'], config.rateOfChangeStrategy?.accelerationThreshold)}</Col>
                            <Col md={6}>{renderConfigField('Quantity', ['rateOfChangeStrategy', 'quantity'], config.rateOfChangeStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Data Points Window', ['rateOfChangeStrategy', 'numberOfDatapointsReceived'], config.rateOfChangeStrategy?.numberOfDatapointsReceived)}</Col>
                            <Col md={6}>{renderConfigField('Target Price', ['rateOfChangeStrategy', 'targetPrice'], config.rateOfChangeStrategy?.targetPrice)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss Price', ['rateOfChangeStrategy', 'stopLossPrice'], config.rateOfChangeStrategy?.stopLossPrice)}</Col>
                            <Col md={6}>{renderConfigField('Max Hold Time (min)', ['rateOfChangeStrategy', 'maxHoldTimeMinutes'], config.rateOfChangeStrategy?.maxHoldTimeMinutes)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['rateOfChangeStrategy', 'logEnabled'], config.rateOfChangeStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'gapStrategy',
                      title: 'Gap Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Points Threshold', ['gapStrategy', 'pointsThreshold'], config.gapStrategy?.pointsThreshold)}</Col>
                            <Col md={6}>{renderConfigField('Data Points Window', ['gapStrategy', 'numberOfDatapointsReceived'], config.gapStrategy?.numberOfDatapointsReceived)}</Col>
                            <Col md={6}>{renderConfigField('Quantity', ['gapStrategy', 'quantity'], config.gapStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target Price', ['gapStrategy', 'targetPrice'], config.gapStrategy?.targetPrice)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss Price', ['gapStrategy', 'stopLossPrice'], config.gapStrategy?.stopLossPrice)}</Col>
                            <Col md={6}>{renderConfigField('Max Hold Time (min)', ['gapStrategy', 'maxHoldTimeMinutes'], config.gapStrategy?.maxHoldTimeMinutes)}</Col>
                            <Col md={6}>{renderConfigField('Gap Reversal Threshold', ['gapStrategy', 'gapReversalThreshold'], config.gapStrategy?.gapReversalThreshold)}</Col>
                          </Row>
                          {renderConfigField('Gap Reversal Mode', ['gapStrategy', 'gapReversalMode'], config.gapStrategy?.gapReversalMode, 'boolean')}
                          {renderConfigField('Log Enabled', ['gapStrategy', 'logEnabled'], config.gapStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'goodMorningStrategy',
                      title: 'Good Morning Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Quantity', ['goodMorningStrategy', 'quantity'], config.goodMorningStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target Points', ['goodMorningStrategy', 'targetPoints'], config.goodMorningStrategy?.targetPoints)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss Points', ['goodMorningStrategy', 'stopLossPoints'], config.goodMorningStrategy?.stopLossPoints)}</Col>
                            <Col md={6}>{renderConfigField('Previous Close', ['goodMorningStrategy', 'previousClose'], config.goodMorningStrategy?.previousClose)}</Col>
                            <Col md={6}>{renderConfigField('Snapshot Time', ['goodMorningStrategy', 'snapshotTime'], config.goodMorningStrategy?.snapshotTime, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Confirm Time', ['goodMorningStrategy', 'confirmTime'], config.goodMorningStrategy?.confirmTime, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Min Movement Points', ['goodMorningStrategy', 'minMovementPoints'], config.goodMorningStrategy?.minMovementPoints)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['goodMorningStrategy', 'logEnabled'], config.goodMorningStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'goodMorningSensexStrategy',
                      title: 'Good Morning Sensex Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Quantity', ['goodMorningSensexStrategy', 'quantity'], config.goodMorningSensexStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target Points', ['goodMorningSensexStrategy', 'targetPoints'], config.goodMorningSensexStrategy?.targetPoints)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss Points', ['goodMorningSensexStrategy', 'stopLossPoints'], config.goodMorningSensexStrategy?.stopLossPoints)}</Col>
                            <Col md={6}>{renderConfigField('Previous Close', ['goodMorningSensexStrategy', 'previousClose'], config.goodMorningSensexStrategy?.previousClose)}</Col>
                            <Col md={6}>{renderConfigField('Snapshot Time', ['goodMorningSensexStrategy', 'snapshotTime'], config.goodMorningSensexStrategy?.snapshotTime, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Confirm Time', ['goodMorningSensexStrategy', 'confirmTime'], config.goodMorningSensexStrategy?.confirmTime, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Min Movement Points', ['goodMorningSensexStrategy', 'minMovementPoints'], config.goodMorningSensexStrategy?.minMovementPoints)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['goodMorningSensexStrategy', 'logEnabled'], config.goodMorningSensexStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'supportResistanceStrategy',
                      title: 'Support/Resistance Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Quantity', ['supportResistanceStrategy', 'quantity'], config.supportResistanceStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('SL Distance', ['supportResistanceStrategy', 'slDistance'], config.supportResistanceStrategy?.slDistance)}</Col>
                            <Col md={6}>{renderConfigField('Square-off Distance', ['supportResistanceStrategy', 'squareOffDistance'], config.supportResistanceStrategy?.squareOffDistance)}</Col>
                            <Col md={6}>{renderConfigField('Max Levels', ['supportResistanceStrategy', 'maxLevels'], config.supportResistanceStrategy?.maxLevels)}</Col>
                            <Col md={6}>{renderConfigField('Minimum Premium', ['supportResistanceStrategy', 'minPremium'], config.supportResistanceStrategy?.minPremium)}</Col>
                            <Col md={6}>{renderConfigField('Max Investment', ['supportResistanceStrategy', 'maxInvestment'], config.supportResistanceStrategy?.maxInvestment)}</Col>
                            <Col md={6}>{renderConfigField('Max Profit %', ['supportResistanceStrategy', 'maxProfit'], config.supportResistanceStrategy?.maxProfit)}</Col>
                            <Col md={6}>{renderConfigField('Spawn Quantity Mode', ['supportResistanceStrategy', 'spawnQuantityMode'], config.supportResistanceStrategy?.spawnQuantityMode)}</Col>
                            <Col md={6}>{renderConfigField('Cooldown (sec)', ['supportResistanceStrategy', 'cooldownSeconds'], config.supportResistanceStrategy?.cooldownSeconds)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['supportResistanceStrategy', 'logEnabled'], config.supportResistanceStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'targetReachStrategy',
                      title: 'Target Reach Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Symbol', ['targetReachStrategy', 'symbol'], config.targetReachStrategy?.symbol, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Strike', ['targetReachStrategy', 'strike'], config.targetReachStrategy?.strike)}</Col>
                            <Col md={6}>{renderConfigField('Expiry', ['targetReachStrategy', 'expiry'], config.targetReachStrategy?.expiry, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Option Type', ['targetReachStrategy', 'optionType'], config.targetReachStrategy?.optionType, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Target Price', ['targetReachStrategy', 'targetPrice'], config.targetReachStrategy?.targetPrice)}</Col>
                            <Col md={6}>{renderConfigField('Quantity', ['targetReachStrategy', 'quantity'], config.targetReachStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target Points', ['targetReachStrategy', 'targetPoints'], config.targetReachStrategy?.targetPoints)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss Points', ['targetReachStrategy', 'stopLossPoints'], config.targetReachStrategy?.stopLossPoints)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['targetReachStrategy', 'logEnabled'], config.targetReachStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'ruleBasedStrategy',
                      title: 'Rule Based Strategy',
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Quantity', ['ruleBasedStrategy', 'quantity'], config.ruleBasedStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target', ['ruleBasedStrategy', 'target'], config.ruleBasedStrategy?.target)}</Col>
                            <Col md={6}>{renderConfigField('Stop Loss', ['ruleBasedStrategy', 'stopLoss'], config.ruleBasedStrategy?.stopLoss)}</Col>
                            <Col md={6}>{renderConfigField('Max Hold Time (min)', ['ruleBasedStrategy', 'maxHoldTimeMinutes'], config.ruleBasedStrategy?.maxHoldTimeMinutes)}</Col>
                          </Row>
                          <Form.Group className="mb-3">
                            <Form.Label>{fieldLabel('Indicators (JSON)', ['ruleBasedStrategy', 'indicators'])}</Form.Label>
                            <Form.Control
                              as="textarea"
                              rows={6}
                              className="font-monospace"
                              value={JSON.stringify(config.ruleBasedStrategy?.indicators ?? [], null, 2)}
                              onChange={e => {
                                try {
                                  const parsed = JSON.parse(e.target.value);
                                  setIndicatorsJsonError(null);
                                  updateConfigValue(['ruleBasedStrategy', 'indicators'], parsed);
                                } catch {
                                  setIndicatorsJsonError('Invalid JSON — edits will not be saved until this is fixed.');
                                }
                              }}
                            />
                            {indicatorsJsonError && <div className="text-danger small mt-1">{indicatorsJsonError}</div>}
                          </Form.Group>
                          {renderConfigField('Log Enabled', ['ruleBasedStrategy', 'logEnabled'], config.ruleBasedStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'bulkPcrStrategy',
                      title: 'Bulk PCR Strategy',
                      headerExtra: (
                        <Button
                          size="sm"
                          variant="outline-danger"
                          onClick={e => { e.stopPropagation(); handleResetBulkPcrStrategy(); }}
                        >
                          Reset
                        </Button>
                      ),
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>
                              <Form.Group className="mb-3">
                                <Form.Label>{fieldLabel('Brokers', ['bulkPcrStrategy', 'brokers'])}</Form.Label>
                                {(['kite', 'breeze'] as const).map(broker => (
                                  <Form.Check
                                    key={broker}
                                    type="checkbox"
                                    label={broker === 'kite' ? 'Kite' : 'Breeze'}
                                    checked={(config.bulkPcrStrategy?.brokers ?? []).map((b: string) => LEGACY_BROKER_ALIASES[b?.toLowerCase()] ?? b).includes(broker)}
                                    onChange={e => {
                                      const current: string[] = (config.bulkPcrStrategy?.brokers ?? []).map((b: string) => LEGACY_BROKER_ALIASES[b?.toLowerCase()] ?? b);
                                      const next = e.target.checked ? [...current, broker] : current.filter((b: string) => b !== broker);
                                      updateConfigValue(['bulkPcrStrategy', 'brokers'], next);
                                    }}
                                  />
                                ))}
                              </Form.Group>
                            </Col>
                            <Col md={6}>{renderConfigField('Quantity', ['bulkPcrStrategy', 'quantity'], config.bulkPcrStrategy?.quantity)}</Col>
                            <Col md={6}>{renderConfigField('Target Points', ['bulkPcrStrategy', 'targetPoints'], config.bulkPcrStrategy?.targetPoints)}</Col>
                            <Col md={6}>{renderConfigField('Right', ['bulkPcrStrategy', 'right'], config.bulkPcrStrategy?.right, 'text')}</Col>
                            <Col md={6}>{renderConfigField('Max Investment', ['bulkPcrStrategy', 'maxInvestment'], config.bulkPcrStrategy?.maxInvestment)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['bulkPcrStrategy', 'logEnabled'], config.bulkPcrStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                    {
                      configKey: 'topStockOptionsOpeningGapStrategy',
                      title: 'Top Stock Options Opening Gap Strategy',
                      headerExtra: (
                        <Button
                          size="sm"
                          variant="outline-danger"
                          onClick={e => { e.stopPropagation(); handleResetTopStockOptionsOpeningGapStrategy(); }}
                        >
                          Reset
                        </Button>
                      ),
                      renderFields: () => (
                        <>
                          <Row>
                            <Col md={6}>{renderConfigField('Rank Start', ['topStockOptionsOpeningGapStrategy', 'rankStart'], config.topStockOptionsOpeningGapStrategy?.rankStart)}</Col>
                            <Col md={6}>{renderConfigField('Rank Count', ['topStockOptionsOpeningGapStrategy', 'rankCount'], config.topStockOptionsOpeningGapStrategy?.rankCount)}</Col>
                            <Col md={6}>{renderConfigField('Lots', ['topStockOptionsOpeningGapStrategy', 'lots'], config.topStockOptionsOpeningGapStrategy?.lots)}</Col>
                          </Row>
                          {renderConfigField('Log Enabled', ['topStockOptionsOpeningGapStrategy', 'logEnabled'], config.topStockOptionsOpeningGapStrategy?.logEnabled, 'boolean')}
                        </>
                      ),
                    },
                  ];

                  const enabledDefs = strategyDefs.filter(d => config[d.configKey]?.enabled);
                  const disabledDefs = strategyDefs.filter(d => !config[d.configKey]?.enabled);

                  const renderAccordionItem = (def: typeof strategyDefs[number]) => {
                    const hasPnl = !!STRATEGY_PNL_USER[def.configKey];
                    return (
                      <Accordion.Item eventKey={def.configKey} key={def.configKey}>
                        <Accordion.Header>
                          <div className="d-flex align-items-center justify-content-between flex-grow-1 me-3">
                            <span className="fw-semibold">{def.title}</span>
                            <div className="d-flex align-items-center gap-3">
                              {hasPnl && (
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  onClick={e => { e.stopPropagation(); openStrategyStatus(def.configKey, def.title); }}
                                >
                                  Status
                                </Button>
                              )}
                              {def.headerExtra}
                              <div onClick={e => e.stopPropagation()}>
                                <Form.Check
                                  type="switch"
                                  label="Enabled"
                                  checked={!!config[def.configKey]?.enabled}
                                  onChange={e => updateConfigValue([def.configKey, 'enabled'], e.target.checked)}
                                />
                              </div>
                            </div>
                          </div>
                        </Accordion.Header>
                        <Accordion.Body>{def.renderFields()}</Accordion.Body>
                      </Accordion.Item>
                    );
                  };

                  return (
                    <>
                      <Card className="mb-3">
                        <Card.Header className="fw-bold">Enabled Strategies</Card.Header>
                        <Card.Body>
                          {enabledDefs.length === 0 ? (
                            <p className="text-muted mb-0">No strategies are currently enabled.</p>
                          ) : (
                            <Accordion alwaysOpen>{enabledDefs.map(renderAccordionItem)}</Accordion>
                          )}
                        </Card.Body>
                      </Card>

                      <Card className="mb-3">
                        <Card.Header className="fw-bold">Disabled Strategies</Card.Header>
                        <Card.Body>
                          {disabledDefs.length === 0 ? (
                            <p className="text-muted mb-0">No strategies are currently disabled.</p>
                          ) : (
                            <Accordion alwaysOpen>{disabledDefs.map(renderAccordionItem)}</Accordion>
                          )}
                        </Card.Body>
                      </Card>
                    </>
                  );
                })()}

                <div className="d-flex align-items-center gap-2">
                  <Button variant="primary" onClick={saveConfig} disabled={configSaving || !configDirty}>{configSaving ? 'Saving…' : 'Save'}</Button>
                  <Button variant="secondary" onClick={fetchConfig} disabled={configSaving}>Discard changes</Button>
                  <span className="text-muted small">Only the fields you changed are sent, merged onto the live config.</span>
                </div>

                <Modal show={!!strategyStatusModal} onHide={() => setStrategyStatusModal(null)} centered>
                  <Modal.Header closeButton>
                    <Modal.Title>{strategyStatusModal?.title} - Status</Modal.Title>
                  </Modal.Header>
                  <Modal.Body>
                    {strategyStatusLoading ? (
                      <div className="text-center py-3"><Spinner animation="border" size="sm" /></div>
                    ) : !strategyStatusData ? (
                      <p className="text-center text-muted py-3 mb-0">Failed to load status.</p>
                    ) : (
                      <>
                        <Row className="mb-3 text-center">
                          <Col>
                            <div className="small text-muted">Realized PnL (Today)</div>
                            <div className={`fs-5 fw-bold ${strategyStatusData.realized >= 0 ? 'text-success' : 'text-danger'}`}>
                              {strategyStatusData.realized >= 0 ? '+' : ''}₹{strategyStatusData.realized.toFixed(2)}
                            </div>
                          </Col>
                          <Col>
                            <div className="small text-muted">Unrealized PnL (Today)</div>
                            <div className={`fs-5 fw-bold ${strategyStatusData.unrealized >= 0 ? 'text-success' : 'text-danger'}`}>
                              {strategyStatusData.unrealized >= 0 ? '+' : ''}₹{strategyStatusData.unrealized.toFixed(2)}
                            </div>
                          </Col>
                        </Row>
                        {strategyStatusData.openTrades.length === 0 ? (
                          <p className="text-center text-muted py-2 mb-0">No open positions today.</p>
                        ) : (
                          <Table striped hover responsive size="sm" className="mb-0">
                            <thead>
                              <tr><th>Contract</th><th>Qty</th><th>PnL</th></tr>
                            </thead>
                            <tbody>
                              {strategyStatusData.openTrades.map((t: any, i: number) => {
                                const tPnl = (t.lastTradePrice - t.price) * t.quantity || 0;
                                return (
                                  <tr key={i}>
                                    <td>{t.tsym}</td>
                                    <td>{t.quantity}</td>
                                    <td className={tPnl >= 0 ? 'text-success' : 'text-danger'}>₹{tPnl.toFixed(2)}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </Table>
                        )}
                      </>
                    )}
                  </Modal.Body>
                </Modal>
              </>
            ) : (
              <p className="text-center text-muted py-5">No configuration data available</p>
            )}
          </Tab>

          <Tab eventKey="payments" title="Payments">
            <Card className="mb-3">
              <Card.Header className="fw-bold">Payout Preview</Card.Header>
              <Card.Body>
                <Row className="g-2 align-items-end mb-3">
                  <Col md={4}>
                    <Form.Group>
                      <Form.Label className="small">User</Form.Label>
                      <Form.Select size="sm" value={payoutUser} onChange={e => setPayoutUser(e.target.value)}>
                        <option value="">Select user…</option>
                        {users.map(u => <option key={u.email} value={u.email}>{u.name} ({u.email})</option>)}
                      </Form.Select>
                    </Form.Group>
                  </Col>
                  <Col md={8}>
                    <DateRangeFilter value={payoutPeriod} onChange={setPayoutPeriod} size="sm" modes={['day', 'week', 'month']} />
                    {computing && <Spinner animation="border" size="sm" className="ms-2" />}
                  </Col>
                </Row>

                {computeError && <Alert variant="danger" dismissible onClose={() => setComputeError(null)}>{computeError}</Alert>}

                {computed && (
                  <div className="border rounded p-3 bg-body-tertiary">
                    <div className="d-flex justify-content-between"><span>Gross Profit</span><span>&#8377;{computed.grossProfit.toFixed(2)}</span></div>
                    <div className="d-flex justify-content-between">
                      <span>Profit Split ({computed.profitSplitPercent}%)</span><span>&#8377;{computed.splitAmount.toFixed(2)}</span>
                    </div>
                    <div className="d-flex justify-content-between">
                      <span>{computed.entityType === 'company' ? 'GST Registered — No TDS' : 'Individual TDS (10%)'}</span>
                      <span>&#8377;{computed.tdsAmount.toFixed(2)}</span>
                    </div>
                    <div className="d-flex justify-content-between fw-bold border-top pt-1 mt-1">
                      <span>Net Payable</span><span>&#8377;{computed.netAmount.toFixed(2)}</span>
                    </div>
                    {computed.blocked && (
                      <Alert variant="warning" className="small mt-3 mb-0">
                        ⚠ {computed.blockReason}
                      </Alert>
                    )}
                  </div>
                )}
              </Card.Body>
            </Card>

            <Card>
              <Card.Header className="fw-bold d-flex justify-content-between align-items-center">
                All Payouts
                <Form.Select size="sm" style={{ width: 160 }} value={payoutsFilter} onChange={e => setPayoutsFilter(e.target.value)}>
                  <option value="">All statuses</option>
                  <option value="pending">Pending</option>
                  <option value="paid">Paid</option>
                  <option value="rejected">Rejected</option>
                </Form.Select>
              </Card.Header>
              <Card.Body className="p-0">
                <div className="p-2 border-bottom">
                  <Form.Control
                    size="sm"
                    placeholder="Note for the next Reject (optional)"
                    value={decisionNote}
                    onChange={e => setDecisionNote(e.target.value)}
                  />
                </div>
                {payoutsLoading ? (
                  <div className="text-center py-4"><Spinner animation="border" /></div>
                ) : adminPayouts.length === 0 ? (
                  <p className="text-center text-muted py-4 mb-0">No payouts found.</p>
                ) : (
                  <Table striped hover responsive className="mb-0">
                    <thead>
                      <tr>
                        <th>User</th><th>Period</th><th>Gross</th><th>Net</th><th>Status</th><th>Note</th><th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {adminPayouts.map(p => (
                        <tr key={p._id}>
                          <td>{p.user}</td>
                          <td>{new Date(p.periodStart).toLocaleDateString()} – {periodEndShown(p.periodEnd).toLocaleDateString()}</td>
                          <td>&#8377;{p.grossProfit.toFixed(2)}</td>
                          <td>&#8377;{p.netAmount.toFixed(2)}</td>
                          <td>
                            <span className={`badge ${p.status === 'paid' ? 'bg-success' : p.status === 'rejected' ? 'bg-danger' : 'bg-warning text-dark'}`}>
                              {p.status}
                            </span>
                          </td>
                          <td className="small text-muted">{p.adminNote || '—'}</td>
                          <td>
                            {p.invoiceStatus && (
                              <div className="small mb-1">
                                Invoice: {p.invoiceStatus === 'received' ? <span className="text-success">received</span>
                                  : <>due {p.invoiceDueAt ? new Date(p.invoiceDueAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '?'}
                                    {p.invoiceDueAt && new Date(p.invoiceDueAt).getTime() < Date.now() && <strong className="text-danger"> OVERDUE</strong>}
                                    <Button size="sm" variant="outline-primary" className="ms-2 py-0" disabled={decidingId === p._id} onClick={() => markInvoiceReceived(p._id)}>Mark received</Button></>}
                              </div>
                            )}
                            {p.status === 'pending' && (
                              <div className="d-flex gap-1">
                                <Button size="sm" variant="success" disabled={decidingId === p._id} onClick={() => navigate(`/admin/payouts/${p._id}`)}>Pay</Button>
                                <Button size="sm" variant="outline-danger" disabled={decidingId === p._id} onClick={() => decidePayout(p._id, 'rejected')}>Reject</Button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </Card.Body>
            </Card>
          </Tab>

          <Tab eventKey="status" title="Status" mountOnEnter unmountOnExit>
            <AdminStatus />
          </Tab>

          <Tab eventKey="levels" title="Level Requests" mountOnEnter>
            <LevelRequestsPanel />
          </Tab>

          <Tab eventKey="trades" title="Trades">
            <Card className="mb-3">
              <Card.Header className="fw-bold">Filter</Card.Header>
              <Card.Body>
                <Row className="g-2 align-items-end mb-3">
                  <Col md={4}>
                    <Form.Group>
                      <Form.Label className="small">User</Form.Label>
                      <Form.Select size="sm" value={tradeUser} onChange={e => setTradeUser(e.target.value)}>
                        <option value="__all__">All Users</option>
                        <optgroup label="Users">
                          {users.map(u => <option key={u.email} value={u.email}>{u.name} ({u.email})</option>)}
                        </optgroup>
                        <optgroup label="Strategies">
                          {strategies.map(s => <option key={s.userId} value={s.userId}>{s.type}</option>)}
                        </optgroup>
                      </Form.Select>
                    </Form.Group>
                  </Col>
                  <Col md={8}>
                    <DateRangeFilter value={tradeDateRange} onChange={setTradeDateRange} size="sm" modes={['day', 'week', 'month']} />
                  </Col>
                </Row>
                <div className="d-flex align-items-center gap-2">
                  <small className="text-muted">{formatRangeLabel(tradeDateRange)}</small>
                  {tradesLoading && <Spinner animation="border" size="sm" />}
                </div>
                {tradesError && <Alert variant="danger" dismissible onClose={() => setTradesError(null)} className="mt-2">{tradesError}</Alert>}
              </Card.Body>
            </Card>

            <Button variant="outline-primary" size="sm" className="mb-3" onClick={() => setShowStatusModal(v => !v)}>
              {showStatusModal ? 'Hide Status' : 'View Status'}
            </Button>

            <Card className="mb-3">
              <Card.Header className="fw-bold">P&amp;L Summary</Card.Header>
              <Card.Body>
                {tradeUser === '__all__' ? (
                  <>
                    <div className="fs-4 fw-bold">
                      &#8377;{closedTradesList.reduce((s, t) => s + (t.realizedPnL || 0), 0).toFixed(2)}
                    </div>
                    <small className="text-muted">Select a single user to see eligible P&amp;L (excluding any forfeited profit).</small>
                  </>
                ) : tradeDateRange.mode === 'day' ? (
                  <div className="fs-4 fw-bold">
                    &#8377;{closedTradesList.reduce((s, t) => s + (t.realizedPnL || 0), 0).toFixed(2)}
                  </div>
                ) : !pnlSummary ? (
                  <Spinner animation="border" size="sm" />
                ) : tradeDateRange.mode === 'week' ? (
                  <>
                    <div className="fs-4 fw-bold">&#8377;{pnlSummary.eligibleTotal.toFixed(2)}</div>
                    {pnlSummary.rawTotal !== pnlSummary.eligibleTotal && (
                      <small className="text-muted d-block">Raw P&amp;L: &#8377;{pnlSummary.rawTotal.toFixed(2)}</small>
                    )}
                    {pnlSummary.forfeited && (
                      <Alert variant="warning" className="mt-2 mb-0">{pnlSummary.forfeitReason}</Alert>
                    )}
                  </>
                ) : (
                  <>
                    <div className="fs-4 fw-bold mb-3">&#8377;{pnlSummary.eligibleTotal.toFixed(2)}</div>
                    <Table size="sm" striped responsive className="mb-0">
                      <thead>
                        <tr><th>Week</th><th>Raw P&amp;L</th><th>Eligible P&amp;L</th><th>Status</th></tr>
                      </thead>
                      <tbody>
                        {(pnlSummary.weeks || []).map((w: any, i: number) => (
                          <tr key={i}>
                            <td>{w.weekStart} – {w.weekEnd}</td>
                            <td>&#8377;{w.rawPnL.toFixed(2)}</td>
                            <td>&#8377;{w.eligiblePnL.toFixed(2)}</td>
                            <td>{w.forfeited ? <span className="text-danger" title={w.forfeitReason}>Forfeited</span> : <span className="text-success">OK</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  </>
                )}
              </Card.Body>
            </Card>

            <TradeTables open={openTradesList} closed={closedTradesList} showUser={tradeUser === '__all__'} />

            <Modal show={showStatusModal} onHide={() => setShowStatusModal(false)} centered>
              <Modal.Header closeButton>
                <Modal.Title>Status</Modal.Title>
              </Modal.Header>
              <Modal.Body>
                {(() => {
                  const realizedPnL = closedTradesList.reduce((s, t) => s + (t.realizedPnL || 0), 0);
                  const unrealizedPnL = openTradesList.reduce((s, t) => s + ((t.lastTradePrice - t.price) * t.quantity || 0), 0);
                  const realizedColor = realizedPnL >= 0 ? 'text-success' : 'text-danger';
                  const unrealizedColor = unrealizedPnL >= 0 ? 'text-success' : 'text-danger';
                  return (
                    <>
                      <Row className="mb-3 text-center">
                        <Col>
                          <div className="small text-muted">Realized PnL</div>
                          <div className={`fs-5 fw-bold ${realizedColor}`}>
                            {realizedPnL >= 0 ? '+' : ''}&#8377;{realizedPnL.toFixed(2)}
                          </div>
                        </Col>
                        <Col>
                          <div className="small text-muted">Unrealized PnL</div>
                          <div className={`fs-5 fw-bold ${unrealizedColor}`}>
                            {unrealizedPnL >= 0 ? '+' : ''}&#8377;{unrealizedPnL.toFixed(2)}
                          </div>
                        </Col>
                      </Row>
                      {openTradesList.length === 0 ? (
                        <p className="text-center text-muted py-3 mb-0">No open positions.</p>
                      ) : (
                        <Table striped hover responsive size="sm" className="mb-0">
                          <thead>
                            <tr><th>Contract</th><th>Qty</th><th>PnL</th></tr>
                          </thead>
                          <tbody>
                            {openTradesList.map((t, i) => {
                              const pnl = (t.lastTradePrice - t.price) * t.quantity || 0;
                              const pnlColor = pnl >= 0 ? 'text-success' : 'text-danger';
                              return (
                                <tr key={t._id || i}>
                                  <td>{t.tsym}</td>
                                  <td>{t.quantity}</td>
                                  <td className={`fw-bold ${pnlColor}`}>{pnl >= 0 ? '+' : ''}&#8377;{pnl.toFixed(2)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </Table>
                      )}
                    </>
                  );
                })()}
              </Modal.Body>
            </Modal>
          </Tab>
        </Tabs>
      </Container>
    </div>
  );
}
