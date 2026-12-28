import { useState, useEffect, useRef, FormEvent } from 'react';
import { InputGroup, Form, Button, Spinner, Alert, ListGroup } from 'react-bootstrap';
import { useTrading } from '../context/TradingContext';
import { useAuth } from '../context/AuthContext';
import { matchSymbols, parsePoints, SYMBOL_SEARCH_MIN_CHARS } from './orderEntryShared';
import { apiFetch } from '../utils/api';
import { orderErrorText } from '../utils/orderErrorText';
import { playNotifySound } from '../utils/notifySound';
import DemoHelpTip from './DemoHelpTip';
import FlashSettingsModal from './FlashSettingsModal';
import { DEMO_MAX_LOSS, useDemoMode } from '../context/DemoTradingContext';
import { demoFeed } from '../demo/demoFeed';

// One searchable contract: `label` is what the list shows, `value` is what placeContractOrder receives.
interface ContractItem { label: string; value: string }
interface AntOption { token: string; tradingSymbol: string; strike: number; optionType: string }
// /order/contract-quote's answer for the selected contract. Every figure is null when ANT had no usable value.
interface ContractQuote {
  contract: string; tradingSymbol: string; fetchedAt: string;
  strike: number; optionType: string; expiry: string | null; lotSize: number | null;
  ltp: number | null; open: number | null; high: number | null; low: number | null;
  vwap: number | null; volume: number | null; bid: number | null; ask: number | null;
  bidQty: number | null; askQty: number | null; oiCall: number | null; oiPut: number | null;
}
const fmtNum = (v: number | null | undefined, digits = 2) =>
  v == null ? '—' : v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });

// Recorded-day demo contracts, named after the underlying the user typed: "<NAME> <strike> CE|PE" (value = token|label|type, token = the
// recorded option symbol whose prices are replayed).
function feedSymbols(name: string): ContractItem[] {
  return demoFeed.contracts().map((c) => {
    const label = `${name} ${c.strike} ${c.optionType}`;
    return { label, value: `${c.token}|${label}|${c.optionType}` };
  });
}

