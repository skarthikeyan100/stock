import Log from '../util/Log';
import { Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { holdTickBriefly,resolveUnconfirmedBuy as resolveUnconfirmedBuyShared,buyStillWaiting } from './unconfirmedBuy';
import { isInsufficientFunds } from './insufficientFunds';
import { isOverBudget } from '../util/buyBudget';
import { CarriedInput } from './dayRollover';
import { INDEX_LOT_SIZE } from '../constants';
import { Right,SimpleLeg,State,opposite } from './ContinuousHedgeBase';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';

// AddOnStopSimpleContinuousStrategy: SimpleContinuousStrategy with ONE addition (2026-12-15, user's rule), everything else inherited unchanged:
//   When an open leg falls to entry - stop and the OPPOSITE leg already exists (so SimpleContinuousStrategy would buy nothing), `initialQuantity` more of that
//   opposite leg's own contract is bought and added to it (CE 65 -> 130). With no opposite leg the normal hedge is bought, as before.
//   ONE ADD PER STEP (alternation): a stop that was served is not served again until the OTHER leg's stop has been served. The hedge buy that a leg's stop causes
//   counts as that leg's step, so after "CE stop -> PE bought" the next add comes from PE's stop (-> CE +65), then from CE's (-> PE +65), and so on. A leg
//   fluctuating around its stop (95 <-> 85) buys once. `state.lastAddTrigger` is the right whose stop was served last, `state.addSteps` counts the adds.
//   SEPARATE ORDER (2026-12-16): the added lots are NOT blended into the opposite leg: they are a new leg of the same contract (`added`, `ended`: no hedge or
//   follow-up of its own) with its own entry, target (entry + target), stop (completeStop from its own entry) and resting sell; the existing leg keeps its own.
//   Fills of the shared contract are matched to the leg whose resting sell is at the fill's price (legOfSellFill).
//   maxInvestment (per broker) limits an add to the whole lots that fit in the free part of it; nothing fits = no add, the step is not used and it is tried again
//   later. An add is skipped for a leg whose profit is locked (lockPrice). A refused-for-funds add is reported and not retried.
//   An add whose outcome is unconfirmed is recorded (`state.pendingAdd`, persisted) and settled against the broker: nothing bought -> the step is given back and
//   the add is retried; bought -> booked as an add. Every buy of the strategy waits meanwhile (buysBlocked).
//   `grid: true` only prices the buys (the add and the hedge): the limit is the grid price of ContinuousHedgeBase (header grid in SimpleContinuousStrategy); it never adds a buy.
//   `trailPoints` (trailing exit instead of the resting sell) is the shared rule of ContinuousHedgeBase, see TrailExit.ts.
// Config type: AddOnStopSimpleContinuousStrategy (keys as SimpleContinuousStrategy). Its state file is .AddOnStopSimpleContinuousStrategy.<userId>.json.
export default class AddOnStopSimpleContinuousStrategy extends SimpleContinuousStrategy {

    name = 'AddOnStopSimpleContinuousStrategy';

    protected adding = new Set<string>(); // ids of the open legs an add buy is in flight for
    protected nextAddTry = 0; // an add that was not placed is tried again after this time (ms)
    protected lastPendingAddSettle = 0;


    // The add replaces the hedge whenever the opposite leg is open: the inherited hedge path (which would hold the hedge back on onePositionPerSide) is not used then.
    protected needsHedge(leg: SimpleLeg): boolean {
        if (leg.status === 'open' && this.openLegs().some((l) => l.right === opposite(leg.right))) return false;
        return super.needsHedge(leg);
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        if (leg.status === 'open' && ltp <= leg.entry - this.stopGap() && this.needsHedge(leg) && this.state.lastAddTrigger !== leg.right) {
            // This leg's stop is served by the hedge the inherited path buys now: it is this leg's step.
            this.state.lastAddTrigger = leg.right;
            this.save();
        }
        await super.legTick(leg, ltp);
        if (leg.status === 'open' && ltp <= leg.entry - this.stopGap()) await this.maybeAdd(leg, ltp);
    }


    protected buysBlocked(): boolean {
        return super.buysBlocked() || !!this.state.pendingAdd;
    }


    // The hedge buys and the adds of a leg may not run together: an add waits while this leg's hedge is in flight.
    protected addAllowed(trigger: SimpleLeg, open: SimpleLeg): boolean {
        if (!this.enabled || this.isStopped() || this.manualReview || this.buysBlocked()) return false;
        if (this.state.lastAddTrigger === trigger.right) return false; // this stop was already served
        if (Date.now() < this.nextAddTry) return false;
        if (this.adding.size > 0 || this.hedging.has(trigger.id) || this.hedging.has(open.id) || this.pendingSides.has(open.right)) return false;
        if (this.busy.has(open.id) || this.settling.has(open.id) || this.exits.awaiting(open) || this.exits.awaiting(trigger)) return false;
        if (open.pendingHedge || Number(open.lockPrice) > 0) return false;
        return true;
    }


    protected async maybeAdd(trigger: SimpleLeg, ltp: number): Promise<void> {
        const open = this.openLegs().find((l) => l.right === opposite(trigger.right));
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
        const previousTrigger = this.state.lastAddTrigger;
        // Synchronous, before any await: a second tick must not buy a second add for this step.
        this.state.lastAddTrigger = trigger.right;
        this.adding.add(open.id);
        this.state.pendingAdd = { tsym: open.tsym, token: open.token, exchange: open.exchange, right: open.right, premium: priceNow, qty, strike: open.strike, legId: open.id, triggerLegId: trigger.id, heldBefore, at: Date.now(), inFlight: true };
        this.save();
        Log.log(`${this.tag} ${trigger.tsym} fell to ${ltp} (entry ${trigger.entry.toFixed(2)} - stop ${this.stopGap()}) and ${open.tsym} is open: adding ${qty} to ${open.tsym} @~${priceNow} (held ${heldBefore}, step ${(this.state.addSteps ?? 0) + 1})`);
        try {
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, open.tsym, open.token, qty, open.exchange, priceNow, this.broker(), { hedgeRebuy: true, maxCost: room, limitPrice: this.gridLimit(open.right, priceNow) });
            } catch (e) {
                if (this.noteBuyError(e, `add buy ${open.tsym}`, false)) { // definitely not placed
                    this.state.pendingAdd = undefined;
                    this.nextAddTry = Date.now() + 30_000;
                    if (isInsufficientFunds(e)) { // reported once, not retried: the step stays used
                        Log.log(`${this.tag} ALERT: add buy ${open.tsym} (${this.userId}) refused for insufficient funds - not retried this step: ${(e as any)?.message ?? e}`);
                    } else {
                        this.state.lastAddTrigger = previousTrigger; // the step was not used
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
                    this.state.lastAddTrigger = previousTrigger;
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
                this.state.pendingAdd = undefined; this.state.lastAddTrigger = previousTrigger; this.nextAddTry = Date.now() + 30_000; this.save();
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


    // A new step cycle starts clean after a completeStop exit (the surviving leg's next hedge counts as its step again).
    protected restartStepsAfterStop(stopped: SimpleLeg): void {
        super.restartStepsAfterStop(stopped);
        this.state.lastAddTrigger = undefined;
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
            if (p.inFlight && !this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at)) return; // left in flight by a restart: still resting inside its wait
            const res = await resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), { tradingSymbol: p.tsym, premium: p.premium }, p.heldBefore);
            if (this.state.pendingAdd !== p) return; // settled / reset meanwhile
            if (res.kind === 'unknown') { Log.log(`${this.tag} pending add buy ${p.tsym} still unresolved (${res.why}) - retrying`); return; }
            const open = this.state.legs[p.legId];
            if (res.kind === 'none') {
                this.state.pendingAdd = undefined;
                if (this.state.lastAddTrigger === (opposite(p.right) as Right)) this.state.lastAddTrigger = undefined; // the step is given back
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
