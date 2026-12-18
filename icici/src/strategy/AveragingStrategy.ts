import Log from '../util/Log';
import { Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { holdTickBriefly,resolveUnconfirmedBuy as resolveUnconfirmedBuyShared } from './unconfirmedBuy';
import { isInsufficientFunds } from './insufficientFunds';
import { INDEX_LOT_SIZE } from '../constants';
import { SimpleLeg } from './ContinuousHedgeBase';
import AddOnStopSimpleContinuousStrategy from './AddOnStopSimpleContinuousStrategy';

// AveragingStrategy (2026-12-15, user's rule): ONE leg, no hedge. The order-book surplus picks the side (PCR too when `entryUsesPcr` is true, default here false: the
// surplus alone), `initialQuantity` is bought at market and a resting sell is placed at average + `target`. Every time the price falls a step below the LAST BUY price
// the same contract is bought again:
//   stepDistances: [50, 40, 30, 20, 10]  - step k (0-based) is `stepDistances[k]` points below the last buy price (entry 150 -> adds at 100, 60, 30, 10, 0 on a straight fall).
//                                           The number of adds is the length of the list; after the last one nothing more is bought.
//   addQuantityMode: 'double' (default)  - add k buys initialQuantity x 2^(k+1): 130, 260, 520, 1040, 2080 on 65 (4095 in all, 65 x (2^(n+1) - 1)).
//                    'same'              - every add buys initialQuantity.
// Every add is its own order (2026-12-16): a new leg of the same contract with its own entry, target (entry + `target`), stop (`completeStop`) and resting sell
// (AddOnStop's bookAdd); the ladder (`avgDone`, `lastBuy`) moves to the newest add, and back to the leg before it when that one closes. `maxInvestment` (rupees, per broker, REQUIRED) caps the open cost: the root must fit under it, and an add is cut to the whole lots that still fit (no add when not
// even one lot fits: retried in 30 s, the step is not used). A buy above the freeze quantity is split by the order process. `maxProfit` (rupees, the global rule) and `maxLoss` (rupees, REQUIRED) close every leg at market: maxLoss when realized + unrealized P&L <= -maxLoss,
// then no new order of any kind until reset() (state.lossTripped). `completeStop` / `sellDrift` (points, optional) work as in SimpleContinuous.
// After a target sell at a profit the next root is selected again (as a SimpleContinuous first order); after any other close (completeStop, sellDrift) the
// strategy stays idle for the day. An add refused for insufficient funds is reported once and ends the ladder. An unconfirmed add is recorded (`pendingAdd`) and settled
// against the broker (AddOnStop). Config type: AveragingStrategy. State file .AveragingStrategy.<userId>.json.
export default class AveragingStrategy extends AddOnStopSimpleContinuousStrategy {

    name = 'AveragingStrategy';

    protected addBuysAtMarket(): boolean { return false; } // its add buys keep the 300 s wait and the give-back


    // The ladder as configured: positive finite numbers only, [] when absent or not a list.
    protected stepDistances(): number[] {
        const v = this.cfg()?.stepDistances;
        if (!Array.isArray(v)) return [];
        const out = v.map(Number);
        return out.length > 0 && out.every((n) => Number.isFinite(n) && n > 0) ? out : [];
    }


    protected maxLossRupees(): number {
        const v = Number(this.cfg()?.maxLoss);
        return Number.isFinite(v) && v > 0 ? v : 0;
    }


    // The cap of the base (maxInvestment of this broker), but 0 (= no entry, logged by the gate) while the ladder, maxLoss or initialQuantity is missing or invalid.
    // The base has no `stop` for this strategy: stopGap() below answers the gate.
    protected maxInvestmentCap(): number {
        const initial = Number(this.cfg()?.initialQuantity);
        return this.stepDistances().length > 0 && this.maxLossRupees() > 0 && initial >= INDEX_LOT_SIZE.NIFTY ? super.maxInvestmentCap() : 0;
    }


    // The gate wants a positive "stop": the first step distance.
    protected stopGap(): number {
        return this.stepDistances()[0] ?? 0;
    }


    protected entryUsesPcr(): boolean {
        return this.cfg()?.entryUsesPcr === true;
    }


    // No root budget halving: nothing is kept back for a hedge.
    protected rootBudget(maxInvestment: number): number {
        return maxInvestment;
    }


    // ---- no hedge ----

    protected needsHedge(_leg: SimpleLeg): boolean {
        return false;
    }


    // Every hedge path of the base (follow-ups, waiting hedges, lost follow-ups) ends here: nothing is bought.
    protected async runHedge(leg: SimpleLeg, _reason: string, _same: boolean): Promise<void> {
        leg.hedged = true;
        leg.hedgeWaiting = false;
    }


    // The add of AddOnStop (opposite leg at a stop) is not used.
    protected async maybeAdd(_trigger: SimpleLeg, _ltp: number): Promise<void> { /* replaced by maybeStepAdd */ }


    protected async afterLegClosed(leg: SimpleLeg): Promise<void> {
        this.busy.delete(leg.id);
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        const avgSell = leg.soldValue / leg.soldQty;
        if (avgSell > leg.entry && this.cycleIdle(leg)) {
            this.restartCycle(leg);
            Log.log(`${this.tag} ${leg.tsym} closed at a profit: the contract selection runs again for a new root`);
        } else {
            this.endFollowUp(leg);
            if (!(avgSell > leg.entry)) Log.log(`${this.tag} ${leg.tsym} closed at a loss (avg sell ${avgSell.toFixed(2)} <= average entry ${leg.entry.toFixed(2)}): no new root today`);
        }
        if (leg.exiting) { leg.exiting = undefined; this.save(); }
    }


    // ---- maxLoss ----

    protected async checkMaxProfit(): Promise<void> {
        await super.checkMaxProfit();
        await this.checkMaxLoss();
    }


    protected async checkMaxLoss(): Promise<void> {
        const cap = this.maxLossRupees();
        if (this.state.lossTripped || this.state.profitTripped || !(cap > 0)) return;
        const total = this.profitTotal();
        if (!Number.isFinite(total) || total > -cap) return;
        this.state.lossTripped = true; // synchronous, before any await: only one caller runs the close
        this.save();
        Log.log(`${this.tag} MAX LOSS TRIPPED - total=${Math.round(total)} threshold=-${cap} (realized=${Math.round(this.state.realizedPnl)}) - closing every open leg of ${this.userId}, no new orders until reset`);
        await this.closeAllLegs('MAX LOSS');
    }


    // ---- the ladder ----

    // Quantity of add k (0-based), whole lots.
    protected addQuantity(k: number): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const initial = Math.floor(Number(this.cfg()?.initialQuantity) / lot) * lot;
        return this.cfg()?.addQuantityMode === 'same' ? initial : initial * 2 ** (k + 1);
    }


    // `grid` is not supported: the ladder below is this strategy's own add rule (config validation refuses grid: true).
    protected gridSupported(): boolean {
        return false;
    }


    protected trailSupported(): boolean {
        return false; // its ladder sells at the target; trailPoints is refused by the config validator
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        await super.legTick(leg, ltp);
        if (leg.status === 'open' && !this.isStopped()) await this.maybeStepAdd(leg, ltp);
    }


    protected stepAllowed(leg: SimpleLeg): boolean {
        if (!this.enabled || this.isStopped() || this.manualReview || this.buysBlocked() || Date.now() < this.nextAddTry) return false;
        if (this.adding.size > 0 || this.busy.has(leg.id) || this.settling.has(leg.id) || this.exits.awaiting(leg) || leg.pendingHedge || Number(leg.lockPrice) > 0) return false;
        return this.brokerRetry.due(`add:${leg.id}`);
    }


    protected async maybeStepAdd(leg: SimpleLeg, ltp: number): Promise<void> {
        const steps = this.stepDistances();
        const k = leg.avgDone ?? 0;
        // The ladder is carried by the newest add (each add is its own leg): the open leg with the most adds made drives it; when that one closes the leg before it does.
        if (this.openLegs().some((l) => l.id !== leg.id && (l.avgDone ?? 0) > k)) return;
        if (k >= steps.length) return;
        const ref = leg.lastBuy ?? leg.entry;
        if (!(ltp <= ref - steps[k]) || !this.stepAllowed(leg)) return;
        await holdTickBriefly(this.runStepAdd(leg, ltp, k, ref, steps[k]), this.tag);
    }


    protected async runStepAdd(leg: SimpleLeg, ltp: number, k: number, ref: number, distance: number): Promise<void> {
        const wanted = this.addQuantity(k);
        const priceNow = this.ticks.get(leg)?.ltp ?? leg.lastLtp ?? 0;
        if (!(wanted > 0) || !(priceNow > 0)) return;
        // Cut to the whole lots the free part of maxInvestment pays for; none = not placed, the step stays unused and is tried again in 30 s.
        const room = this.investmentRoom();
        const qty = Math.min(wanted, Math.max(0, Math.floor(room / (priceNow * INDEX_LOT_SIZE.NIFTY))) * INDEX_LOT_SIZE.NIFTY);
        if (!(qty > 0)) {
            this.nextAddTry = Date.now() + 30_000;
            const key = `capblocked:${leg.id}:${k}`;
            if (!this.addCapLogged.has(key)) { this.addCapLogged.add(key); Log.log(`${this.tag} add ${k + 1} to ${leg.tsym} not placed: maxInvestment ${this.maxInvestmentCap()} leaves no room for one lot @${priceNow} (invested ${Math.round(this.invested())})`); }
            return;
        }
        const heldBefore = this.heldInLegs(leg.tsym);
        // Synchronous, before any await: a second tick must not buy a second add for this step.
        this.adding.add(leg.id);
        this.state.pendingAdd = { tsym: leg.tsym, token: leg.token, exchange: leg.exchange, right: leg.right, premium: priceNow, qty, legId: leg.id, triggerLegId: leg.id, heldBefore, at: Date.now(), inFlight: true };
        this.save();
        Log.log(`${this.tag} ${leg.tsym} fell to ${ltp} (last buy ${ref.toFixed(2)} - step ${distance}): adding ${qty}${qty < wanted ? ` of ${wanted} (cut to maxInvestment)` : ''} @~${priceNow} (held ${heldBefore}, add ${k + 1} of ${this.stepDistances().length})`);
        try {
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, leg.tsym, leg.token, qty, leg.exchange, priceNow, this.broker(), { hedgeRebuy: true, maxCost: room });
            } catch (e) {
                if (this.noteBuyError(e, `add buy ${leg.tsym}`, false)) { // definitely not placed
                    this.state.pendingAdd = undefined;
                    this.nextAddTry = Date.now() + 30_000;
                    if (isInsufficientFunds(e)) { // reported once: the ladder ends
                        leg.avgDone = this.stepDistances().length;
                        Log.log(`${this.tag} ALERT: add buy ${leg.tsym} (${this.userId}) refused for insufficient funds - no more adds: ${(e as any)?.message ?? e}`);
                    } else {
                        this.brokerRetry.fail(this.brokerOrKite(), `add:${leg.id}`, e);
                        Log.log(`${this.tag} add buy of ${leg.tsym} failed (not placed, will retry):`, e);
                    }
                    this.save();
                    return;
                }
                Log.log(`${this.tag} add buy of ${leg.tsym} unconfirmed (${(e as any)?.message ?? e}) - checking the broker`);
                const res = await resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), { tradingSymbol: leg.tsym, premium: priceNow }, heldBefore);
                if (res.kind === 'none') {
                    this.state.pendingAdd = undefined;
                    this.nextAddTry = Date.now() + 30_000;
                    this.save();
                    Log.log(`${this.tag} add buy of ${leg.tsym} was cancelled with 0 filled - will retry`);
                    return;
                }
                if (res.kind === 'unknown') {
                    if (this.state.pendingAdd) this.state.pendingAdd.inFlight = false;
                    this.save();
                    Log.log(`${this.tag} ALERT: add buy ${leg.tsym} may be live at the broker (${res.why}) - recorded as pending; no new buys until it is settled from the broker`);
                    return;
                }
                this.bookAdd(leg, res.qty, res.price, heldBefore);
                return;
            }
            if (!(Number(trade.quantity) > 0)) {
                this.state.pendingAdd = undefined; this.nextAddTry = Date.now() + 30_000; this.save();
                Log.log(`${this.tag} add buy of ${leg.tsym} filled nothing - will retry`);
                return;
            }
            this.bookAdd(leg, Number(trade.quantity), Number(trade.price), heldBefore);
        } finally {
            this.adding.delete(leg.id);
        }
    }


    // A booked add is its own leg (AddOnStop) and carries the ladder on: the next step is measured from its price.
    protected bookAdd(open: SimpleLeg, got: number, price: number, heldBefore: number, trigger?: SimpleLeg): SimpleLeg | undefined {
        const added = super.bookAdd(open, got, price, heldBefore, trigger);
        if (!added) return undefined;
        added.avgDone = (open.avgDone ?? 0) + 1;
        added.lastBuy = price;
        this.save();
        return added;
    }
}
