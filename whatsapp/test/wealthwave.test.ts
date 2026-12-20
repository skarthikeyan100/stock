import { describe, expect, it } from 'vitest';
import { buildBuyUrl, parseWealthwave } from '../src/wealthwave.js';

const signal = `Hi KARTHIKEYAN,

Important Update for your account.

Script : Nifty 8th Dec 25550 PE
Action : Buy
Entry Price : 120 (breakout confirmation)

Targets:
       Target 1 : 140
       Target 2 : 158

Stop loss : 100

Regards,
Team Wealthwave Research
SEBI RA INH000023764`;

describe('parseWealthwave', () => {
  it('extracts index, side, strike, entry and points from a breakout confirmation call', () => {
    expect(parseWealthwave(signal)).toEqual({ index: 'NIFTY', right: 'put', strikePrice: 25550, price: 120, target: 20, completeStop: 20 });
  });

  it('maps CE to call', () => {
    expect(parseWealthwave(signal.replace('25550 PE', '25600 CE'))?.right).toBe('call');
  });

  it.each(['Bank Nifty', 'Nifty Bank', 'BankNifty', 'Fin Nifty', 'Midcap Nifty', 'Sensex'])('ignores %s: only NIFTY is traded', (name) => {
    expect(parseWealthwave(signal.replace('Script : Nifty', `Script : ${name}`))).toBeNull();
  });

  it('ignores a message that contains Achieved', () => {
    expect(parseWealthwave(signal.replace('Action : Buy', 'Target 1 Achieved'))).toBeNull();
  });

  it('ignores a message without the breakout confirmation keyword', () => {
    expect(parseWealthwave(signal.replace('(breakout confirmation)', ''))).toBeNull();
  });

  it('returns null when a field is missing', () => {
    expect(parseWealthwave(signal.replace('Stop loss : 100', ''))).toBeNull();
  });

  it('returns null when the target is not above entry', () => {
    expect(parseWealthwave(signal.replace('Target 1 : 140', 'Target 1 : 110'))).toBeNull();
  });
});

describe('buildBuyUrl', () => {
  it('builds the icici strategies/recommendation query for the sample call', () => {
    const buy = parseWealthwave(signal)!;
    expect(buildBuyUrl('http://localhost:3000/strategies/recommendation', buy)).toBe(
      'http://localhost:3000/strategies/recommendation?index=NIFTY&right=put&strikePrice=25550&price=120&target=20&completeStop=20',
    );
  });
});
