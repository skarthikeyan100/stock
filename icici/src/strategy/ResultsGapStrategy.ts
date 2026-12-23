import fs from 'fs';
import path from 'path';
import moment from 'moment';
import Log from '../util/Log';
import { NiftyQuote, OptionQuote } from '../model/model';
import { Strategy } from './strategy';
import { localDayKey } from './dayKey';
import OrderClient from '../processes/strategies/OrderClient';
import ANT from '../ant/ANT';
import AntContractMaster from '../ant/AntContractMaster';
import { MOCK_BROKER } from '../constants';
import { normalizeBrokerList } from '../util/brokerName';

// Results-day gap rule on Nifty 100 stock options (docs/specs/SPEC-results-day-gap.md). PAPER ONLY for now.
//   Signal:    a stock opens with |gap| >= gapMultiple x its 20-day average daily range.
//   Direction: first session after its results -> with the gap (up = CE, down = PE); any other day -> against it (up = PE, down = CE).
//   Size:      maxInvestment is the total for the day, split equally over maxPositions; whole lots only, largest gap/range first.
//   Exit:      squared off at exitTime the same day. No target or stop.
// The 20-day ranges and the results list come from data/results-gap/today.json, written each morning by scripts/results-gap-prep.py;
// without a file dated today nothing is bought.
const DIR = path.join(__dirname, '../../data/results-gap');
const INPUT = path.join(DIR, 'today.json');
const RETRY_MS = 15_000;

interface Leg { symbol: string; tsym: string; token: string; exchange: 'NFO'; quantity: number; ratio: number; status: 'buying' | 'open' | 'closed' | 'failed' }
interface State { date: string; legs: Leg[] }
export interface Signal { symbol: string; open: number; gap: number; ratio: number; right: 'CE' | 'PE'; results: boolean }

// Pure: the signals of the day, largest gap/range first.
export function signalsOf(stocks: Record<string, { range: number; results: boolean }>, quotes: Map<string, { open: number; prevClose: number }>, multiple: number): Signal[] {
    const out: Signal[] = [];
    for (const [symbol, q] of quotes) {
        const info = stocks[symbol];
        if (!info || !(info.range > 0) || !(q.open > 0) || !(q.prevClose > 0)) continue;
        const gap = ((q.open - q.prevClose) / q.prevClose) * 100;
        const ratio = Math.abs(gap) / info.range;
        if (gap === 0 || ratio < multiple) continue;
        const up = (gap > 0) === info.results; // follow on a results day, fade otherwise
        out.push({ symbol, open: q.open, gap, ratio, right: up ? 'CE' : 'PE', results: info.results });
    }
    return out.sort((a, b) => b.ratio - a.ratio);
}

export default class ResultsGapStrategy extends Strategy {
    private state: State = { date: '', legs: [] };
    private enteredDay = '';
    private busy = false;
    private lastAttemptAt = 0;

    constructor(userId?: string) {
        super(userId);
        this.enabled = this.instanceConfig().enabled;
        this.load();
        setInterval(() => { void this.exitDue(); }, 1000).unref(); // the exit is clock-driven, it does not wait for a tick
    }

    // Trades the open, before settings.tradingWindow starts; its own entryTime / exitTime are the window.
    receivesEvents(): boolean {
        return this.enabled && this.stateLoaded;
    }

    receive(_oldStats: any, _newStats: any) {}
    processOptionQuote(_quote: OptionQuote) {}

