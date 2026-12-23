import Log from '../util/Log';
import { OptionQuote,Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { brokerLegOps } from './LegBrokerOps';
import { isInsufficientFunds } from './insufficientFunds';
import { isNetworkError } from '../util/brokerRetry';
import { expiryDayOverrideOf } from '../util/expirySkip';
import ContinuousHedgeBase,{ SimpleLeg,opposite } from './ContinuousHedgeBase';

// SimpleContinuousStrategy (config keys: initialQuantity, maxInvestment, target, stop, plus enabled/brokers):
//   1. The order-book surplus (tbq - tsq of the ATM CE and PE) gives the direction of the ROOT entry, and PCR (> 1 -> PE, else CE) must agree with it
//      (block key `entryUsesPcr`, default true; false = the surplus alone). `initialQuantity` at market. There is ONE root per day;
//      every later order is a hedge. The root is sized against HALF of this broker's `maxInvestment` (the other half is left for its hedge):
//      `initialQuantity` > 0 (with onePositionPerSide too) is the most it buys, cut to the whole lots that half pays for; `initialQuantity` <= 0
//      buys as many whole lots as that half pays for at the picked premium (capped at the NIFTY freeze quantity). Not one lot = no root.
//   2. Right after the fill a resting limit sell is placed at entry + target.
//   3. An open leg whose price is at or below entry - stop needs an open leg of the opposite right as its hedge. When none is open (none in
//      flight), the opposite option at the strike nearest the money is bought for the same quantity. A hedge that has closed does not block a new
//      one: the open opposite leg decides, not a flag (2026-12-02 rule). Two open legs on one side are never allowed with onePositionPerSide.
//      The hedge buy is a leg of its own with its own resting sell, and it is hedged in turn, so the chain is unlimited.
//      A leg whose sell fills at a profit is followed by the SAME right (follow the direction), root and hedge legs alike; a hedge
//      triggered by an adverse move (nothing sold) or by a sell at a loss buys the opposite right. This is fixed, not configurable.
//   3b. Target and stop are the same for every leg: entry + target, entry - completeStop (no hedge-level stepping, removed 2026-12-16).
//   4. Stop loss (`completeStop`, points, optional; absent / 0 = none, a leg then ends only through its resting sell or the EOD close): when ANY leg's
//      price falls to entry - completeStop it is exited (its resting sell is cancelled and the rest sold at market) and the loss is booked through
//      the normal fill path (realizedPnl / the maxProfit total). The hedge of a falling leg is bought at entry - stop and then follows the
//      normal chain (it sells at its own entry + target, the next one is bought, ...); the stop only removes the falling leg.
//      Steps restart (2026-12-11, ContinuousHedgeBase.restartStepsAfterStop): when a leg is exited by completeStop the hedges of
//      an open opposite leg are initialQuantity from then on, whatever that leg holds.
//   4b. Sell drift (`sellDrift`, points, optional; absent / 0 = off): when a leg's resting sell is that many points or more above its price, the leg is
//      exited the same way (legExit.ts) and followed up as a closed leg. Whichever of 4 and 4b holds first sells; a leg is never sold twice.
//   5. NO double-up (removed 2026-11-13, user's decision; ScaledHedgedStrategy has had none since 1a3c54e): a hedge leg whose sell fills at a
//      profit buys nothing for its parent. A leg restored from a state file written before that (fields `doubled` / `doubleDue`, a quantity
//      above the root rule's, e.g. 1170) is carried unchanged: those fields are ignored, `doubleDue: true` triggers no buy, its quantity is
//      whatever the broker holds, its resting sell is kept.
//   5b. `maxProfit` (REQUIRED, rupees, per broker, no default in code): when the day's realized + unrealized P&L of this broker's legs, CE and PE
//      together, reaches it, every open leg is closed and the strategy stays idle for the rest of the day until reset() (persisted in the state file). The
//      total is measured from the start of counting (first load of a state file without the fields, or reset()), not from the morning: a leg
//      that was already open then is valued from its first tick after it (`pnlRef`), so it does not carry its earlier P&L into the total.
//   6. maxInvestment (per broker) gates the root only, at half its value (rootBudget). Hedge buys ignore it (a hedge refused by the cap would leave a
//      leg unprotected).
//   7. Stacking limits, two modes:
//      - `onePositionPerSide: true` (config flag, off by default): at most ONE open leg per side. A CE and a PE may coexist, but while a CE is
//        open no other CE order (hedge) is placed, likewise PE. The hedge waits un-placed (leg stays un-hedged, retried every 5 s) until the
//        side is free. maxLegsPerSide is ignored.
//      - otherwise, maxLegsPerSide (optional) stops the chain stacking one side in a trend: a new leg on a side that already has that many
//        open legs waits (the leg stays un-hedged and is retried on later ticks) until Nifty has moved back toward the root, i.e. at least
//        stackRecoveryPoints (default 20) away from the most adverse Nifty level at which an open leg on that side was bought (a CE side
//        stacks as Nifty falls, so it needs Nifty to be that far ABOVE its lowest entry level; a PE side the mirror image).
//   8. A hedge buy whose outcome is unconfirmed (timeout) is resolved against the broker instead of freezing the strategy: the resting
//      buy is cancelled and the live position read. Nothing bought -> the hedge flag is cleared and the hedge is retried; bought ->
//      the position is adopted as the hedge leg; unreadable -> manual review, as before.
//   9. Fill wait of a HEDGE buy (2026-12-18, user's rule): the 300 s wait (BUY_FILL_WAIT) is for a FRESH buy (root, new cycle) only. A hedge buy (the opposite-right hedge, the
//      same-direction '(target met)' re-buy, the AddOnStop add) waits HEDGE_BUY_FILL_WAIT = 30 s; unfilled, the order is cancelled (broker book re-checked) and the SAME quantity
//      (less a partial fill the cancel caught) is bought at the market (a limit at the best offer, Kite and Breeze), so the hedge is established and no step is given back. A cancel
//      that failed / an unknown fill state is never re-bought: the unconfirmed path (8) settles it. Done in the order process (chunkedOrder.marketBuyBareChunked, `hedgeMarket`).
//   10. First order (2026-11-13): a root whose sell fills at a profit with no hedge ever bought does not re-buy the same direction; it is marked
//      `restarted`, the one-root gate opens and the contract selection runs again for a new root.
//   11. Last leg closed (stop loss or target) with a stale `hedged` flag and nothing open / waiting / in flight (2026-11-25): it is hedged again from that
//      leg (loss: opposite right, profit: same right), so the chain never dies behind the one-root gate.
//   12. A buy refused for INSUFFICIENT FUNDS / MARGIN (2026-11-26, insufficientFunds.ts) is reported with one ALERT and never retried: a hedge leaves its leg
//      marked `noFunds` (no further buy for that leg or from the chain behind it), a root sets `rootNoFunds` (no root for the rest of the day; reset() re-arms).
//      Every other refusal is retried as before. Resting sells, the stop loss and the exits are unaffected.
//   13. `grid` (boolean, default false = none of this runs; 2026-12-16): the grid fixes the LIMIT PRICE of a hedge / follow-up buy that the rules above have already decided on; it never
//      decides when to buy. The grid of a right is the entry of its first leg of the day (the root, or the first hedge of that right) plus multiples of `stop` (first 100, stop 10:
//      110, 120, 130, ... and 90, 80 below). The buy rests at the grid price at or below the price it would have been placed at (premium 113: limit 110; premium 125: limit 120), so a
//      follow-up lands the exact distance from the first buy and the larger hedge quantities still end in profit at the stop. The first buy of a right has no grid yet: normal order price.
//      The order waits for the price to come back to the limit for 30 s (a hedge buy, 9); unfilled it is cancelled and bought at the market.
//      See ContinuousHedgeBase.gridLimit and docs/guides/strategies.md.
// State (hedged / quantities) is kept per day in a JSON file and checked against the broker's open trades at reconcile.

export default class SimpleContinuousStrategy extends ContinuousHedgeBase {
    protected hedgeBuysAtMarket(): boolean { return true; } // hedge buys wait 30 s, then are bought at the market (header)


    name = 'SimpleContinuousStrategy';


    // Block key `entryUsesPcr` (default true): PCR must agree with the order-book surplus; false = the surplus alone picks the root side.
    protected entryUsesPcr(): boolean {
        return this.cfg()?.entryUsesPcr !== false;
    }


    // Header 1: the root may use half of maxInvestment.
    protected rootBudget(maxInvestment: number): number {
        return maxInvestment / 2;
    }


    protected cutsRootToBudget(): boolean {
        return true;
    }


    // ---- ticks ----

    processOptionQuote = async (quote: OptionQuote): Promise<void> => {
        if (this.momentum.isTracking(String(quote.token))) this.momentum.onTick(quote); // an order-book read for the entry signal; may also be a leg's contract
        // Every open leg of the contract (a state may hold more than one).
        const legs = this.openLegs().filter((l) => l.token === String(quote.token));
        if (legs.length === 0 || !(quote.ltp > 0)) return;
        for (const leg of legs) {
            leg.lastLtp = quote.ltp;
            this.ticks.set(leg, { ltp: quote.ltp, at: Date.now() });
            if (leg.pnlRefPending) { leg.pnlRef = quote.ltp; leg.pnlRefPending = false; this.save(); }
        }
        if (this.isStopped()) return;
        await this.checkMaxProfit();
        for (const leg of legs) {
            if (this.isStopped()) return;
            await this.legTick(leg, quote.ltp);
        }
    };


    // The size of the hedge bought for `leg`; ladderQty: initialQuantity after a completeStop restart.
    protected hedgeQuantity(leg: SimpleLeg): number {
        return leg.ladderQty ?? leg.qty;
    }


    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (leg.hedged || this.busy.has(leg.id) || !this.enabled || this.isStopped()) return;
        if (leg.status === 'open' && !this.hedgePriceMet(leg)) return; // every path that buys for an open leg passes here (header 3)
        if (this.buysBlocked()) {
            // A closed leg gets no option ticks: its follow-up waits for the Nifty-tick retry instead of being lost.
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        const right = same ? leg.right : opposite(leg.right);
        if (this.sideBlocked(right)) {
            // Stacking guard / side occupied: leave the leg un-hedged. An open leg is retried by its own ticks, a closed one from Nifty ticks.
            if (!leg.hedgeWaiting) {
                leg.hedgeWaiting = true;
                leg.hedgeSame = same;
                this.save();
                Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) held back: ${this.onePerSide() ? `a ${right} leg is already open (onePositionPerSide)` : `${this.openLegs().filter((l) => l.right === right).length} ${right} legs already open (maxLegsPerSide ${this.cfg()?.maxLegsPerSide}) and Nifty ${this.lastNiftyLtp} has not moved back toward the root`}`);
            }
            return;
        }
        if (!this.brokerRetry.due(`hedge:${leg.id}`)) { // a refused hedge buy waits out its back-off or its broker's pause
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        if (leg.hedgeWaiting) { leg.hedgeWaiting = false; Log.log(`${this.tag} hedge of ${leg.tsym} (${right}) released (${reason}): no open ${right} leg now`); }
        leg.hedged = true; // synchronous, before any await: a second tick must not buy a second hedge
        if (this.onePerSide()) this.pendingSides.add(right); // same synchronous section as the sideBlocked check above
        this.hedging.add(leg.id);
        leg.levelReset = undefined;
        this.save();
        const qty = this.hedgeQuantity(leg);
        try {
            const ops = brokerLegOps(() => this.cfg()?.broker);
            // The hedge is the opposite option at the strike nearest the money (pickContract walks ATM first, then out of / in the money). The
            // premium floor of 1 only skips a strike with no price. A strike already held on that side is skipped (one position per contract).
            const contract = await ops.pickContract(this.userId, this.lastNiftyLtp, right, 1, this.excludeStrikes(right), expiryDayOverrideOf(this.cfg()));
            // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second hedge.
            leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty, same, at: Date.now(), inFlight: true };
            this.save();
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, contract.tradingSymbol, contract.token, qty, contract.exchange, contract.premium, this.broker(), { hedgeRebuy: true, hedgeMarket: true, limitPrice: this.gridLimit(right, contract.premium) });
            } catch (e) {
                if (this.noteBuyError(e, `hedge buy ${contract.tradingSymbol}`, false)) {
                    leg.pendingHedge = undefined;
                    // Only a network error is retried: a broker rejection (tick size, price band, margin, session, ...) gives the hedge up, reported once.
                    if (isInsufficientFunds(e) || !isNetworkError(e)) { this.giveUpHedge(leg, contract.tradingSymbol, e); return; }
                    this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
                    leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // nothing was placed: retried from the open leg's ticks, or (closed leg) the Nifty-tick retry
                    Log.log(`${this.tag} hedge buy failed (not placed, will retry):`, e);
                    this.save();
                    return;
                }
                // Outcome unknown (timeout / unconfirmed fill): ask the broker instead of freezing the chain.
                Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} unconfirmed (${(e as any)?.message ?? e}) - checking the broker`);
                const res = await this.resolveUnconfirmedBuy(contract);
                if (res.kind === 'none') {
                    leg.pendingHedge = undefined;
                    if (isInsufficientFunds(e)) { this.giveUpHedge(leg, contract.tradingSymbol, e); return; }
                    this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
                    leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // cancelled with 0 filled: the hedge is retried (a closed leg only by the Nifty-tick retry)
                    Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} was cancelled with 0 filled - hedge flag of ${leg.tsym} cleared, will retry`);
                    this.save();
                    return;
                }
                if (res.kind === 'unknown') {
                    // hedged stays true (no second buy) but the order is RECORDED: settled from the broker (cancelled -> hedged cleared and retried,
                    // filled -> adopted) by the cancel notification / the Nifty-tick poll, also after a restart or a manual-review reset. No buy meanwhile.
                    leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty, same, at: Date.now(), ...(isInsufficientFunds(e) ? { noFunds: String((e as any)?.message ?? e) } : {}) };
                    Log.log(`${this.tag} ALERT: hedge buy ${contract.tradingSymbol} may be live at the broker (${res.why}) - recorded as pending on ${leg.tsym}; no new buys until it is settled from the broker`);
                    this.save();
                    return;
                }
                leg.pendingHedge = undefined; // saved together with the new leg (addLeg)
                const adopted = new Trade();
                adopted.quantity = res.qty;
                adopted.price = res.price;
                const hedgeLeg = this.addLeg(adopted, contract, right, 'hedge', false, leg.id);
                Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} had filled after all: adopted qty=${hedgeLeg.qty} @${hedgeLeg.entry} as the hedge of ${leg.tsym}`);
                await this.placeSell(hedgeLeg);
                return;
            }
            leg.pendingHedge = undefined; // saved together with the new leg (addLeg)
            const hedgeLeg = this.addLeg(trade, contract, right, 'hedge', false, leg.id);
            this.brokerRetry.forget(`hedge:${leg.id}`);
            Log.log(`${this.tag} hedged ${leg.tsym} (${reason}) with ${hedgeLeg.tsym} qty=${hedgeLeg.qty} @${hedgeLeg.entry}`);
            await this.placeSell(hedgeLeg);
        } catch (e) {
            // pickContract failed before any order: allow a retry.
            this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
            leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // a closed leg gets no option ticks: the Nifty-tick retry picks this up
            this.save();
            Log.log(`${this.tag} hedge contract lookup failed, will retry:`, e);
        } finally {
            this.pendingSides.delete(right);
            this.hedging.delete(leg.id);
        }
    }


    // What follows a leg that just closed: the max-profit check, then the hedge / re-entry.
    protected async afterLegClosed(leg: SimpleLeg): Promise<void> {
        const avgSell = leg.soldValue / leg.soldQty;
        // Closed: the exit that sold it may still hold its slot (the fill arrives before that call returns) and must not swallow the follow-up.
        this.busy.delete(leg.id);
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        // Closed at a profit: follow the direction (buy the same right again); closed at a loss: buy the opposite right. An adverse-move
        // hedge (the leg still open, the "stop" case) is always the opposite right. Fixed behaviour, deliberately not configurable.
        const same = avgSell > leg.entry;
        if (same && !leg.hedgeWaiting && this.cycleIdle(leg)) {
            // Closed at a profit with nothing else live: no same-side re-buy (a same-side buy happens only while the opposite side is open). The root gate
            // opens and the next Nifty tick runs the entry selection (see entryUsesPcr) again.
            this.restartCycle(leg);
            Log.log(`${this.tag} first order ${leg.tsym} closed at a profit with no hedge: no same-direction re-buy, the contract selection runs again for a new root`);
        } else if (same && this.openLegs().filter((l) => l.id !== leg.id).length === 1) {
            await this.protectOpenLeg(leg, this.openLegs().find((l) => l.id !== leg.id) as SimpleLeg);
        } else if (!leg.hedged) await this.hedge(leg, same ? 'target met' : 'closed at a loss', same);
        else if (!leg.restarted && !this.endedForFunds(leg) && this.chainDead()) {
            // The chain's last leg closed carrying a stale `hedged` flag (2026-11-25 Breeze: a hedge buy that was cancelled unfilled left it true with no hedge
            // leg; the stop loss then closed the last leg and nothing could ever be placed again - the one-root gate was shut and there was no leg to hedge from).
            // Nothing is open, waiting or in flight: clear the flag and hedge from this leg now (a loss buys the opposite right, a profit the same one, as above).
            leg.hedged = false;
            this.save();
            Log.log(`${this.tag} ${leg.tsym} closed as the last leg of the chain with a stale hedged flag and nothing open: continuing the cycle from it`);
            await this.hedge(leg, same ? 'target met' : 'stop loss', same);
        }
        if (leg.exiting) { leg.exiting = undefined; this.save(); } // the follow-up has run
    }
}
