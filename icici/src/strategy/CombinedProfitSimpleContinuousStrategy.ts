import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { heldQuantity } from './openTrades';
import { TRIP_FILL_WAIT_MS } from './maxProfitLock';
import { ExitReason } from './legExit';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';
import { SimpleLeg,HEDGE_MULTIPLIER,opposite } from './ContinuousHedgeBase';
import { INDEX_LOT_SIZE } from '../constants';

// CombinedProfitSimpleContinuousStrategy (config keys: initialQuantity, maxInvestment, stop, cycleProfit (rupees), maxProfit, target (points, optional),
// maxHedgeQuantity, hedgeRangeMinutes (both optional)): SimpleContinuousStrategy
// with these changes (2026-12-23, user's rules):
//   1. No completeStop, trailPoints or sellDrift (whatever the config says). `target` (2026-12-24, user's rule; absent / 0 = none: nothing ever rests): a LONE
//      UNHEDGED leg (the only open leg, no buy in flight, no hedge owed, not down `stop`) has a resting limit sell at entry + target, and rule 3 does not sell it.
//      When it is down `stop` that sell is cancelled first; the hedge (2 x what is still held) is bought only once nothing rests and no sold quantity is
//      still to be booked. A lone leg sold at its target ends the cycle (a new root is selected). With a hedged pair nothing rests.
//   2. A leg down `stop` with no open opposite leg is hedged with 2 x its quantity (root 65 -> 130). Always one leg per side, so a cycle holds at most
//      a CE and a PE.
//   3. Root not losing: when the root ALONE is up `cycleProfit` rupees (price >= entry + cycleProfit / quantity) only the root is sold. The leg left open
//      becomes the root and 2 x its quantity is bought at once on the sold side (no `stop` condition): 65 CE + 130 PE, CE sold -> PE is the root, 260 CE.
//      With no other leg open the cycle is over and the root selection runs again.
//   4. Root losing (price below entry): the cycle's P&L (realized since the cycle began plus the open legs) reaching `cycleProfit` sells every open leg at
//      market and a fresh root is selected. Both rules wait until each open leg has had a tick in this process and no buy is in flight.
//   5. Hedge size limits (2026-12-24, user's rules): no hedge is above `maxHedgeQuantity` (whole lots; absent / 0 / below a lot: no limit).
//      `hedgeRangeMinutes` = N (absent / 0: off): the hedge of a leg down `stop` is 1 x it while Nifty is inside the high / low of the last N completed
//      minutes, and 2 x once Nifty breaks out against the leg (CE: below the low, PE: above the high). Less than N minutes of Nifty seen (start, restart):
//      2 x. The hedge of rule 3 (after a root sold at a profit) is not range tested.
// `maxProfit` (day, per broker) and the EOD close work as in SimpleContinuousStrategy.
// Config type: CombinedProfitSimpleContinuousStrategy. State file .CombinedProfitSimpleContinuousStrategy.<userId>.json (cycleBase, cycleClosing, legs' rootExit / hedgeDue).
export default class CombinedProfitSimpleContinuousStrategy extends SimpleContinuousStrategy {

    name = 'CombinedProfitSimpleContinuousStrategy';


    // Since when a leg has held less at the order side than it records (a sell filled, its fill event not booked yet), and what it holds after that wait.
    private soldWaitSince = new Map<string, number>();
    private heldCap = new Map<string, number>();


    // Header 1: the only leg a sell may rest for.
    private sellsAtTarget(leg: SimpleLeg): boolean {
        if (!(this.targetGap() > 0) || leg.status !== 'open' || this.openLegs().length !== 1) return false;
        if (this.state.cycleClosing || leg.rootExit || this.buyInFlight()) return false;
        if (leg.noFunds) return true; // its hedge is given up: nothing is owed
        if (leg.hedgeDue || Number(leg.lastLtp) <= leg.entry - this.stopGap()) return false;
        // A closed leg's queued buy of the opposite side is a hedge owed too.
        return !Object.values(this.state.legs).some((l) => l.status === 'closed' && l.hedgeWaiting && !l.hedged && (l.hedgeSame ? l.right : opposite(l.right)) !== leg.right);
    }


