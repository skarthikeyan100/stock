/**
 * Two replay-time substitutions for what the live strategies read from the outside world, installed once by the backtest:
 *  - the entry signal's order-book surplus (ContractSelection.getDirectionBySurplus reads live depth over the data link): here it is
 *    tbq - tsq of the latest recorded tick of the CE at the strike at or above spot and of the PE at the strike at or below it;
 *  - settings.entryStartTime: util/entryStart skips it under MOCK_BROKER, which would let a strategy enter from 09:15 in replay while it
 *    waits for the start time live.
 */
import ContractSelection from '../../strategy/ContractSelection';
import { OptionTick, ContractInfo, contractKey } from '../backtestCsvUtils';

type Series = Array<[number, number]>; // [ltt ms, tbq - tsq], sorted by time
let series = new Map<string, Series>();   // contractKey(strike, right) -> surplus series of the contract the replay trades

// Called per day with that day's ticks: the surplus series, one per contract, from the ticks already parsed for the replay.
export function loadSurplus(ticks: OptionTick[], dir: Map<string, ContractInfo>): void {
    series = new Map();
    for (const t of ticks) {
        if (t.tbq === undefined || t.tsq === undefined) continue;
        const key = contractKey(t.strike, t.optionType);
        if (dir.get(key)?.tsym !== t.tsym) continue; // the replay trades one tsym per strike+right (see buildContractDirectory)
        let rows = series.get(key);
        if (!rows) series.set(key, (rows = []));
        rows.push([t.ltt, t.tbq - t.tsq]);
    }
}

function surplusAt(key: string, now: number): number | null {
    const rows = series.get(key);
    if (!rows) return null;
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= now) lo = mid + 1; else hi = mid; }
    return lo ? rows[lo - 1][1] : null;
}

export function installHooks(): void {
    (ContractSelection.prototype as any).getDirectionBySurplus = async function (_index: string, spot: number, step: number) {
        const now = Date.now();
        const ceStrike = Math.ceil(spot / step) * step, peStrike = Math.floor(spot / step) * step;
        const ce = surplusAt(contractKey(ceStrike, 'CE'), now), pe = surplusAt(contractKey(peStrike, 'PE'), now);
        const side = ce === null || pe === null ? null : ContractSelection.sideOfSurplus(ce, pe);
        return { side, ce, pe, ceStrike, peStrike, ceToken: '', peToken: '' };
    };

    const entry = require('../../util/entryStart');
    entry.isBeforeEntryStart = (fallback?: string, now: Date = new Date(Date.now())): boolean => {
        const v = entry.entryStartTime() ?? fallback;
        if (!v) return false;
        const [h, m] = v.split(':').map(Number);
        return now.getHours() * 60 + now.getMinutes() < h * 60 + m;
    };
}
