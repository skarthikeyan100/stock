import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';
import { SimpleLeg,HEDGE_MULTIPLIER } from './ContinuousHedgeBase';

// CombinedProfitSimpleContinuousStrategy (config keys: initialQuantity, maxInvestment, stop, cycleProfit (rupees), maxProfit): SimpleContinuousStrategy
// with these changes (2026-12-23, user's rules):
//   1. No target: nothing rests. No completeStop, trailPoints or sellDrift either (whatever the config says): a leg is never sold on its own.
//   2. A leg down `stop` with no open opposite leg is hedged with 2 x its quantity (root 65 -> 130). Always one leg per side, so a cycle holds at most
//      a CE and a PE.
//   3. Root not losing: when the root ALONE is up `cycleProfit` rupees (price >= entry + cycleProfit / quantity) only the root is sold. The leg left open
//      becomes the root and 2 x its quantity is bought at once on the sold side (no `stop` condition): 65 CE + 130 PE, CE sold -> PE is the root, 260 CE.
//      With no other leg open the cycle is over and the root selection runs again.
//   4. Root losing (price below entry): the cycle's P&L (realized since the cycle began plus the open legs) reaching `cycleProfit` sells every open leg at
//      market and a fresh root is selected. Both rules wait until each open leg has had a tick in this process and no buy is in flight.
// `maxProfit` (day, per broker) and the EOD close work as in SimpleContinuousStrategy.
// Config type: CombinedProfitSimpleContinuousStrategy. State file .CombinedProfitSimpleContinuousStrategy.<userId>.json (cycleBase, cycleClosing, legs' rootExit / hedgeDue).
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


    protected hedgePriceMet(leg: SimpleLeg): boolean {
        return !!leg.hedgeDue || super.hedgePriceMet(leg);
    }


    private rootLeg(): SimpleLeg | undefined {
        return this.openLegs().find((l) => l.role === 'root');
    }


    private buyInFlight(): boolean {
        return this.pendingSides.size > 0 || this.hedging.size > 0 || !!this.state.pendingRoot || Object.values(this.state.legs).some((l) => !!l.pendingHedge);
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        const target = Number(this.cfg()?.cycleProfit);
        const open = this.openLegs();
        const root = this.rootLeg();
        if (!this.state.cycleClosing && target > 0 && !root?.rootExit && !this.buyInFlight() && open.every((l) => this.ticks.has(l))) {
            const price = Number(root?.lastLtp);
            if (root && price >= root.entry) {
                const gain = (price - root.entry) * this.remaining(root);
                if (gain >= target) {
                    root.rootExit = true; // synchronous, before any await
                    this.save();
                    Log.log(`${this.tag} root ${root.tsym} is up ${Math.round(gain)} >= ${target}: selling it alone`);
                }
            } else if (this.cycleProfitNow() >= target) {
                this.state.cycleClosing = true;
                this.save();
                Log.log(`${this.tag} cycle profit ${Math.round(this.cycleProfitNow())} >= ${target} with the root losing: selling ${open.map((l) => l.tsym).join(', ')}`);
            }
        }
        if (this.state.cycleClosing) { await this.sellCycle(); return; }
        if (root?.rootExit) { await this.exits.run(this.exitHost(), root, { label: 'CYCLE TARGET', detail: `root ${root.tsym}` }); return; }
        if (leg.hedgeDue && this.needsHedge(leg)) { await this.hedge(leg, 'root sold at a profit'); return; }
        await super.legTick(leg, ltp);
    }


    protected addLeg(...args: Parameters<SimpleContinuousStrategy['addLeg']>): SimpleLeg {
        const parent = args[5] ? this.state.legs[args[5]] : undefined;
        if (parent) parent.hedgeDue = false; // its hedge is bought
        return super.addLeg(...args);
    }


    // The root was sold at its own profit: the leg left open (if any) is the root now and is owed a hedge. State only, no order.
    private promoteSurvivor(sold: SimpleLeg): SimpleLeg | undefined {
        this.endFollowUp(sold);
        sold.restarted = true;
        sold.exiting = undefined;
        const survivor = this.openLegs()[0];
        if (survivor) {
            survivor.role = 'root';
            survivor.hedged = false;
            survivor.hedgeWaiting = false;
            survivor.hedgeDue = true;
            Log.log(`${this.tag} ${sold.tsym} sold at a profit: ${survivor.tsym} is the root now, ${this.hedgeQuantity(survivor)} of the other side is bought for it`);
        }
        this.save();
        return survivor;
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
        if (!this.state.cycleClosing && !leg.rootExit) { await super.afterLegClosed(leg); return; }
        this.busy.delete(leg.id);
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        if (!this.state.cycleClosing) {
            const survivor = this.promoteSurvivor(leg);
            if (survivor) { await this.hedge(survivor, 'root sold at a profit'); return; }
            this.state.cycleClosing = true; // nothing else is open: the cycle is over
        }
        this.finishCycle();
    }


    // A root sold alone whose follow-up a restart lost: the survivor is promoted here and hedged from its own ticks (a reconcile places no order).
    protected scheduleLostFollowUp(): void {
        if (this.state.cycleClosing) return;
        const sold = Object.values(this.state.legs).find((l) => l.status === 'closed' && l.rootExit && !l.restarted);
        if (!sold) { super.scheduleLostFollowUp(); return; }
        if (!this.promoteSurvivor(sold)) { this.state.cycleClosing = true; this.finishCycle(); }
    }


    // A reset zeroes the realized total, so the cycle counts from zero with it.
    protected rearmAfterTrip(why: string): void {
        super.rearmAfterTrip(why);
        this.state.cycleBase = 0;
        this.state.cycleClosing = false;
    }

}