// `demo`: the anonymous demo page renders this same component (its provider supplies the same trading context). Differences: the
// contract list is the ANT-native /demo/symbols one (symbols.txt is Kite-format and not subscribable on ANT's feed), help bubbles
// explain the controls, the loss limit is the fixed demo one, and no order is ever real.
// `part`: render only Flash Trade or only Search & Buy (the trading page shows them in different places); unset = both (demo).
export default function OrderEntry({ demo, part }: { demo?: boolean; part?: 'flash' | 'search' }) {
  const showFlash = part !== 'search';
  const showSearch = part !== 'flash';
  const compactFlash = part === 'flash' && !demo;
  const { placeOrder, placeContractOrder, isOrderDisabled, placingOrder, totalPnL, orderError, clearError, locked, orderMode, index = 'NIFTY' } = useTrading();
  // Not yet known whether the server takes orders at the shown price: nothing is bought until it is.
  const buyDisabled = isOrderDisabled || orderMode === 'checking';
  const otherIndex = index === 'NIFTY' ? 'SENSEX' : 'NIFTY';
  const { user, isAdmin } = useAuth();
  const { mode: demoMode } = useDemoMode(); // demo only: 'feed' = recorded day replayed in the browser

  const [input, setInput] = useState('');
  const [symbols, setSymbols] = useState<ContractItem[]>([]);
  const [suggestions, setSuggestions] = useState<ContractItem[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState<ContractItem | null>(null);
  const [showDropdown, setShowDropdown] = useState(false);
  const [targetPoints, setTargetPoints] = useState('');
  const [stopLossPoints, setStopLossPoints] = useState('');
  const [defaultTargetPoints, setDefaultTargetPoints] = useState<number | null>(null);
  const [defaultStopLossPoints, setDefaultStopLossPoints] = useState<number | null>(null);
  const [showFlashSettings, setShowFlashSettings] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Mirrors the fallback chain manualBuyOnKite/manualBuyOnAnt apply server-side
  // when target/completeStop are omitted: the user's own override, else
  // config.yml's global settings.manualTarget/manualCompleteStop - so the
  // placeholder shows the real value that will be used, not a vague "(default)".
  useEffect(() => {
    if (demo) return; // the demo never applies a fallback target/stop: a blank box places the trade with neither
    apiFetch('/config')
      .then(res => (res.ok ? res.json() : null)) // /config is admin-only: a trader just gets no placeholder hint
      .then(data => {
        if (!data) return;
        setDefaultTargetPoints(data?.settings?.manualTarget ?? null);
        setDefaultStopLossPoints(data?.settings?.manualCompleteStop ?? null);
      })
      .catch(err => console.error('Failed to load config:', err));
  }, [demo]);

  const effectiveDefaultTarget = demo ? null : (user?.manualTarget ?? user?.defaultManualTarget ?? defaultTargetPoints);
  const effectiveDefaultStopLoss = demo ? null : (user?.manualCompleteStop ?? user?.defaultManualCompleteStop ?? defaultStopLossPoints);

  // Load symbols list once. Expiry filtering happens server-side now, at
  // generation time (see frontend/update-symbols.sh, which filters Kite's real
  // `expiry` date column) - a client-side regex can't reliably parse
  // Kite's trading symbols the way it could Shoonya's, since Kite uses
  // two different encodings depending on expiry type (e.g. monthly
  // NIFTY26AUG24100CE vs weekly NIFTY2690124100CE).
  useEffect(() => {
    if (demo && demoMode === 'checking') return;
    if (demo && demoMode === 'feed') {
      demoFeed.load()
        .then(() => setSymbols(feedSymbols('NIFTY')))
        .catch((err) => console.error('Failed to load demo contracts:', err));
      return;
    }
    if (demo) {
      apiFetch('/demo/symbols?symbol=NIFTY')
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
        .then((data: AntOption[]) => {
          if (Array.isArray(data)) setSymbols(data.map((o) => ({ label: o.tradingSymbol, value: `${o.token}|${o.tradingSymbol}|${o.optionType}` })));
        })
        .catch((err) => console.error('Failed to load demo symbols:', err));
      return;
    }
    apiFetch(import.meta.env.BASE_URL + 'symbols.txt')
      .then(res => res.text())
      .then(text => {
        const lines = text.split('\n').filter(l => l.trim());
        lines.sort();
        setSymbols(lines.map((l) => ({ label: l, value: l })));
      })
      .catch(err => console.error('Failed to load symbols:', err));
  }, [demo, demoMode]);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Live figures for the selected contract, refreshed every 5 s while it stays selected. The server throttles ANT's OHLC call, so
  // the poll interval is the only load this adds. Demo mode has no login, so it gets no panel.
  const [quote, setQuote] = useState<ContractQuote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    if (demo || !selectedSymbol) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await apiFetch(`/order/contract-quote?contract=${encodeURIComponent(selectedSymbol.value)}`);
        const body = await res.json();
        if (cancelled) return;
        if (!res.ok) { setQuoteError(body?.error ?? `status ${res.status}`); return; }
        setQuote(body as ContractQuote);
        setQuoteError(null);
      } catch (err) {
        if (!cancelled) setQuoteError('Quote unavailable');
      }
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [selectedSymbol, demo]);

  // The picked contract's live price comes over the page's price stream.
  const setSearchContract = locked?.setSearchContract;
  const searchContract = showSearch && locked ? selectedSymbol?.value ?? null : null;
  useEffect(() => {
    if (!showSearch || !setSearchContract) return;
    setSearchContract(searchContract);
  }, [searchContract, showSearch, !!setSearchContract]);

  // After an index switch, a contract of the other index must not stay selected (or listed).
  useEffect(() => {
    setShowDropdown(false);
    setSuggestions([]);
    if (selectedSymbol?.value.startsWith(`${otherIndex}_`) || input.startsWith(otherIndex)) {
      setSelectedSymbol(null);
      setInput('');
    }
  }, [index]);

  const handleInputChange = (value: string) => {
    const upper = value.toUpperCase();
    setInput(upper);
    setSelectedSymbol(null);

    // Recorded-day demo: whatever underlying the user types (TCS, RELIANCE, ...) plays the same recorded NIFTY option prices.
    const pool = demo && demoMode === 'feed' ? feedSymbols(upper.match(/^[A-Z][A-Z0-9&-]{1,}/)?.[0] ?? 'NIFTY') : symbols;
    // With the index switch on the page, the other index's contracts are listed only after switching to it.
    const matches = matchSymbols(upper, orderMode === 'locked' ? pool.filter((s) => !s.value.startsWith(`${otherIndex}_`)) : pool, (s) => s.label);
    setSuggestions(matches);
    setShowDropdown(matches.length > 0);
  };

  const handleSelect = (item: ContractItem) => {
    setInput(item.label);
    setSelectedSymbol(item);
    setShowDropdown(false);
  };

  // Hourly trade limit (settings.maxTradesPerHour, enforced by the server on every buy): while this hour's trades have reached it, Flash Trade is
  // covered by a panel and its Up / Down buttons are disabled. Re-read every 15 s, after each order finishes, and right when the next hour starts.
  // Admins are exempt (the server answers "not reached" for them); the demo has no limit.
  const [hourLimit, setHourLimit] = useState<{ title: string; text: string } | null>(null);
  // A chime when the server reports the limit lifted (reached -> free): not when the page opens free, nor when the panel goes for another reason (end of "use as").
  const wasLimited = useRef(false);
  useEffect(() => {
    if (demo || !showFlash || isAdmin) { wasLimited.current = false; setHourLimit(null); return; }
    let cancelled = false;
    let hourTimer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const res = await apiFetch('/order/trade-limit-status');
        if (!res.ok || cancelled) return; // unknown: leave the panel as it was (the server still refuses an over-limit buy)
        const body = await res.json();
        if (cancelled) return;
        const outside = !!body?.outsideWindow;
        const reached = outside || !!body?.hourlyLimitReached;
        if (wasLimited.current && !reached) playNotifySound();
        wasLimited.current = reached;
        // Outside the trading window wins over the hourly limit (one panel, one message).
        setHourLimit(outside ? { title: 'Trading is closed', text: String(body.windowMessage ?? 'Outside the trading window') }
          : reached ? { title: 'Hourly trade limit reached', text: body.closedForDay ? 'Trading is closed for the day.' : body.nextHour ? `Your next trade can start at ${body.nextHour} IST.` : String(body.message ?? 'Hourly trade limit reached') } : null);
        if (hourTimer) clearTimeout(hourTimer);
        const wait = Number(body?.nextHourAt) - Date.now();
        if (wait > 0 && wait < 3_700_000) hourTimer = setTimeout(load, wait + 1000);
      } catch {
        // network error: keep the current state, the next poll retries
      }
    };
    void load();
    const timer = setInterval(load, 15_000);
    return () => { cancelled = true; clearInterval(timer); if (hourTimer) clearTimeout(hourTimer); };
  }, [demo, showFlash, isAdmin, placingOrder]);

  // The price on the Buy button for the picked contract: what a click sends as the limit.
  const shownContract = locked && selectedSymbol && locked.searchQuote?.contract === selectedSymbol.value ? locked.searchQuote : null;

  const handleContractBuy = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedSymbol || orderMode === 'checking') return;
    const shown = shownContract; // captured at the click
    if (locked && !shown) return;
    // Points must be positive finite numbers (a negative/zero value would put the target/stop on the wrong side).
    const { target: tp, stopLoss: sl, error } = parsePoints(targetPoints, stopLossPoints);
    if (error) {
      window.alert(error);
      return;
    }
    // Keep the selection if the order was rejected, so the user can correct and retry.
    const ok = locked && shown ? await locked.buyContract(shown, tp, sl) : await placeContractOrder(selectedSymbol.value, tp, sl);
    if (ok) {
      setInput('');
      setSelectedSymbol(null);
    }
  };

  const handleTrendBuy = async (right: 'call' | 'put') => {
    await placeOrder(right);
  };

  // A Beginner's click sends the direction only: the server picks the strike it can afford (src/beginnerBuy.ts), so no price is shown.
  const beginner = !demo && !!user && user.role !== 'admin' && user.role !== 'contractor' && user.proficiencyLevel !== 'advanced';
  // Otherwise, in locked mode the click buys exactly the contract priced for this button, at that price (shown on hover only).
  const flashButton = (right: 'call' | 'put') => {
    const label = right === 'call' ? 'Up' : 'Down';
    const priced = !!locked && !beginner;
    const shown = priced ? locked!.flash[right] : null;
    return (
      <Button
        variant={right === 'call' ? 'success' : 'danger'}
        disabled={buyDisabled || !!hourLimit || (priced ? !shown : beginner && placingOrder)}
        title={shown ? `Limit buy at ₹${shown.price.toFixed(2)}` : undefined}
        style={locked ? { minWidth: 150 } : undefined}
        onClick={() => { if (hourLimit) return; if (!priced) void handleTrendBuy(right); else if (shown) void locked!.buyFlash(right, shown); }}
      >
        {placingOrder ? <Spinner animation="border" size="sm" /> : <span className="fw-bold">{label}</span>}
      </Button>
    );
  };

  const lossExceeded = totalPnL <= -(demo ? DEMO_MAX_LOSS : (user?.lossLimit ?? 15000));

  return (
    <div>
      {showFlash && (<>
      {/* Section A: Flash Trade */}
      {/* On the trading page (part="flash") just the Up / Down row: no box, legend or heading. The demo keeps its boxed Flash Trade. */}
      <fieldset style={compactFlash ? { border: 0, padding: 0, marginBottom: 8, position: 'relative', minHeight: hourLimit ? 64 : undefined } : { border: '1px solid var(--bs-border-color)', borderRadius: 8, padding: '12px 16px', marginBottom: 16, position: 'relative' }}>
        {!compactFlash && <legend
          className="fw-bold text-muted d-inline-flex align-items-center"
          style={{ width: 'auto', float: 'none', padding: '0 6px', fontSize: '1rem', marginBottom: 8 }}
        >
          Flash Trade
          {demo && <DemoHelpTip text="One-click demo trade: Up buys the at-the-money NIFTY Call, Down buys the at-the-money Put. The position starts pending and fills once a live price is received - no real order is ever placed." />}
        </legend>}
        {hourLimit && (
          // Covers the whole Flash Trade box so Up / Down cannot be clicked (they are disabled as well).
          <div
            role="alert"
            data-testid="hourly-limit-panel"
            className="d-flex flex-column align-items-center justify-content-center text-center"
            style={{ position: 'absolute', inset: 0, zIndex: 2, borderRadius: 8, padding: '8px 12px', background: 'rgba(var(--bs-body-bg-rgb), 0.92)', border: '1px solid var(--bs-warning)', cursor: 'not-allowed' }}
          >
            <div className="fw-bold text-warning-emphasis">{hourLimit.title}</div>
            <div className="small text-muted">{hourLimit.text}</div>
          </div>
        )}
        <div className="d-flex align-items-center gap-2 flex-wrap">
          {flashButton('call')}
          {flashButton('put')}
          {!compactFlash && (
            <small className="text-muted" style={{ fontSize: '0.75rem' }}>
              Predict the trend {demo ? '(demo)' : ''}
            </small>
          )}
          {!demo && (
            <Button variant="link" size="sm" className="p-0" onClick={() => setShowFlashSettings(true)}>
              Settings
            </Button>
          )}
        </div>
        {!demo && orderMode === 'market' && <div className="text-muted mt-1" style={{ fontSize: '0.75rem' }}>Orders are placed at the market price.</div>}
        {!demo && orderMode === 'checking' && <div className="text-muted mt-1" style={{ fontSize: '0.75rem' }}>Connecting to the order service…</div>}
      </fieldset>
      {!demo && (
        <FlashSettingsModal show={showFlashSettings} onHide={() => setShowFlashSettings(false)}
          defaultTarget={defaultTargetPoints} defaultStopLoss={defaultStopLossPoints}
          livePrices={[locked?.flash.call?.price, locked?.flash.put?.price].filter((p): p is number => p !== undefined)} />
      )}

      </>)}

      {showSearch && (<>
      {/* Section B: Symbol Search */}
      <fieldset style={{ border: '1px solid var(--bs-border-color)', borderRadius: 8, padding: '12px 16px', marginBottom: 16 }}>
        <legend
          className="fw-bold text-muted d-inline-flex align-items-center"
          style={{ width: 'auto', float: 'none', padding: '0 6px', fontSize: '1rem', marginBottom: 8 }}
        >
          Search &amp; Buy
          {demo && <DemoHelpTip text={`Type at least ${SYMBOL_SEARCH_MIN_CHARS} characters to search NIFTY option contracts, pick one from the list, optionally set target/stop-loss points, then click Buy. Like Flash Trade, the position fills once a live price is received.`} />}
        </legend>
        <div ref={dropdownRef} style={{ position: 'relative' }}>
          <form onSubmit={handleContractBuy}>
            <InputGroup>
              <Form.Control
                type="text"
                placeholder={demo ? 'e.g. NIFTY 24100 CE' : index === 'SENSEX' ? 'e.g. SENSEX_80000_CE' : 'e.g. NIFTY_24100_CE'}
                value={input}
                onChange={(e) => handleInputChange(e.target.value)}
                disabled={isOrderDisabled}
              />
              <Button
                variant="success"
                type="submit"
                disabled={buyDisabled || !selectedSymbol || (!!locked && !shownContract)}
              >
                {placingOrder ? <Spinner animation="border" size="sm" /> : shownContract ? `Buy @ ₹${shownContract.price.toFixed(2)}` : locked && selectedSymbol ? 'Waiting for price…' : 'Buy'}
              </Button>
            </InputGroup>
            <div className="d-flex gap-2 mt-2">
              <Form.Control
                type="number"
                size="sm"
                placeholder={effectiveDefaultTarget != null ? `Target pts (default: ${effectiveDefaultTarget})` : 'Target pts'}
                value={targetPoints}
                onChange={(e) => setTargetPoints(e.target.value)}
                disabled={isOrderDisabled}
              />
              <Form.Control
                type="number"
                size="sm"
                placeholder={effectiveDefaultStopLoss != null ? `Stop-loss pts (default: ${effectiveDefaultStopLoss})` : 'Stop-loss pts'}
                value={stopLossPoints}
                onChange={(e) => setStopLossPoints(e.target.value)}
                disabled={isOrderDisabled}
              />
            </div>
          </form>

          {showDropdown && (
            <ListGroup
              style={{
                position: 'absolute',
                zIndex: 1000,
                width: '100%',
                maxHeight: 300,
                overflowY: 'auto',
              }}
            >
              {suggestions.map(item => (
                <ListGroup.Item
                  key={item.value}
                  action
                  onClick={() => handleSelect(item)}
                  style={{ cursor: 'pointer' }}
                >
                  {item.label}
                </ListGroup.Item>
              ))}
            </ListGroup>
          )}
        </div>
      </fieldset>

      {!demo && selectedSymbol && (
        <div className="mb-3 px-3 py-2 rounded border small" style={{ borderColor: 'var(--bs-border-color)' }}>
          <div className="d-flex justify-content-between mb-1">
            <span className="fw-semibold">{selectedSymbol.label}</span>
            {quote && <span className="text-muted">{quote.tradingSymbol} · {new Date(quote.fetchedAt).toLocaleTimeString('en-IN')}</span>}
          </div>
          {quoteError && <div className="text-danger">{orderErrorText(quoteError, isAdmin)}</div>}
          {!quote && !quoteError && <div className="text-muted">Loading quote…</div>}
          {quote && (
            <>
              <div className="row row-cols-2 row-cols-sm-4 g-2">
                {([
                  ['Strike', fmtNum(quote.strike, 0)],
                  ['Type', quote.optionType === 'CE' ? 'CE (Call)' : 'PE (Put)'],
                  ['Expiry', quote.expiry ? new Date(quote.expiry + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'],
                  ['Lot size', fmtNum(quote.lotSize, 0)],
                  ['Price (LTP)', fmtNum(shownContract?.price ?? quote.ltp)],
                  ['High', fmtNum(quote.high)],
                  ['Low', fmtNum(quote.low)],
                  ['Buy qty', fmtNum(quote.bidQty, 0)],
                  ['Sell qty', fmtNum(quote.askQty, 0)],
                  ['OI put', fmtNum(quote.oiPut, 0)],
                  ['OI call', fmtNum(quote.oiCall, 0)],
                  ['Bid', fmtNum(quote.bid)],
                  ['Ask', fmtNum(quote.ask)],
                  ['Open', fmtNum(quote.open)],
                  ['VWAP', fmtNum(quote.vwap)],
                  ['Volume', fmtNum(quote.volume, 0)],
                ] as [string, string][]).map(([label, value]) => (
                  <div key={label}>
                    <div className="text-muted">{label}</div>
                    <div className="fw-semibold">{value}</div>
                  </div>
                ))}
              </div>
              <div className="text-muted mt-1">Buy qty / Sell qty = best bid / ask quantity. OI put / call = open interest at this strike.</div>
            </>
          )}
        </div>
      )}

      </>)}

      {orderError && (
        <Alert variant="danger" className="mt-2 py-2" dismissible onClose={clearError}>
          {orderErrorText(orderError, isAdmin)}
        </Alert>
      )}
      {lossExceeded && (
        <small className="text-danger mt-1 d-block">
          Maximum loss limit reached. Orders are disabled.
        </small>
      )}
    </div>
  );
}
