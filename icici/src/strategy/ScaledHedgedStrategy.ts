import Log from '../util/Log';
import { OptionQuote,Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { brokerLegOps } from './LegBrokerOps';
import { isInsufficientFunds } from './insufficientFunds';
import { isNetworkError } from '../util/brokerRetry';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { SELL_RETRY_MS,SimpleLeg,opposite,PairContract } from './ContinuousHedgeBase';
import ScaledHedgeBase from './ScaledHedgeBase';

// 2026-12-09 (these override anything older below): a falling leg is hedged only while no opposite leg is open (SimpleContinuousStrategy's rule),
// `onePositionPerSide` comes from the config block, only a NEW root waits for settings.entryStartTime, and target / stop are the same for every leg
// (no stepping by hedge level, removed 2026-12-16).
// ScaledHedgedStrategy: derived from SimpleContinuousStrategy (a separate class, SimpleContinuousStrategy is unchanged apart from rule E). Differences:
//   A. The root buys `initialQuantity` (e.g. 65), never the whole maxInvestment (onePositionPerSide no longer sizes the root).
//   B. A hedge buys initialQuantity x (hedge level + 1) (level 1 = 2x, level 2 = 3x; level = floor(fall / stop), min 1; 2026-12-09, was the continuous initialQuantity + fall / stop * initialQuantity), floored to whole lots (never below
//      initialQuantity): a CE that fell by stop gets a PE of 2 x initialQuantity (65 + 10/10 x 65 = 130). A hedge opened by a target
//      fill (the leg is at or above its entry) buys initialQuantity.
//   C. NO double-up. Instead, when a leg falls by stop the OPPOSITE option is bought again (a hedge leg that falls buys the CE again).
//   D. Only ONE CE contract and ONE PE contract are used per cycle: the root's contract and the contract of the first hedge (ATM at that time).
//      Every later buy of a right uses that same contract: if its leg is open NOTHING is bought (no add; one leg per contract per cycle, the
//      resting sell stays at the original average + target, nothing is re-armed; user's rule 2026-11-17); if it is closed a new leg opens.
//   F. maxInvestment is honoured by EVERY buy (root, hedge, add): a buy is cut to the whole lots that still fit under the cap (cost basis of the open
//      legs + the new buy at the contract's latest price), or skipped (held back and retried) when not even one lot fits.
//   G. A same-direction re-buy (after a target fill) is skipped when that contract already has an open leg.
//   E. (also in SimpleContinuousStrategy) When the FIRST order (root) closes at a profit with no hedge ever bought, it does not buy the same
//      direction again: the contract selection (entry side as in item 1, premium floor, ATM pick) runs again for a new root and a new CE/PE pair.
//   H. Sell drift (`sellDrift`, points, optional; absent / 0 = off): when a leg's resting sell is that many points or more above its price, the resting
//      sell is cancelled and the leg is sold at market (legExit.ts), then followed up as a closed leg (a loss buys the opposite right).
// NOTE (review 2026-11-24): the numbered list below is the ORIGINAL description. Where it contradicts rules A-G above or the code, A-G and
// the code win: the root is `initialQuantity` (item 1's onePositionPerSide sizing is gone), item 5's double-up add no longer happens (a hedge's
// profitable sell does not add to the parent), maxInvestment gates EVERY buy (item 6), and `onePositionPerSide` is ignored (item 7's first mode:
// one open leg per right is always enforced).
// ScaledHedgedStrategy (config keys: initialQuantity, maxInvestment, target, stop, plus enabled/brokers):
//   1. The ROOT side is the order-book surplus side, which PCR (> 1 -> PE, else CE) must agree with (block key `entryUsesPcr`, default true;
//      false = the surplus alone, PCR is not fetched). `initialQuantity` at market. There is ONE root per day;
//      every later order is a hedge or a double-up. With `onePositionPerSide: true` `initialQuantity` is IGNORED: the root buys as many whole
//      lots as the free part of `maxInvestment` pays for at the picked premium (capped at the NIFTY freeze quantity).
//   2. Right after the fill a resting limit sell is placed at entry + target.
//   3. A hedge buys the opposite option, sized as in B, and has its own resting sell; the chain is unlimited.
//   4. There is no stop loss: a leg ends only through its resting sell (or the EOD close).
//   5. When a hedge leg's sell fills at a profit and the leg that caused it (its parent) is still open, the parent is doubled ONCE
//      per leg (the same contract is bought again for the parent's quantity, its resting sell is re-placed for the new total at the
//      new average + target). maxInvestment does not gate it (2026-11-11).
//   5b. `maxProfit` (REQUIRED, rupees, per broker, no default in code): when the day's realized + unrealized P&L of this broker's legs, CE and PE
//      together, reaches it, every open leg is closed and the strategy stays idle for the rest of the day until reset() (persisted in the state file). The
//      total is measured from the start of counting (first load of a state file without the fields, or reset()), not from the morning: a leg
//      that was already open then is valued from its first tick after it (`pnlRef`), so it does not carry its earlier P&L into the total.
//   6. maxInvestment (per broker) gates the root only. Hedge buys and the double-up ignore it (a hedge refused by the cap would leave a
//      leg unprotected).
//   7. Stacking limits, two modes:
//      - `onePositionPerSide: true` (config flag, off by default): at most ONE open leg per side. A CE and a PE may coexist, but while a CE is
//        open no other CE order (hedge) is placed, likewise PE. The hedge waits un-placed (leg stays un-hedged, retried every 5 s) until the
//        side is free. The double-up (5) adds to the SAME open contract, so it does not make a second leg. maxLegsPerSide is ignored.
//      - otherwise, maxLegsPerSide (optional) stops the chain stacking one side in a trend: a new leg on a side that already has that many
//        open legs waits (the leg stays un-hedged and is retried on later ticks) until Nifty has moved back toward the root, i.e. at least
//        stackRecoveryPoints (default 20) away from the most adverse Nifty level at which an open leg on that side was bought (a CE side
//        stacks as Nifty falls, so it needs Nifty to be that far ABOVE its lowest entry level; a PE side the mirror image).
//   8. A hedge buy whose outcome is unconfirmed (timeout) is resolved against the broker instead of freezing the strategy: the resting
//      buy is cancelled and the live position read. Nothing bought -> the hedge flag is cleared and the hedge is retried; bought ->
//      the position is adopted as the hedge leg; unreadable -> manual review, as before.
//   9. The one-time double-up flag is set only when the double-up actually happens. A double-up skipped (cap, cancel failure, buy
//      refused) stays due and is retried from the parent's ticks (every DOUBLE_RETRY_MS) until it happens or the parent closes.
// State (hedged / doubled / quantities) is kept per day in a JSON file and checked against the broker's open trades at reconcile.
// NOTE (2026-11-26): a buy refused for INSUFFICIENT FUNDS / MARGIN (insufficientFunds.ts) is reported with one ALERT and never retried: a hedge leaves its leg
// marked `noFunds`, a root sets `rootNoFunds` (no root for the rest of the day; reset() re-arms). Every other refusal is retried as before.

export default class ScaledHedgedStrategy extends ScaledHedgeBase {

    name = 'ScaledHedgedStrategy';

    // Block key `entryUsesPcr` (default true): PCR must agree with the order-book surplus; false = the surplus alone picks the root side.
    protected entryUsesPcr(): boolean {
        return this.cfg()?.entryUsesPcr !== false;
    }


    // ---- ticks ----

    processOptionQuote = async (quote: OptionQuote): Promise<void> => {
        if (this.momentum.isTracking(String(quote.token))) this.momentum.onTick(quote); // an order-book read for the entry signal; may also be a leg's contract
        if (quote.ltp > 0) this.pairPx.set(String(quote.token), quote.ltp);
        const leg = this.legByToken(String(quote.token));
        if (!leg || !(quote.ltp > 0)) return;
        leg.lastLtp = quote.ltp;
        this.ticks.set(leg, { ltp: quote.ltp, at: Date.now() });
        if (leg.pnlRefPending) { leg.pnlRef = quote.ltp; leg.pnlRefPending = false; this.save(); }
        if (this.isStopped()) return;
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        if (this.exits.awaiting(leg)) return; // an exit sell is out: nothing else until its fill is booked
        const why = this.exitReason(leg, quote.ltp);
        if (why) { await this.exits.run(this.exitHost(), leg, why); return; }
        // A leg whose sell never got placed (placement failed, or a restart found none resting) is retried.
        if (leg.sellQty === 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
            await this.placeSell(leg);
        } else if ((leg.sellShortfall ?? 0) > 0 && leg.sellQty > 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
            await this.placeShortfall(leg);
        }
        if (leg.status === 'open' && !this.hedging.has(leg.id) && !leg.pendingHedge && quote.ltp <= leg.entry - this.stopGap() && this.needsHedge(leg)) {
            // Down `stop` with no live opposite leg (SimpleContinuousStrategy's rule).
            const reason = leg.hedged ? 'no open opposite leg' : 'adverse move';
            leg.hedged = false;
            await this.hedge(leg, reason);
        }
    };


    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (leg.hedged || this.busy.has(leg.id) || !this.enabled || this.isStopped()) return;
        if (leg.status === 'open' && !this.hedgePriceMet(leg)) return; // every path that buys for an open leg passes here (header 3)
        if (this.buysBlocked()) {
            // A closed leg gets no option ticks: its follow-up waits for the Nifty-tick retry instead of being lost.
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        const right = same ? leg.right : opposite(leg.right);
        // The hedge level (sizes the hedge quantity), measured on the open leg this buy protects.
        const level = this.hedgeLevelFor(this.openLegs().find((l) => l.right === opposite(right)));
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
        if (leg.hedgeWaiting) { leg.hedgeWaiting = false; if (!this.capHeld.has(leg.id)) Log.log(`${this.tag} hedge of ${leg.tsym} released (${reason})`); }
        leg.hedged = true; // synchronous, before any await: a second tick must not buy a second hedge
        if (this.onePerSide()) this.pendingSides.add(right); // same synchronous section as the sideBlocked check above
        this.hedging.add(leg.id);
        leg.levelReset = undefined;
        this.save();
        try {
            const ops = brokerLegOps(() => this.cfg()?.broker);
            // The hedge is the opposite option at the strike nearest the money (pickContract walks ATM first, then out of / in the money). The
            // premium floor of 1 only skips a strike with no price. A strike already held on that side is skipped (one position per contract).
            const contract: PairContract = await ops.pickContract(this.userId, this.lastNiftyLtp, right, 1, this.excludeStrikes(right), expiryDayOverrideOf(this.cfg()));
            // Kept so its ticks are delivered before the fill (maxInvestment pricing); it is NOT a fixed contract: the next hedge picks again.
            this.setPair({ ...(this.state.pair ?? {}), [right]: { tradingSymbol: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, premium: contract.premium } });
            this.save();
            // 2026-12-09: with an opposite leg open the buy is a hedge: initialQuantity x (step + 1); with none open it is initialQuantity.
            // The first hedge after a completeStop restart is the ladder quantity (initialQuantity); later ones follow the level formula again.
            const wanted = leg.ladderQty ?? (this.openLegs().some((l) => l.right === opposite(right)) ? this.hedgeQuantity(leg, level) : Number(this.cfg()?.initialQuantity));
            const hedgeQty = this.capQuantity(wanted, contract);
            if (hedgeQty <= 0) {
                // Scaled (F): not even one lot fits under maxInvestment: held back, retried (own ticks / Nifty ticks) when room appears.
                leg.hedged = false;
                leg.hedgeWaiting = true; leg.hedgeSame = same;
                if (!this.capHeld.has(leg.id)) { this.capHeld.add(leg.id); Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) held back: maxInvestment ${this.cfg()?.maxInvestment} leaves no room for one lot of ${contract.tradingSymbol} (open cost ${Math.round(this.invested())})`); }
                this.save();
                return;
            }
            this.capHeld.delete(leg.id);
            if (hedgeQty < wanted) Log.log(`${this.tag} hedge quantity of ${contract.tradingSymbol} cut ${wanted} -> ${hedgeQty} by maxInvestment`);
            const room = this.investmentRoom(); // before this hedge is recorded as pending: its own cost is not taken off twice
            // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second hedge.
            leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty: hedgeQty, same, at: Date.now(), inFlight: true };
            this.save();
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, contract.tradingSymbol, contract.token, hedgeQty, contract.exchange, contract.premium, this.broker(), { maxCost: room, limitPrice: this.gridLimit(right, contract.premium) });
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
                    // hedged stays true (no second buy) but the order is RECORDED: it is settled from the broker (cancelled -> hedged cleared and
                    // retried, filled -> adopted) by the cancel notification / the Nifty-tick poll, also after a restart. No buy meanwhile.
                    leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty: hedgeQty, same, at: Date.now(), ...(isInsufficientFunds(e) ? { noFunds: String((e as any)?.message ?? e) } : {}) };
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


    // A reset starts the hedge size over too: the first hedge of a live leg is initialQuantity, the level counts from its price now (restartLadderAfterReset).
    protected restartLiveLegSteps(leg: SimpleLeg): void {
        super.restartLiveLegSteps(leg);
        this.restartLadderAfterReset(leg);
    }


    // ScaledHedged sizes from the level (hedgeQuantity): only the first hedge after a restart of the steps is fixed.
    protected ladderAfter(_bought: number): number | undefined {
        return undefined;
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
        else if (!leg.restarted && !leg.noFunds && this.chainDead(leg)) {
            // The chain's last leg closed carrying a stale `hedged` flag (a hedge buy that was cancelled unfilled left it true with no hedge leg; same defect as
            // SimpleContinuousStrategy 2026-11-25 Breeze). Nothing is open, waiting or in flight and no leg follows this one: clear the flag and hedge from it now
            // (a loss buys the opposite right, a profit the same one). hedge() keeps every guard (side check, maxInvestment, duplicate protection).
            leg.hedged = false;
            this.save();
            Log.log(`${this.tag} ${leg.tsym} closed as the last leg of the chain with a stale hedged flag and nothing open: continuing the cycle from it`);
            await this.hedge(leg, same ? 'target met' : 'stop loss', same);
        }
        if (leg.exiting) { leg.exiting = undefined; this.save(); } // the follow-up has run
    }
}