    private stateFile(): string { return path.join(DIR, `state.${this.userId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`); }
    private load(): void { try { this.state = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')); } catch { /* none yet */ } }
    private save(): void { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(this.stateFile(), JSON.stringify(this.state, null, 2)); }

    private paperOnly(): boolean {
        const brokers = this.instanceConfig().brokers;
        const list = Array.isArray(brokers) ? normalizeBrokerList(brokers) : [];
        return list.length === 1 && list[0] === 'paper';
    }

    protected now(): string { return moment().format('HH:mm'); }

    async processNiftyQuote(_quote: NiftyQuote): Promise<void> {
        const today = localDayKey();
        if (!this.enabled || this.busy || this.enteredDay === today || this.state.date === today) return;
        const config = this.instanceConfig() as any;
        const now = this.now();
        if (!MOCK_BROKER && (now < (config.entryTime || '09:16') || now >= (config.lastEntryTime || '09:25'))) return;
        if (Date.now() - this.lastAttemptAt < RETRY_MS) return;
        this.lastAttemptAt = Date.now();
        this.busy = true;
        try { await this.enter(today, config); } catch (e: any) { Log.log(`[${this.userId}] entry failed: ${e?.message ?? e}`); } finally { this.busy = false; }
    }

    private async enter(today: string, config: any): Promise<void> {
        if (!this.paperOnly()) { this.enteredDay = today; Log.log(`[${this.userId}] ALERT: only brokers: [paper] is supported - nothing bought`); return; }
        const maxInvestment = Number(config.maxInvestment);
        const maxPositions = Math.floor(Number(config.maxPositions));
        const multiple = Number(config.gapMultiple ?? 1.5);
        if (!(maxInvestment > 0) || !(maxPositions > 0) || !(multiple > 0)) { this.enteredDay = today; Log.log(`[${this.userId}] ALERT: maxInvestment, maxPositions and gapMultiple must be positive - nothing bought`); return; }

        let input: { date: string; stocks: Record<string, { range: number; results: boolean }> };
        try { input = JSON.parse(fs.readFileSync(INPUT, 'utf8')); } catch (e: any) { Log.log(`[${this.userId}] ALERT: cannot read ${INPUT} (${e?.message ?? e}) - run scripts/results-gap-prep.py`); return; }
        if (input.date !== today) { Log.log(`[${this.userId}] ALERT: ${INPUT} is for ${input.date}, not ${today} - nothing bought (run scripts/results-gap-prep.py)`); return; }

        const tokens = new Map<string, string>(); // token -> symbol
        for (const symbol of Object.keys(input.stocks)) {
            const found = AntContractMaster.getInstance().findEquityToken(symbol);
            if (found) tokens.set(found.token, symbol);
        }
        const ohlc = await ANT.getInstance().getOpenAndPrevClose([...tokens.keys()].map((token) => ({ exchange: 'NSE', token })));
        if (ohlc.size === 0) { Log.log(`[${this.userId}] no open / previous close yet - trying again`); return; }
        const quotes = new Map([...ohlc].filter(([token]) => tokens.has(token)).map(([token, q]) => [tokens.get(token)!, q]));
        const signals = signalsOf(input.stocks, quotes, multiple);
        Log.log(`[${this.userId}] ${quotes.size} stocks, ${signals.length} with gap >= ${multiple} x range: ` +
            signals.map((s) => `${s.symbol} ${s.gap.toFixed(2)}% (${s.ratio.toFixed(1)}x, ${s.results ? 'results' : 'no results'}) ${s.right}`).join(', '));

        const share = maxInvestment / maxPositions;
        const contracts = signals.flatMap((s) => {
            try { return [{ s, c: AntContractMaster.getInstance().findNearestStrikeOption(s.symbol, s.right, s.open) }]; }
            catch (e: any) { Log.log(`[${this.userId}] ${s.symbol}: no option contract (${e?.message ?? e})`); return []; }
        });
        const premiums = contracts.length ? await ANT.getInstance().getQuotes(contracts.map(({ c }) => ({ exchange: c.exch, token: c.token }))) : new Map<string, number>();

        const legs: Leg[] = [];
        for (const { s, c } of contracts) {
            if (legs.length >= maxPositions) break;
            const premium = premiums.get(c.token);
            const lot = parseInt(c.lotSize, 10);
            if (!(premium! > 0) || !(lot > 0)) { Log.log(`[${this.userId}] ${s.symbol} ${c.tradingSymbol}: no price - skipped`); continue; }
            const lots = Math.floor(share / (premium! * lot));
            if (lots < 1) { Log.log(`[${this.userId}] ${s.symbol} ${c.tradingSymbol}: one lot costs ${Math.round(premium! * lot)}, over the ${Math.round(share)} share - skipped`); continue; }
            legs.push({ symbol: s.symbol, tsym: c.tradingSymbol, token: c.token, exchange: 'NFO', quantity: lots * lot, ratio: s.ratio, status: 'buying' });
        }

        // Saved BEFORE any order: a restart never buys a second time, and the exit knows every contract that may be held.
        this.state = { date: today, legs };
        this.save();
        this.enteredDay = today;
        for (const leg of legs) {
            void OrderClient.getInstance().butterflyBuyLeg(this.userId, { broker: 'paper', tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: leg.quantity, exchange: leg.exchange })
                .then((trade) => {
                    if (leg.status === 'buying') leg.status = 'open';
                    Log.log(`[${this.userId}] BOUGHT ${leg.tsym} qty=${trade.quantity} @ ${trade.price}`);
                })
                .catch((e: any) => {
                    if (leg.status === 'buying') leg.status = 'failed';
                    Log.log(`[${this.userId}] buy ${leg.tsym} failed: ${e?.message ?? e}`);
                })
                .finally(() => this.save());
        }
    }

    // From exitTime on: cancel any buy still resting and sell what is held, retried until done.
    async exitDue(): Promise<void> {
        if (!this.enabled || !this.stateLoaded || this.busy) return;
        const config = this.instanceConfig() as any;
        const carried = this.state.date !== '' && this.state.date < localDayKey(); // a day that could not be closed: sell at once
        if (!carried && this.now() < (config.exitTime || '15:15')) return;
        const due = this.state.legs.filter((l) => l.status === 'open' || l.status === 'buying');
        if (!due.length || Date.now() - this.lastAttemptAt < RETRY_MS) return;
        this.lastAttemptAt = Date.now();
        this.busy = true;
        try {
            for (const leg of due) {
                try {
                    await OrderClient.getInstance().cancelRestingLimitBuys(this.userId, { tradingSymbol: leg.tsym, broker: 'paper' });
                    const sold = await OrderClient.getInstance().butterflyCloseLeg(this.userId, { broker: 'paper', tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: leg.quantity, exchange: leg.exchange });
                    leg.status = 'closed';
                    Log.log(`[${this.userId}] SOLD ${leg.tsym} qty=${sold.quantity} @ ${sold.price ?? '-'}`);
                } catch (e: any) {
                    Log.log(`[${this.userId}] ALERT: exit of ${leg.tsym} failed, retrying: ${e?.message ?? e}`);
                }
            }
            this.save();
        } finally { this.busy = false; }
    }
}