    protected async placeSell(leg: SimpleLeg): Promise<void> {
        if (this.sellsAtTarget(leg)) await super.placeSell(leg);
    }


    protected async placeShortfall(leg: SimpleLeg): Promise<void> {
        if (this.sellsAtTarget(leg)) await super.placeShortfall(leg);
    }


    protected exitReason(_leg: SimpleLeg, _ltp: number): ExitReason | undefined { return undefined; }

    protected completeStop(): number { return 0; }

    protected profitRuleSet(): boolean { return Number(this.cfg()?.cycleProfit) > 0; }

    protected trailSupported(): boolean { return false; }

    protected onePerSide(): boolean { return true; }

    protected hedgeQuantity(leg: SimpleLeg): number {
        // With a target, part of an open leg may have sold at it.
        const held = this.targetGap() > 0 && leg.status === 'open' ? Math.min(this.remaining(leg), this.heldCap.get(leg.id) ?? Infinity) : leg.qty;
        const qty = held * (this.insideRange(leg) ? 1 : HEDGE_MULTIPLIER);
        const lot = INDEX_LOT_SIZE.NIFTY;
        const cap = Math.floor(Number(this.cfg()?.maxHedgeQuantity) / lot) * lot;
        return cap > 0 ? Math.min(qty, cap) : qty;
    }


    // Nifty high / low per minute, for header 5's range test. In memory only.
    private niftyMinutes = new Map<number, { high: number; low: number }>();
    private niftyNow?: { minute: number; ltp: number };


    private recordNifty(quote: NiftyQuote): void {
        const window = Number(this.cfg()?.hedgeRangeMinutes);
        if (!(window > 0) || !(quote.ltp > 0)) return;
        const minute = Math.floor((this.toMillis(quote.ltt) ?? Date.now()) / 60_000);
        this.niftyNow = { minute, ltp: quote.ltp };
        const bar = this.niftyMinutes.get(minute);
        this.niftyMinutes.set(minute, { high: Math.max(quote.ltp, bar?.high ?? quote.ltp), low: Math.min(quote.ltp, bar?.low ?? quote.ltp) });
        // One bar older than the window is kept: it shows the whole window has been watched.
        const older = [...this.niftyMinutes.keys()].filter((m) => m < minute - window).sort((a, b) => b - a);
        for (const m of older.slice(1)) this.niftyMinutes.delete(m);
    }


    private insideRange(leg: SimpleLeg): boolean {
        const window = Number(this.cfg()?.hedgeRangeMinutes);
        const now = this.niftyNow;
        if (!(window > 0) || !now || leg.status !== 'open' || leg.hedgeDue) return false;
        const from = now.minute - window;
        const all = [...this.niftyMinutes.entries()];
        if (!all.some(([m]) => m <= from)) return false;
        const bars = all.filter(([m]) => m >= from && m < now.minute).map(([, bar]) => bar);
        if (bars.length === 0) return false;
        return leg.right === 'CE' ? now.ltp >= Math.min(...bars.map((b) => b.low)) : now.ltp <= Math.max(...bars.map((b) => b.high));
    }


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
            // A lone unhedged leg ends at its resting target instead of rule 3.
            const lone = this.targetGap() > 0 && open.length === 1 && !(root?.hedgeDue && !root.noFunds);
            if (root && price >= root.entry) {
                const gain = (price - root.entry) * this.remaining(root);
                if (!lone && gain >= target) {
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
        // A target sell left over in a pair (a second leg adopted by a reconcile, an unconfirmed placement): cancelled.
        if (this.targetGap() > 0 && open.length > 1 && leg.status === 'open' && leg.sellQty > 0 && leg.sellPrice === this.targetOf(leg) && !this.busy.has(leg.id)) {
            await this.cancelTargetSell(leg);
            return;
        }
        await super.legTick(leg, ltp);
    }


    protected addLeg(...args: Parameters<SimpleContinuousStrategy['addLeg']>): SimpleLeg {
        const parent = args[5] ? this.state.legs[args[5]] : undefined;
        if (parent) parent.hedgeDue = false; // its hedge is bought
        // A new root starts a new cycle: a lone leg sold at its target (also while disabled or down) leaves no profit behind in the next cycle's total.
        if (args[3] === 'root' && this.targetGap() > 0) this.state.cycleBase = this.state.realizedPnl;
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
        this.recordNifty(quote);
        if (this.state.cycleClosing && this.enabled && !this.isStopped()) {
            await this.sellCycle();
            this.finishCycle();
        }
        await super.processNiftyQuote(quote);
    }


    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (this.state.cycleClosing) return;
        // An open leg's target sell is cancelled before its hedge is bought, only when the parent would buy now (its own checks run again after the await).
        if (this.targetGap() > 0 && leg.status === 'open') {
            if (leg.hedged || this.busy.has(leg.id) || !this.enabled || this.isStopped()) return;
            if (this.hedgePriceMet(leg) && !this.buysBlocked() && !this.sideBlocked(opposite(leg.right))) {
                if (!(await this.cancelTargetSell(leg)) || this.state.cycleClosing) return;
            }
        }
        await super.runHedge(leg, reason, same);
    }


