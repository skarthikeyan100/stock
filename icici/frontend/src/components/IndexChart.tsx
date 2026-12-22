import { useEffect, useRef, useState } from 'react';
import { Button, ButtonGroup } from 'react-bootstrap';
import type { PageIndex } from '../context/useLockedOrders';
import type { IndexPoint } from '../hooks/useIndexQuote';

const WINDOWS = [60, 300, 600] as const; // seconds: 1m / 5m / 10m
type ChartWindow = (typeof WINDOWS)[number];
const STORAGE_KEY = 'chartWindow';

function savedWindow(): ChartWindow {
  let n = 0;
  try { n = Number(localStorage.getItem(STORAGE_KEY)); } catch { /* storage blocked (some mobile browsers): the default window */ }
  return (WINDOWS as readonly number[]).includes(n) ? (n as ChartWindow) : 300;
}

const UP = '#198754';
const DOWN = '#dc3545';
const fmt = (n: number) => n.toFixed(2);
const signed = (n: number) => `${n >= 0 ? '▲ +' : '▼ '}${fmt(n)}`;
const timeLabel = (t: number) => new Date(t).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

/**
 * The index's last 1 / 5 / 10 minutes as a tick line above Flash Trade, with the NIFTY / SENSEX switch, the window buttons and the move within the window
 * overlaid. The window ends at the newest point (after the close: the session's last minutes). Plain canvas, redrawn on every point,
 * resize and theme switch.
 */
// `onSelect`: given, the NIFTY / SENSEX switch is overlaid top-left on the chart (the top bar shows the live price and change).
export default function IndexChart({ index, points, onSelect }: { index: PageIndex; points: IndexPoint[]; onSelect?: (index: PageIndex) => void }) {
  const [win, setWin] = useState<ChartWindow>(savedWindow);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [themeTick, setThemeTick] = useState(0);

  const chooseWindow = (w: ChartWindow) => {
    setWin(w);
    try { localStorage.setItem(STORAGE_KEY, String(w)); } catch { /* storage blocked: the choice lasts for this page only */ }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => setSize({ w: canvas.clientWidth, h: canvas.clientHeight });
    measure();
    // An old mobile browser without ResizeObserver still draws at the measured size (and redraws on a window resize).
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(canvas);
    if (!ro) window.addEventListener('resize', measure);
    const mo = new MutationObserver(() => setThemeTick((n) => n + 1));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-bs-theme'] });
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure); mo.disconnect(); };
  }, []);

  const last = points[points.length - 1];
  const t1 = last?.t ?? 0;
  const t0 = t1 - win * 1000;
  const shown = last ? points.filter((p) => p.t >= t0) : [];
  const move = shown.length >= 2 ? shown[shown.length - 1].ltp - shown[0].ltp : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !size.w || !size.h) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try { ctx = canvas.getContext('2d'); } catch { /* no canvas: the chart stays blank, the page still renders */ }
    if (!ctx) return;
    try {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.w * dpr);
    canvas.height = Math.round(size.h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = size.w;
    const H = size.h;
    ctx.clearRect(0, 0, W, H);
    if (shown.length < 2) return;

    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue('--bs-secondary-color').trim() || '#6c757d';
    const grid = css.getPropertyValue('--bs-border-color-translucent').trim() || 'rgba(0,0,0,.1)';
    const col = (move ?? 0) >= 0 ? UP : DOWN;

    let lo = Infinity;
    let hi = -Infinity;
    for (const p of shown) { if (p.ltp < lo) lo = p.ltp; if (p.ltp > hi) hi = p.ltp; }
    const pad = (hi - lo) * 0.15 || 1;
    lo -= pad;
    hi += pad;
    const R = 64; // price axis
    const T = 44; // room for the overlay row
    const B = 20; // time axis
    const X = (t: number) => ((t - t0) / (t1 - t0)) * (W - R);
    const Y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);

    ctx.font = '10px system-ui, sans-serif';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4;
      const y = Y(v);
      ctx.strokeStyle = grid;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - R, y); ctx.stroke();
      ctx.fillStyle = muted;
      ctx.fillText(fmt(v), W - R + 4, y + 3);
    }
    const labels = W < 420 ? 2 : 4;
    for (let i = 0; i <= labels; i++) {
      const t = t0 + ((t1 - t0) * i) / labels;
      ctx.fillStyle = muted;
      ctx.fillText(timeLabel(t), Math.max(0, Math.min(X(t) - 22, W - R - 50)), H - 5);
    }

    const trace = () => {
      ctx.beginPath();
      shown.forEach((p, i) => (i ? ctx.lineTo(X(p.t), Y(p.ltp)) : ctx.moveTo(X(p.t), Y(p.ltp))));
    };
    const g = ctx.createLinearGradient(0, T, 0, H - B);
    g.addColorStop(0, `${col}40`);
    g.addColorStop(1, `${col}00`);
    trace();
    ctx.lineTo(X(shown[shown.length - 1].t), H - B);
    ctx.lineTo(X(shown[0].t), H - B);
    ctx.fillStyle = g;
    ctx.fill();
    trace();
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.6;
    ctx.stroke();
    } catch (err) { console.error('[IndexChart] draw failed:', err); }
  }, [shown, size, themeTick, t0, t1, move]);

  const label = index === 'SENSEX' ? 'SENSEX' : 'NIFTY 50';
  return (
    <div className="index-chart">
      <canvas ref={canvasRef} aria-label={`${label} price, last ${win / 60} minutes`} role="img" />
      {onSelect && (
        <div className="index-chart-ov index-chart-ov-left">
          <ButtonGroup size="sm" aria-label="Index to trade">
            {(['NIFTY', 'SENSEX'] as const).map((i) => (
              <Button key={i} variant={i === index ? 'primary' : 'outline-secondary'} aria-pressed={i === index} className="ticker-switch" onClick={() => onSelect(i)}>
                {i}
              </Button>
            ))}
          </ButtonGroup>
        </div>
      )}
      <div className="index-chart-ov index-chart-ov-right">
        {move !== null && (
          <span className="index-chart-small index-chart-move">
            <span className="ticker-label">{win / 60}m</span>{' '}
            <span className={move >= 0 ? 'ticker-up' : 'ticker-down'}>{signed(move)}</span>
          </span>
        )}
        <ButtonGroup size="sm" aria-label="Chart window">
          {WINDOWS.map((w) => (
            <Button key={w} variant={w === win ? 'primary' : 'outline-secondary'} aria-pressed={w === win} className="ticker-switch" onClick={() => chooseWindow(w)}>
              {w / 60}m
            </Button>
          ))}
        </ButtonGroup>
      </div>
      {shown.length < 2 && <div className="index-chart-empty">Waiting for ticks…</div>}
    </div>
  );
}
