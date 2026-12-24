import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageIndex } from '../context/useLockedOrders';
import { useEventSource } from './useEventSource';

export interface NiftyQuote {
  ltp: number;
  ltt: string;
  open: number;
  high: number;
  low: number;
  change: number;
  changePercent: number;
}

/** One chart point per second; t = epoch ms on the server's clock. */
export interface IndexPoint { t: number; ltp: number }

export const CHART_HISTORY_MS = 10 * 60 * 1000;
/** Coming back to the page fires several events at once (visibilitychange, focus, pageshow): one history load per this gap. */
const RESUME_RELOAD_GAP_MS = 2000;

/** Parses one /niftystream or /niftystream/sensex message into the index's quote (null when it carries no quote for that index). */
export function parseIndexMessage(index: PageIndex, raw: string): NiftyQuote | null {
  const data = JSON.parse(raw);
  if (index === 'SENSEX') {
    const s = data.sensex;
    if (!s) return null;
    const ltp = Number(s.ltp);
    // The SENSEX feed carries the day's change in percent only.
    const pct = Number(s.changePercent);
    const change = Number.isFinite(pct) ? ltp - ltp / (1 + pct / 100) : NaN;
    return { ltp, ltt: s.ltt, open: 0, high: 0, low: 0, change, changePercent: pct };
  }
  return data.nifty ?? data;
}

/** Adds a point (a later point in the same second replaces it) and drops points over 10 min older than the newest. */
function addPoint(points: IndexPoint[], p: IndexPoint): IndexPoint[] {
  const last = points[points.length - 1];
  let next: IndexPoint[];
  if (last && last.t === p.t) next = [...points.slice(0, -1), p];
  else if (!last || p.t > last.t) next = [...points, p];
  else return points;
  const cutoff = p.t - CHART_HISTORY_MS;
  const drop = next.findIndex((q) => q.t >= cutoff);
  return drop > 0 ? next.slice(drop) : next;
}

/**
 * The trading page's index quote and chart points from one stream: the server's last 10 min (GET /niftystream/history) on open, on an
 * index switch, on every reconnect and when the page is looked at again (fills what was missed while the stream was down or the page
 * was in the background), then each live tick as a point per second.
 * Live points are stamped with the server's clock (the history response's Date header gives the offset) so they line up with the history.
 */
export function useIndexQuote(index: PageIndex): { quote: NiftyQuote | null; points: IndexPoint[] } {
  const streamUrl = index === 'SENSEX' ? '/niftystream/sensex' : '/niftystream';
  // Both carry their index: after a switch the old index's values are never shown under the new label.
  const [quoteState, setQuoteState] = useState<{ index: PageIndex; quote: NiftyQuote } | null>(null);
  const [series, setSeries] = useState<{ index: PageIndex; points: IndexPoint[] }>({ index, points: [] });
  const clockOffset = useRef(0); // server clock - this device's clock, ms
  const indexRef = useRef(index);
  indexRef.current = index;
  const lastLoadAt = useRef(0);
  const loadSeq = useRef(0);
  const appliedSeq = useRef(0); // a slow older response never overwrites a newer one

  const loadHistory = useCallback(() => {
    const want = index;
    const seq = ++loadSeq.current;
    lastLoadAt.current = Date.now();
    fetch(`/niftystream/history?index=${want}`, { credentials: 'include', cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok || seq < appliedSeq.current) return;
        const date = Date.parse(res.headers.get('Date') ?? '');
        if (Number.isFinite(date)) clockOffset.current = date - Date.now();
        const body = await res.json();
        if (seq < appliedSeq.current || indexRef.current !== want || !Array.isArray(body?.points)) return;
        appliedSeq.current = seq;
        const history: IndexPoint[] = body.points.filter((p: any) => Number.isFinite(p?.t) && Number.isFinite(p?.ltp));
        setSeries((cur) => {
          // Live points newer than the history's last second are kept after it.
          const live = cur.index === want ? cur.points.filter((p) => !history.length || p.t > history[history.length - 1].t) : [];
          let points = history;
          for (const p of live) points = addPoint(points, p);
          return { index: want, points };
        });
      })
      .catch((err) => console.error('[useIndexQuote] history failed to load:', err));
  }, [index]);

  useEffect(() => {
    setSeries({ index, points: [] });
    loadHistory();
  }, [index, loadHistory]);

  // A background page can miss ticks (or get them late, stamped with their arrival time) while the stream stays open, so no reconnect
  // reloads the history: it is reloaded on coming back, and replaces every point up to its last second.
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastLoadAt.current < RESUME_RELOAD_GAP_MS) return;
      loadHistory();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume); // back/forward cache restore
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [loadHistory]);

  // The server replays its last quote as the first message of every connection, even hours after the close: it updates the quote
  // but is no chart point (stamped now, it would push the whole history out of the window). The history already holds it.
  const replayPending = useRef(true);
  useEventSource(streamUrl, {
    onOpen: () => { replayPending.current = true; loadHistory(); },
    onMessage: (e) => {
      try {
        const quote = parseIndexMessage(index, e.data);
        if (!quote) return;
        setQuoteState({ index, quote });
        if (replayPending.current) { replayPending.current = false; return; }
        const ltp = Number(quote.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        const t = Math.floor((Date.now() + clockOffset.current) / 1000) * 1000;
        setSeries((cur) => (cur.index === index ? { index, points: addPoint(cur.points, { t, ltp }) } : cur));
      } catch (err) {
        console.error('[useIndexQuote] bad stream message:', err);
      }
    },
  });

  return {
    quote: quoteState && quoteState.index === index ? quoteState.quote : null,
    points: series.index === index ? series.points : [],
  };
}
