// Parses a Wealthwave Research call ("Script : Nifty 8th Dec 25550 PE", "Entry Price : 120 (breakout confirmation)", ...) into a buy.

export interface WealthwaveBuy {
  index: 'NIFTY';
  right: 'call' | 'put';
  strikePrice: number;
  price: number;
  target: number;
  completeStop: number;
}

function number(text: string, pattern: RegExp): number | undefined {
  const value = Number(text.match(pattern)?.[1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

// Only a fresh "breakout confirmation" call is a buy; an "Achieved" message reports a result, not a call.
export function parseWealthwave(text: string): WealthwaveBuy | null {
  if (!/breakout confirmation/i.test(text) || /achieved/i.test(text)) return null;

  const script = text.match(/^\s*Script\s*:\s*(.+)$/im)?.[1] ?? '';
  const strike = script.match(/\b(\d{3,6})\s+(CE|PE)\b/i);
  const entry = number(text, /Entry\s*Price\s*:\s*([\d.]+)/i);
  const target1 = number(text, /Target\s*1\s*:\s*([\d.]+)/i);
  const stop = number(text, /Stop\s*loss\s*:\s*([\d.]+)/i);
  // NIFTY only: the name is followed by the date or strike, which leaves out Bank Nifty, Nifty Bank, Fin Nifty and the rest.
  if (!/^nifty\s+\d/i.test(script)) return null;
  if (!strike || entry === undefined || target1 === undefined || stop === undefined) return null;

  const target = Math.round((target1 - entry) * 100) / 100;
  const completeStop = Math.round((entry - stop) * 100) / 100;
  if (target <= 0 || completeStop <= 0) return null;

  return {
    index: 'NIFTY',
    right: strike[2].toUpperCase() === 'CE' ? 'call' : 'put',
    strikePrice: Number(strike[1]),
    price: entry,
    target,
    completeStop,
  };
}

/** The icici recommendation API URL for a parsed call. Expiry is not sent: icici has no expiry parameter. */
export function buildBuyUrl(base: string, buy: WealthwaveBuy): string {
  const url = new URL(base);
  url.search = new URLSearchParams({
    index: buy.index,
    right: buy.right,
    strikePrice: String(buy.strikePrice),
    price: String(buy.price),
    target: String(buy.target),
    completeStop: String(buy.completeStop),
  }).toString();
  return url.toString();
}