    // Cancels the leg's resting sell. True = nothing rests, the leg is still open and no sold quantity of it is still to be booked: it may be hedged.
    private async cancelTargetSell(leg: SimpleLeg): Promise<boolean> {
        if (this.exits.awaiting(leg) || !this.brokerRetry.due(`cancel:${leg.id}`)) return false;
        this.busy.add(leg.id); // no sell is placed and nothing else sells the leg meanwhile
        try {
            const res = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: this.brokerOrKite() });
            if (res.cancelFailed) {
                const f = this.brokerRetry.fail(this.brokerOrKite(), `cancel:${leg.id}`, res.error ?? 'cancel failed');
                if (f.log) Log.log(`${this.tag} could not cancel the resting sell of ${leg.tsym} (failure ${f.n}), not hedged until it is, retrying with back-off`);
                return false;
            }
            this.brokerRetry.forget(`cancel:${leg.id}`);
            leg.sellQty = 0;
            leg.sellShortfall = 0;
            leg.resting = [];
            this.save();
            // Filled before or during the cancel with the fill event still on its way: the order side holds less than the leg records.
            const held = await heldQuantity(this.userId, leg.token, leg.tsym);
            if (leg.status !== 'open') return false;
            if (held === undefined || held >= this.remaining(leg)) {
                this.soldWaitSince.delete(leg.id);
                this.heldCap.delete(leg.id);
                return true;
            }
            const since = this.soldWaitSince.get(leg.id) ?? Date.now();
            this.soldWaitSince.set(leg.id, since);
            if (Date.now() - since <= TRIP_FILL_WAIT_MS) return false;
            if (held === 0) {
                this.busy.delete(leg.id);
                await this.closeGone(leg, 'target sell (fill events never arrived)');
                return false;
            }
            this.heldCap.set(leg.id, held);
            Log.log(`${this.tag} ALERT: ${leg.tsym} holds ${held} of the ${this.remaining(leg)} recorded: hedged for what is held`);
            return true;
        } catch (e) {
            const f = this.brokerRetry.fail(this.brokerOrKite(), `cancel:${leg.id}`, e);
            if (f.log) Log.log(`${this.tag} cancel of the resting sell of ${leg.tsym} failed (failure ${f.n}), retrying with back-off:`, e);
            return false;
        } finally {
            this.busy.delete(leg.id);
        }
    }


    protected async afterLegClosed(leg: SimpleLeg): Promise<void> {
        if (!this.state.cycleClosing && !leg.rootExit) {
            // Sold at its target while a held-back hedge was still noted on it: that hedge is off (the parent would buy the same side again).
            if (this.targetGap() > 0 && leg.hedgeWaiting && leg.soldValue / leg.soldQty > leg.entry) { leg.hedgeWaiting = false; this.save(); }
            await super.afterLegClosed(leg);
            return;
        }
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
