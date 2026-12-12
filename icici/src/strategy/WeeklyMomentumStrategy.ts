import fs from 'fs';
import path from 'path';
import Log from '../util/Log';
import { NiftyQuote, OptionQuote } from '../model/model';
import { Strategy } from './strategy';
import OrderClient from '../processes/strategies/OrderClient';
import { normalizeBrokerList } from '../util/brokerName';

// Weekly momentum (backtest: ~/tools/momentum_weekly.py --lookback 2 --weighting reverse). Config: enabled, brokers, investment, and the
// week's picks (`picksWeek` + `stocks: SYMBOL: quantity`) that scripts/momentum_picks.py writes after each login - it ranks the Nifty 100 on the
// previous two completed weeks, takes the top 5 and sizes them from `investment` (rupees PER BROKER, reverse-weighted: the strongest pick gets the
// smallest share).
//   Monday, on the first NIFTY tick after the open: buy `stocks` (market delivery orders) on every broker, but only if `picksWeek` is this
//     Monday's date - picks left over from an earlier week are never traded.
//   Friday at 15:00 IST (a clock check every second, not a tick; a process that starts later still sells until 15:30): sell what Monday bought.
//   Other days: nothing. `brokers: []` = no orders. A broker that already bought this week is skipped, so a restart or a second Monday tick
//   never doubles an order; a failed order is not retried (its outcome may be unknown). What Monday bought is kept in LEDGER for Friday.
const LEDGER = path.join(__dirname, '../../data/momentum-weekly/positions.json');
const VALID = ['kite', 'breeze', 'ant', 'prism'];
const OPEN_MIN = 9 * 60 + 15, SELL_FROM_MIN = 15 * 60, SELL_UNTIL_MIN = 15 * 60 + 30;

interface Buy { symbol: string; qty: number; orderId: string; sold: boolean }
interface WeekRecord { week: string; brokers: Record<string, { buys: Buy[] }> }
const addDays = (ymd: string, n: number): string => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (ymd: string): string => addDays(ymd, -((new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7));

function istNow(): { date: string; minutes: number; weekday: string } {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday };
}

export default class WeeklyMomentumStrategy extends Strategy {
    private running = false;
    private doneKey: string | null = null; // `${date}:buy` / `${date}:sell`: that day's flow has run, do not run it again

    constructor(userId?: string) {
        super(userId);
        this.enabled = this.instanceConfig().enabled;
        setInterval(() => { void this.fridaySell(); }, 1000).unref(); // the Friday sell is clock-driven, it does not wait for a tick
    }

    private async fridaySell(): Promise<void> {
        if (!this.enabled || !this.stateLoaded || this.running) return;
        const t = istNow();
        if (t.weekday !== 'Fri' || t.minutes < SELL_FROM_MIN || t.minutes >= SELL_UNTIL_MIN || this.doneKey === `${t.date}:sell`) return;
        const brokers = this.brokers();
        if (!brokers.length) return; // brokers: [] - no orders
        this.running = true;
        this.doneKey = `${t.date}:sell`; // set before any order: a failure is logged, never retried
        try { await this.sellFlow(t.date, brokers); } catch (e) { Log.log(`[${this.userId}] sell flow failed:`, e); } finally { this.running = false; }
    }

    receive(_oldStats: any, _newStats: any) {}
    processOptionQuote(_quote: OptionQuote) {}

    private brokers(): string[] {
        const raw = this.instanceConfig().brokers; // read raw: an empty list must mean no orders (configuredBrokersOf would default it to kite)
        const list = Array.isArray(raw) ? normalizeBrokerList(raw) : [];
        const bad = list.filter((b) => !VALID.includes(b));
        if (bad.length) Log.log(`[${this.userId}] ALERT: unsupported broker(s) ${bad.join(', ')} ignored (use ${VALID.join(', ')})`);
        return list.filter((b) => VALID.includes(b));
    }

    private readLedger(): Record<string, WeekRecord> { try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return {}; } }
    private writeLedger(l: Record<string, WeekRecord>) { fs.mkdirSync(path.dirname(LEDGER), { recursive: true }); fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2)); }

    async processNiftyQuote(_quote: NiftyQuote): Promise<void> {
        if (!this.enabled || this.running) return;
        const t = istNow();
        if (t.weekday !== 'Mon' || t.minutes < OPEN_MIN || t.minutes >= SELL_FROM_MIN || this.doneKey === `${t.date}:buy`) return;
        const brokers = this.brokers();
        if (!brokers.length) return; // brokers: [] - no orders
        this.running = true;
        this.doneKey = `${t.date}:buy`; // set before any order: a failure is logged, never retried on the next tick
        try {
            await this.buyFlow(t.date, brokers);
        } catch (e) {
            Log.log(`[${this.userId}] buy flow failed:`, e);
        } finally {
            this.running = false;
        }
    }

    private async buyFlow(today: string, brokers: string[]): Promise<void> {
        const cfg = this.instanceConfig(), week = mondayOf(today);
        if (String(cfg.picksWeek) !== week) { Log.log(`[${this.userId}] picks in config are for week '${cfg.picksWeek}', not ${week} - nothing bought (scripts/momentum_picks.py runs after login.sh)`); return; }
        const stocks: Record<string, number> = cfg.stocks && typeof cfg.stocks === 'object' ? cfg.stocks : {};
        const ledger = this.readLedger();
        const rec: WeekRecord = (ledger[week] = ledger[week] || { week, brokers: {} });
        const todo = brokers.filter((b) => !rec.brokers[b]?.buys?.length);
        if (!todo.length) { Log.log(`[${this.userId}] week ${week}: every broker already bought`); return; }
        for (const broker of todo) {
            const buys: Buy[] = [];
            for (const [symbol, q] of Object.entries(stocks)) {
                const qty = Math.floor(Number(q));
                if (!(qty >= 1)) { Log.log(`[${this.userId}] ${broker}: ${symbol} quantity ${q} - skipped`); continue; }
                try {
                    const { orderId } = await OrderClient.getInstance().equityOrder(this.userId, { broker, symbol, qty, side: 'BUY' });
                    buys.push({ symbol, qty, orderId, sold: false });
                    Log.log(`[${this.userId}] ${broker}: BUY ${qty} ${symbol} placed (${orderId})`);
                } catch (e: any) {
                    Log.log(`[${this.userId}] ${broker}: BUY ${symbol} FAILED - ${e?.message ?? e}`);
                }
            }
            rec.brokers[broker] = { buys };
            this.writeLedger(ledger);
        }
    }

    private async sellFlow(today: string, brokers: string[]): Promise<void> {
        const week = mondayOf(today), ledger = this.readLedger(), rec = ledger[week];
        if (!rec) { Log.log(`[${this.userId}] Friday ${today}: no purchases recorded for week ${week} - nothing to sell`); return; }
        for (const broker of brokers) for (const buy of rec.brokers[broker]?.buys ?? []) {
            if (buy.sold) continue;
            try {
                const { orderId } = await OrderClient.getInstance().equityOrder(this.userId, { broker, symbol: buy.symbol, qty: buy.qty, side: 'SELL' });
                buy.sold = true;
                Log.log(`[${this.userId}] ${broker}: SELL ${buy.qty} ${buy.symbol} placed (${orderId})`);
            } catch (e: any) {
                Log.log(`[${this.userId}] ${broker}: SELL ${buy.symbol} FAILED - ${e?.message ?? e}`);
            }
            this.writeLedger(ledger);
        }
    }
}
