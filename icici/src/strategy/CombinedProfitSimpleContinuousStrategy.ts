import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';
import { SimpleLeg,HEDGE_MULTIPLIER } from './ContinuousHedgeBase';

// CombinedProfitSimpleContinuousStrategy (config keys: initialQuantity, maxInvestment, stop, cycleProfit (rupees), maxProfit): SimpleContinuousStrategy
// with these changes (2026-12-23, user's rules):
//   1. No target: nothing rests. No completeStop, trailPoints or sellDrift either (whatever the config says): a leg is never sold on its own.
//   2. A leg down `stop` with no open opposite leg is hedged with 2 x its quantity (root 65 -> 130). Always one leg per side, so a cycle holds at most
//      a CE and a PE.
//   3. When the cycle's P&L (realized since the cycle began plus the open legs) reaches `cycleProfit`, every open leg is sold at market and the root
//      selection runs again for a fresh root. It is evaluated once each open leg has had a tick in this process.
// `maxProfit` (day, per broker) and the EOD close work as in SimpleContinuousStrategy.
// Config type: CombinedProfitSimpleContinuousStrategy. State file .CombinedProfitSimpleContinuousStrategy.<userId>.json (cycleBase, cycleClosing).
export default class CombinedProfitSimpleContinuousStrategy extends SimpleContinuousStrategy {

    name = 'CombinedProfitSimpleContinuousStrategy';


    protected async placeSell(_leg: SimpleLeg): Promise<void> {}

    protected completeStop(): number { return 0; }

    protected profitRuleSet(): boolean { return Number(this.cfg()?.cycleProfit) > 0; }

    protected trailSupported(): boolean { return false; }

    protected onePerSide(): boolean { return true; }

    protected hedgeQuantity(leg: SimpleLeg): number { return leg.qty * HEDGE_MULTIPLIER; }


    protected cycleProfitNow(): number {
        return this.profitTotal() - (this.state.cycleBase ?? 0);
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        const target = Number(this.cfg()?.cycleProfit);
        const open = this.openLegs();
        if (!this.state.cycleClosing && target > 0 && open.every((l) => this.ticks.has(l)) && this.cycleProfitNow() >= target) {
            this.state.cycleClosing = true; // synchronous, before any await
            this.save();
            Log.log(`${this.tag} cycle profit ${Math.round(this.cycleProfitNow())} >= ${target}: selling ${open.map((l) => l.tsym).join(', ')}`);
        }
        if (this.state.cycleClosing) { await this.sellCycle(); return; }
        await super.legTick(leg, ltp);
    }


    // Sends the market sell of every leg still open (LegExits throttles and retries). The fill events close them.
    private async sellCycle(): Promise<void> {
        await Promise.all(this.openLegs().map((l) => this.exits.run(this.exitHost(), l, { label: 'CYCLE TARGET', detail: l.tsym })));
    }


    // The cycle is over once nothing is open or being bought: every closed leg is settled and the next Nifty tick may buy a new root.
    private finishCycle(): void {
        if (!this.state.cycleClosing || this.openLegs().length > 0 || this.pendingSides.size > 0 || this.hedging.size > 0 || this.state.pendingRoot) return;
        const legs = Object.values(this.state.legs);
        if (legs.some((l) => l.pendingHedge)) return;
        for (const l of legs) {
            this.endFollowUp(l);
            l.exiting = undefined;
            if (l.role === 'root') l.restarted = true;
        }
        this.state.cycleBase = this.state.realizedPnl;
        this.state.cycleClosing = false;
        this.save();
        Log.log(`${this.tag} cycle closed, day realized ${Math.round(this.state.realizedPnl)}: the contract selection runs again for a new root`);
    }


    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        this.ensureLoaded();
        if (this.state.cycleClosing && this.enabled && !this.isStopped()) {
            await this.sellCycle();
            this.finishCycle();
        }
        await super.processNiftyQuote(quote);
    }


    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (this.state.cycleClosing) return;
        await super.runHedge(leg, reason, same);
    }


    protected async afterLegClosed(leg: SimpleLeg): Promise<void> {
        if (!this.state.cycleClosing) { await super.afterLegClosed(leg); return; }
        this.busy.delete(leg.id);
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        this.finishCycle();
    }


    protected scheduleLostFollowUp(): void {
        if (!this.state.cycleClosing) super.scheduleLostFollowUp();
    }


    // A reset zeroes the realized total, so the cycle counts from zero with it.
    protected rearmAfterTrip(why: string): void {
        super.rearmAfterTrip(why);
        this.state.cycleBase = 0;
        this.state.cycleClosing = false;
    }

}
