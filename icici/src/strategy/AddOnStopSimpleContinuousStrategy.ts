import Log from '../util/Log';
import { Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { holdTickBriefly,resolveUnconfirmedBuy as resolveUnconfirmedBuyShared,buyStillWaiting } from './unconfirmedBuy';
import { isInsufficientFunds } from './insufficientFunds';
import { isOverBudget } from '../util/buyBudget';
import { CarriedInput } from './dayRollover';
import { INDEX_LOT_SIZE } from '../constants';
import { SimpleLeg,State,opposite } from './ContinuousHedgeBase';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';

// AddOnStopSimpleContinuousStrategy: SimpleContinuousStrategy with ONE addition (2026-12-15, user's rule), everything else inherited unchanged:
//   Every `stop` points an open leg falls below its entry is one STEP of that leg (step n = price at or below entry - n * stop). While the OPPOSITE leg is open,
//   each step buys `initialQuantity` more of that opposite leg's own contract and adds it to it (CE 65 -> 130): a PE that falls 50 points with a CE hedge gets 5 adds
//   (2026-12-18, user's rule; the earlier alternation between the two legs gave a falling leg one hedge and never an add). With no opposite leg the normal hedge is
//   bought, as before, and it counts as the leg's steps so far (a hedge at step 1 is step 1, the next add is step 2). Steps are per leg (`leg.addServed`, persisted):
//   a served step is never served again (a price fluctuating around a step buys once), a price that jumps several steps is caught up one add per tick, and a new leg of
//   the same side starts at 0. An added leg (see below) is not a trigger. A leg saved without `addServed` takes the step it is at on its first tick as served (no
//   adds for what happened before). `state.addSteps` counts the adds; `state.lastAddTrigger` is no longer used.
//   SEPARATE ORDER (2026-12-16): the added lots are NOT blended into the opposite leg: they are a new leg of the same contract (`added`, `ended`: no hedge or
//   follow-up of its own) with its own entry, target (entry + target), stop (completeStop from its own entry) and resting sell; the existing leg keeps its own.
//   Fills of the shared contract are matched to the leg whose resting sell is at the fill's price (legOfSellFill).
//   maxInvestment (per broker) limits an add to the whole lots that fit in the free part of it; nothing fits = no add, the step is not used and it is tried again
//   later. An add is skipped for a leg whose profit is locked (lockPrice). A refused-for-funds add is reported and not retried.
//   An add whose outcome is unconfirmed is recorded (`state.pendingAdd`, persisted) and settled against the broker: nothing bought -> the step is given back and
//   the add is retried; bought -> booked as an add. Every buy of the strategy waits meanwhile (buysBlocked).
//   `grid: true` prices only the HEDGE buy (grid price of ContinuousHedgeBase, header grid in SimpleContinuousStrategy). The ADD never uses the grid (2026-12-18): the grid level is
//   at or below the market, so the add rested for a dip, timed out unfilled and the step was never bought; the add is bought at the normal order price (best bid) at the stop.
//   The add waits 30 s (HEDGE_BUY_FILL_WAIT), not 300 s; unfilled it is cancelled and the same quantity is bought at the market (2026-12-18), so the step is not given back (header 9 of SimpleContinuousStrategy).
//   `trailPoints` (trailing exit instead of the resting sell) is the shared rule of ContinuousHedgeBase, see TrailExit.ts.
// Config type: AddOnStopSimpleContinuousStrategy (keys as SimpleContinuousStrategy). Its state file is .AddOnStopSimpleContinuousStrategy.<userId>.json.
export default class AddOnStopSimpleContinuousStrategy extends SimpleContinuousStrategy {

    name = 'AddOnStopSimpleContinuousStrategy';

    // The add buy waits HEDGE_BUY_FILL_WAIT (30 s) and is then bought at the market (hedgeMarket); AveragingStrategy's own add buy keeps the 300 s wait.
    protected addBuysAtMarket(): boolean { return true; }

    protected adding = new Set<string>(); // ids of the open legs an add buy is in flight for
    protected nextAddTry = 0; // an add that was not placed is tried again after this time (ms)
    protected lastPendingAddSettle = 0;


    // The add replaces the hedge whenever the opposite leg is open: the inherited hedge path (which would hold the hedge back on onePositionPerSide) is not used then.
    // An added leg (its own order) is never hedged (header): it shares the ticks of its contract with the leg it was added to, so it fell through to the inherited
    // trigger on the same tick as that leg and bought a second opposite hedge while the first was still in flight (and one more per add once the opposite closed).
    protected needsHedge(leg: SimpleLeg): boolean {
        if (leg.added) return false;
        if (leg.status === 'open' && this.openLegs().some((l) => l.right === opposite(leg.right))) return false;
        return super.needsHedge(leg);
    }


    // Every buy for an OPEN leg passes here (its ticks, protectOpenLeg after a target close, the waiting-hedge retry): an open added leg gets none (header).
    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (leg.added && leg.status === 'open') return;
        return super.runHedge(leg, reason, same);
    }


    // Steps of the fall of `leg` reached at `ltp` (0 = above entry - stop).
    protected stepOf(leg: SimpleLeg, ltp: number): number {
        const g = this.stopGap();
        return g > 0 ? Math.max(0, Math.floor((leg.entry - ltp) / g + 1e-9)) : 0;
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        if (leg.status === 'open' && !leg.added) {
            const step = this.stepOf(leg, ltp);
            if (leg.addServed === undefined) { leg.addServed = step; this.save(); } // saved before this field: what happened earlier is not added now
            else if (step >= 1 && this.needsHedge(leg) && leg.addServed < step) {
                // The hedge the inherited path buys now covers the steps down to here.
                leg.addServed = step;
                this.save();
            }
        }
        await super.legTick(leg, ltp);
        if (leg.status === 'open' && !leg.added && this.stepOf(leg, ltp) > (leg.addServed ?? 0)) await this.maybeAdd(leg, ltp);
    }


    // An add buy blocks every other buy while it is in flight or unconfirmed (buysBlocked() reads this reason).
    protected buysBlockedReason(): string | undefined {
        const blocked = super.buysBlockedReason();
        if (blocked) return blocked;
        const add = this.state.pendingAdd;
        if (!add) return undefined;
        return add.inFlight && this.adding.size > 0 ? `add buy ${add.tsym} in flight (waiting for its fill)` : `unconfirmed add buy ${add.tsym} not settled with the broker yet`;
    }


    // The hedge buys and the adds of a leg may not run together: an add waits while this leg's hedge is in flight.
    protected addAllowed(trigger: SimpleLeg, open: SimpleLeg): boolean {
        if (!this.enabled || this.isStopped() || this.manualReview || this.buysBlocked()) return false;
        if (Date.now() < this.nextAddTry) return false;
        if (this.adding.size > 0 || this.hedging.has(trigger.id) || this.hedging.has(open.id) || this.pendingSides.has(open.right)) return false;
        if (this.busy.has(open.id) || this.settling.has(open.id) || this.exits.awaiting(open) || this.exits.awaiting(trigger)) return false;
        if (open.pendingHedge || Number(open.lockPrice) > 0) return false;
        return true;
    }


    protected async maybeAdd(trigger: SimpleLeg, ltp: number): Promise<void> {
        const opp = this.openLegs().filter((l) => l.right === opposite(trigger.right));
        const open = opp.find((l) => !l.added) ?? opp[0];
        if (!open || !this.addAllowed(trigger, open)) return;
        if (!this.brokerRetry.due(`add:${open.id}`)) return;
        await holdTickBriefly(this.runAdd(trigger, open, ltp), this.tag);
    }


    protected async runAdd(trigger: SimpleLeg, open: SimpleLeg, ltp: number): Promise<void> {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const wanted = Math.floor(Number(this.cfg()?.initialQuantity) / lot) * lot;
        const priceNow = this.ticks.get(open)?.ltp ?? open.lastLtp ?? 0;
        if (!(wanted > 0) || !(priceNow > 0)) return; // no usable size / price of the opposite leg yet: its own tick or the next one decides
        const room = this.investmentRoom();
        const lots = Math.floor(room / (priceNow * lot));
        const qty = Math.min(wanted, lots * lot);
        const key = `capblocked:${open.id}`;
        if (!(qty > 0)) {
            this.nextAddTry = Date.now() + 30_000;
            if (!this.addCapLogged.has(key)) { this.addCapLogged.add(key); Log.log(`${this.tag} add to ${open.tsym} (${trigger.tsym} at stop) not placed: maxInvestment ${this.maxInvestmentCap()} leaves no room for one lot @${priceNow} (invested ${Math.round(this.invested())})`); }
            return;
        }
        this.addCapLogged.delete(key);
        const heldBefore = this.heldInLegs(open.tsym);
        const previousServed = trigger.addServed ?? 0;
        const step = previousServed + 1;
        // Synchronous, before any await: a second tick must not buy a second add for this step.
        trigger.addServed = step;
        this.adding.add(open.id);
        this.state.pendingAdd = { tsym: open.tsym, token: open.token, exchange: open.exchange, right: open.right, premium: priceNow, qty, strike: open.strike, legId: open.id, triggerLegId: trigger.id, heldBefore, at: Date.now(), inFlight: true, step };
        this.save();
        Log.log(`${this.tag} ${trigger.tsym} fell to ${ltp} (entry ${trigger.entry.toFixed(2)} - stop ${this.stopGap()}) and ${open.tsym} is open: adding ${qty} to ${open.tsym} @~${priceNow} (held ${heldBefore}, step ${step} of ${trigger.id})`);
        try {
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, open.tsym, open.token, qty, open.exchange, priceNow, this.broker(), { hedgeRebuy: true, hedgeMarket: true, maxCost: room }); // no grid limit: a grid level below the market would wait for a dip and the step would not be bought (2026-12-18)
            } catch (e) {
                if (this.noteBuyError(e, `add buy ${open.tsym}`, false)) { // definitely not placed
                    this.state.pendingAdd = undefined;
                    this.nextAddTry = Date.now() + 30_000;
                    if (isInsufficientFunds(e)) { // reported once, not retried: the step stays used
                        Log.log(`${this.tag} ALERT: add buy ${open.tsym} (${this.userId}) refused for insufficient funds - not retried this step: ${(e as any)?.message ?? e}`);
                    } else {
                        trigger.addServed = previousServed; // the step was not used
                        if (isOverBudget(e)) Log.log(`${this.tag} add to ${open.tsym} not placed:`, e);
                        else { this.brokerRetry.fail(this.brokerOrKite(), `add:${open.id}`, e); Log.log(`${this.tag} add buy of ${open.tsym} failed (not placed, will retry):`, e); }
                    }
                    this.save();
                    return;
                }
                Log.log(`${this.tag} add buy of ${open.tsym} unconfirmed (${(e as any)?.message ?? e}) - checking the broker`);
                const res = await resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), { tradingSymbol: open.tsym, premium: priceNow }, heldBefore);
                if (res.kind === 'none') {
                    this.state.pendingAdd = undefined;
                    trigger.addServed = previousServed;
                    this.nextAddTry = Date.now() + 30_000;
                    this.save();
                    Log.log(`${this.tag} add buy of ${open.tsym} was cancelled with 0 filled - the step is given back, will retry`);
                    return;
                }
                if (res.kind === 'unknown') {
                    if (this.state.pendingAdd) this.state.pendingAdd.inFlight = false;
                    this.save();
                    Log.log(`${this.tag} ALERT: add buy ${open.tsym} may be live at the broker (${res.why}) - recorded as pending; no new buys until it is settled from the broker`);
                    return;
                }
                this.bookAdd(open, res.qty, res.price, heldBefore, trigger);
                return;
            }
            if (!(Number(trade.quantity) > 0)) { // the order process reports nothing bought: the step is given back
                this.state.pendingAdd = undefined; trigger.addServed = previousServed; this.nextAddTry = Date.now() + 30_000; this.save();
                Log.log(`${this.tag} add buy of ${open.tsym} filled nothing - the step is given back, will retry`);
                return;
            }
            this.bookAdd(open, Number(trade.quantity), Number(trade.price), heldBefore, trigger);
        } finally {
            this.adding.delete(open.id);
        }
    }

    protected addCapLogged = new Set<string>();


    // Books `got` lots at `price` as a NEW leg of the contract of `open` (2026-12-16, user's rule): a separate order with its own entry, target, stop and resting
    // sell; `open` is left as it is. `heldBefore` is what the legs held of the contract when the add was placed (a reconcile never takes the add into a leg).
    // Returns the new leg (undefined when nothing was booked).
    protected bookAdd(open: SimpleLeg, got: number, price: number, heldBefore: number, trigger?: SimpleLeg): SimpleLeg | undefined {
        this.state.pendingAdd = undefined;
        if (!(got > 0) || !(price > 0)) { this.save(); Log.log(`${this.tag} ALERT: add buy of ${open.tsym} reported ${got} @${price}: nothing booked - check the broker position`); return undefined; }
        // The leg the add was meant for may have closed (target) between the order and its fill: the add is a stand-alone leg of the contract anyway (it only
        // takes tsym / token / right from `open`), so it is booked and gets its own resting sell like any add. Never dropped.
        if (open.status !== 'open') Log.log(`${this.tag} add of ${got} ${open.tsym} @${price} filled after its leg ${open.id} closed - booked as its own leg anyway`);
        const leg = this.addLeg(Object.assign(new Trade(), { quantity: got, price }), { tradingSymbol: open.tsym, token: open.token, exchange: open.exchange, strike: open.strike, premium: price }, open.right, 'hedge', true);
        leg.added = true;
        leg.ended = true; // an add is not a chain: no hedge, follow-up or lost follow-up is run for it
        this.state.addSteps = (this.state.addSteps ?? 0) + 1;
        this.save();
        Log.log(`${this.tag} added ${got} ${open.tsym} @${price} as its own order ${leg.id}${trigger ? ` (${trigger.tsym} at stop)` : ''} (held ${heldBefore} before): qty=${got}, target ${this.targetOf(leg).toFixed(2)}, stop ${this.completeStop() > 0 ? (price - this.completeStopDistance(leg)).toFixed(2) : 'none'} (step ${this.state.addSteps})`);
        return leg;
    }


    // The recorded add buy is settled against the broker before the inherited pending hedge buys.
    protected async settlePendingHedges(force: boolean, onlyTsym?: string): Promise<void> {
        await this.settlePendingAdd(force, onlyTsym);
        await super.settlePendingHedges(force, onlyTsym);
    }


    protected async settlePendingAdd(force: boolean, onlyTsym?: string): Promise<void> {
        const p = this.state.pendingAdd;
        if (!p || (onlyTsym && p.tsym !== onlyTsym) || this.adding.has(p.legId)) return;
        if (!force && Date.now() - this.lastPendingAddSettle < 30_000) return;
        this.lastPendingAddSettle = Date.now();
        try {
            if (p.inFlight && !this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at, this.addBuysAtMarket())) return; // left in flight by a restart: still resting inside its wait
            const res = await resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), { tradingSymbol: p.tsym, premium: p.premium }, p.heldBefore);
            if (this.state.pendingAdd !== p) return; // settled / reset meanwhile
            if (res.kind === 'unknown') { Log.log(`${this.tag} pending add buy ${p.tsym} still unresolved (${res.why}) - retrying`); return; }
            const open = this.state.legs[p.legId];
            if (res.kind === 'none') {
                this.state.pendingAdd = undefined;
                const trig = this.state.legs[p.triggerLegId];
                if (trig && p.step !== undefined && trig.addServed === p.step) trig.addServed = p.step - 1; // the step is given back
                this.save();
                Log.log(`${this.tag} pending add buy ${p.tsym} was cancelled with 0 filled - the step is given back, will retry`);
                return;
            }
            // A leg that is gone from the state still leaves the add bookable: the pending record carries the contract.
            const base = open ?? ({ id: p.legId, tsym: p.tsym, token: p.token, exchange: p.exchange, right: p.right, strike: p.strike ?? 0, status: 'closed' } as SimpleLeg);
            this.bookAdd(base, res.qty, res.price, p.heldBefore, this.state.legs[p.triggerLegId]);
        } catch (e) {
            Log.log(`${this.tag} settling the pending add buy of ${p.tsym} failed, retrying:`, e);
        }
    }


    // An add recorded by an earlier day is reported with the other unfinished buys (dayRollover.ts).
    protected carriedFrom(old: State): CarriedInput[] {
        const carried = super.carriedFrom(old);
        const p = old.pendingAdd;
        if (!p) return carried;
        return carried.concat([{
            kind: 'pendingBuy' as const, broker: this.brokerOrKite(), tsym: p.tsym, open: true, remaining: p.qty, accounted: 0, record: { ...p },
            alert: `an unconfirmed add buy of ${p.qty} ${p.tsym} was never settled before the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
        }]);
    }
}
