import Log from '../util/Log';
import { NiftyQuote,OptionQuote,Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import { brokerLegOps } from './LegBrokerOps';
import { holdTickBriefly } from './unconfirmedBuy';
import { bookPlatformSoldLegs } from './platformSells';
import { lostFollowUp,lostExitFollowUp } from './chainFollowUp';
import { isInsufficientFunds } from './insufficientFunds';
import { isOverBudget } from '../util/buyBudget';
import { fetchOpenTradesWithRetry } from './openTrades';
import { restingFromPending } from './restingCover';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { INDEX_LOT_SIZE } from '../constants';
import { entryStartTime,isBeforeEntryStart } from '../util/entryStart';
import ContinuousHedgeBase,{ WAITING_HEDGE_RETRY_MS,EOD_RETRY_MS,Right,SimpleLeg,opposite,HEDGE_MULTIPLIER,PRICE_FRESH_MS,DEFAULT_REDUCE_SURPLUS_RATIO } from './ContinuousHedgeBase';

// SteppedSimpleContinuousStrategy: SimpleContinuousStrategy with two changes and nothing else (tested as the variant in backtests):
//   1. the hedge of an open leg grows by hedge STEP (header 3c): 2 x step x initialQuantity, at most 3 steps (65: 130, 260, 390). Only a follow-up
//      with no open leg to protect is HEDGE_MULTIPLIER (2) x the closed leg's quantity, capped at the same 6 x initialQuantity (SimpleContinuousStrategy: 1x);
//   2. maxInvestment caps every hedge buy like the root: whole lots that fit under the cap at the picked premium and again at the order price, or nothing happens until maxInvestment changes.
// Config type: SteppedSimpleContinuousStrategy. Its state file is .SteppedSimpleContinuousStrategy.<userId>.json, separate from SimpleContinuousStrategy's.
// SimpleContinuousStrategy (config keys: initialQuantity, maxInvestment, target, stop, plus enabled/brokers):
//   1. The order-book surplus (tbq - tsq of the ATM CE and PE) gives the direction of the ROOT entry, and PCR (> 1 -> PE, else CE) must agree with it
//      (block key `entryUsesPcr`, default true; false = the surplus alone). `initialQuantity` at market. There is ONE root per day;
//      every later order is a hedge. No root is opened before settings.entryStartTime (default 10:00). `initialQuantity` > 0 is the root quantity (with onePositionPerSide too). Only when `initialQuantity` <= 0
//      the root buys as many whole lots as the free part of `maxInvestment` pays for at the picked premium (capped at the NIFTY freeze quantity).
//   2. Right after the fill a resting limit sell is placed at entry + target.
//   3. An open leg whose price is at or below entry - stop needs an open leg of the opposite right as its hedge. When none is open (none in
//      flight), the opposite option at the strike nearest the money is bought for the same quantity. A hedge that has closed does not block a new
//      one: the open opposite leg decides, not a flag (2026-12-02 rule). Two open legs on one side are never allowed with onePositionPerSide.
//      The hedge buy is a leg of its own with its own resting sell, and it is hedged in turn, so the chain is unlimited.
//      PRICE CONDITION: an OPEN leg's hedge is bought only while a tick of that leg at most PRICE_FRESH_MS old is at or below entry - stop,
//      whatever asks for it (tick, leg closed at target, side freed, retry, re-arm). Unknown / old price (e.g. the lastLtp in the state file after a
//      restart): nothing is bought, the leg's next tick decides. A held-back hedge of a leg that bounced back above the trigger waits likewise.
//      A leg closed at target while exactly one other leg is open: its own follow-up is over (nothing is queued for it); the OPEN leg's hedge
//      (opposite to the open leg, sized by the open leg's next step, header 3c) is bought now if the price condition holds, else on the first tick that meets it.
//      A reconcile queues no follow-up for a leg closed at target while any leg is open, and drops stale waiting ones (dropStaleFollowUps).
//      A leg whose sell fills at a profit is followed by the SAME right (follow the direction), root and hedge legs alike; a hedge
//      triggered by an adverse move (nothing sold) or by a sell at a loss buys the opposite right. This is fixed, not configurable.
//      STEP-DOWN (`hedgeReduceMinSurplus` rupees, absent / 0 / invalid = off; `hedgeReduceSurplusRatio`, default 0.25): applies only to the hedge of an OPEN
//      leg X. H = realized P&L of X's closed child legs (parentId = X; sold quantity only), O = X's open loss at its fresh tick. When
//      H - O >= max(hedgeReduceMinSurplus, ratio x O) the hedge is halved once: size = the step's size (header 3c) / 2^hedgeStep in whole lots (rounded down), never
//      below 2 x X's still open quantity (qty - soldQty, rounded up to whole lots) and never above the step's size; then the maxHedgeQuantity / maxInvestment
//      trim, which may cut below that floor. At most one step per newly closed child, none back while X is open. A halving that would not make the buy smaller
//      (floor or trim) is not counted or logged. `hedgeStep` / `hedgeStepChildren` are kept on X, so a retried buy or a restart cannot step twice; the floor
//      applies to halvings already kept. Open legs and resting sells are never touched.
//      `maxHedgeQuantity` (quantity; absent / 0 / invalid / below one lot = no limit): no hedge or follow-up buy (open leg, closed leg, queued,
//      retried) is larger than its whole lots; applied after the step-down, together with the maxInvestment trim. The root buy is not limited.
//   3c. Hedge STEP (2026-12-14, user's rule): each successive hedge bought against the same open leg X is the next step, 1 to 3 (it stays at 3 after that).
//      The count is X's child legs (parentId = X) less `stepBase`, so a buy that filled nothing uses no step, a partly filled one does, and a state file
//      from before the rule needs no migration (hedges already bought count). It does not depend on how far X has fallen.
//   3b. Target and stop are the same for every leg: entry + target, entry - completeStop (no hedge-level stepping, removed 2026-12-16).
//   4. Stop loss (`completeStop`, points, optional; absent / 0 = none, a leg then ends only through its resting sell or the EOD close): when ANY leg's
//      price falls to entry - completeStop it is exited (its resting sell is cancelled and the rest sold at market) and the loss is booked through
//      the normal fill path (realizedPnl / the maxProfit total). The hedge of a falling leg is bought at entry - stop and then follows the
//      normal chain (it sells at its own entry + target, the next one is bought, ...); the stop only removes the falling leg.
//      Steps restart (2026-12-11, ContinuousHedgeBase.restartStepsAfterStop): when a leg is exited by completeStop the next hedge of an open opposite leg is initialQuantity, the ones after it steps 1 to 3 again (130, 260, 390; no step-down for that leg).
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
//   6. maxInvestment (per broker) gates the root and every hedge (change 2 above). A hedge the cap blocks marks its leg `capBlocked`.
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
//   10. First order (2026-11-13): a root whose sell fills at a profit with no hedge ever bought does not re-buy the same direction; it is marked
//      `restarted`, the one-root gate opens and the contract selection runs again for a new root.
//   11. Last leg closed (stop loss or target) with a stale `hedged` flag and nothing open / waiting / in flight (2026-11-25): it is hedged again from that
//      leg (loss: opposite right, profit: same right), so the chain never dies behind the one-root gate.
//   12. A buy refused for INSUFFICIENT FUNDS / MARGIN (2026-11-26, insufficientFunds.ts) is reported with one ALERT and never retried: a hedge leaves its leg
//      marked `noFunds` (no further buy for that leg or from the chain behind it), a root sets `rootNoFunds` (no root for the rest of the day; reset() re-arms).
//      Every other refusal is retried as before. Resting sells, the stop loss and the exits are unaffected.
// State (hedged / quantities) is kept per day in a JSON file and checked against the broker's open trades at reconcile.

// Header 3c: the last hedge step (2026-12-18, user: 3, was 4). A Stepped hedge is never larger than 2 x MAX_HEDGE_STEP x initialQuantity (6x); maxHedgeStep() lets a subclass differ.
export const MAX_HEDGE_STEP = 3;

export default class SteppedSimpleContinuousStrategy extends ContinuousHedgeBase {
    protected hedgeBuysAtMarket(): boolean { return true; } // hedge buys wait 30 s, then are bought at the market (header)


    name = 'SteppedSimpleContinuousStrategy';


    // Block key `entryUsesPcr` (default true): PCR must agree with the order-book surplus; false = the surplus alone picks the root side.
    protected entryUsesPcr(): boolean {
        return this.cfg()?.entryUsesPcr !== false;
    }


    // ---- reconcile ----

    async reconcile(maxAttempts = 15, retryDelayMs = 2000): Promise<void> {
        this.ensureLoaded();
        const openTrades = await fetchOpenTradesWithRetry(this.userId, this.helperTag, maxAttempts, retryDelayMs);
        if (!openTrades) {
            Log.log(`${this.tag} reconcile: order query exhausted retries, blocking new entries until next restart`);
            this.blocked = true;
            return;
        }
        this.blocked = false;
        await this.rolloverCheck; // the earlier days' leftovers are reported before today's reconcile
        const byKey = new Map<string, Trade>();
        for (const t of openTrades) byKey.set(String(t.token), t);
        // What the broker no longer holds of a leg, wholly or in part, that the platform's OWN order sold (a lock-profits sell that filled while this
        // strategy was disabled and so was not told) is booked as a normal sell here; only what no platform sell explains is treated as outside below.
        const heldOf = (leg: { tsym: string }): number => {
            const t = byKey.get((leg as SimpleLeg).token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            return t && Number(t.quantity) > 0 ? Number(t.quantity) : 0;
        };
        await bookPlatformSoldLegs({
            tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
            legs: Object.values(this.state.legs),
            // A partly held leg only when it is the contract's one open leg (which of several sold cannot be told).
            gone: this.openLegs().filter((leg) => { const held = heldOf(leg); return held === 0 || (held < this.remaining(leg) && this.openLegs().filter((l) => l.tsym === leg.tsym).length === 1); }),
            held: heldOf,
            seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
            markSeen: (ids, booked) => this.noteSeenSells(ids, booked),
            book: (leg, qty, price) => this.bookPlatformSell(leg, qty, price),
        });
        this.save();
        // Persisted open legs: the broker's quantity is the truth; a leg the broker no longer holds was sold meanwhile.
        for (const leg of this.openLegs()) {
            const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            if (!t || !(Number(t.quantity) > 0)) {
                this.closeOutside(leg, 'reconcile');
                continue;
            }
            if (Number(t.quantity) < this.remaining(leg)) {
                // Partly sold outside the platform (a sell in the broker's app, booked by the sync): the leg continues with what is held.
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${Number(t.quantity)} of the ${this.remaining(leg)} recorded - ${this.remaining(leg) - Number(t.quantity)} was sold outside the platform, continuing with the held quantity (its P&L is not in this strategy's realizedPnl)`);
            }
            // When the held quantity already agrees, qty / soldQty stay: the leg's close then covers its earlier partial sells too.
            if (Number(t.quantity) !== this.remaining(leg)) {
                leg.qty = Number(t.quantity);
                leg.soldQty = 0;
                leg.soldValue = 0;
            }
            this.watch(leg);
        }
        // Broker positions this strategy has no record of (state file lost): adopt them. hedged is inferred from the book -
        // a CE and a PE both open means the pair is already hedged.
        const known = new Set(this.openLegs().map((l) => l.token));
        const pendingTsyms = new Set(Object.values(this.state.legs).filter((l) => l.pendingHedge).map((l) => l.pendingHedge!.tsym)); // a pending hedge buy is settled from the broker, not adopted as an unknown position
        if (this.state.pendingRoot) pendingTsyms.add(this.state.pendingRoot.tsym); // likewise a root buy still in flight
        const orphans = openTrades.filter((t) => Number(t.quantity) > 0 && !pendingTsyms.has(t.tsym) && !known.has(String(t.token)) && !this.openLegs().some((l) => l.tsym === t.tsym));
        const rights = new Set<Right>();
        for (const l of this.openLegs()) rights.add(l.right);
        const adopted: SimpleLeg[] = [];
        for (const t of orphans) {
            const contract = AntContractMaster.getInstance().findByToken(String(t.token));
            const right: Right = contract?.optionType === 'PE' ? 'PE' : 'CE';
            rights.add(right);
            const leg: SimpleLeg = {
                id: this.newLegId(), broker: this.brokerOrKite(), tsym: t.tsym, token: String(t.token), exchange: contract?.exch === 'BFO' ? 'BFO' : 'NFO',
                strike: contract?.strike ?? 0, right, role: 'root', entry: Number(t.price ?? t.originalEntryPrice), qty: Number(t.quantity),
                soldQty: 0, soldValue: 0, hedged: false, status: 'open', sellQty: 0, sellPrice: 0,
            };
            this.state.legs[leg.id] = leg;
            adopted.push(leg);
            this.watch(leg);
            Log.log(`${this.tag} reconcile: adopted unknown broker position ${leg.tsym} qty=${leg.qty} entry=${leg.entry}`);
        }
        if (rights.size > 1) for (const l of adopted) l.hedged = true;
        // An open leg marked hedged with no child leg, no pending record and no open leg on the hedge side is either a legitimate no-child case (the
        // first order closed at a profit, an adopted pair) or the 2026-11-25 defect (a cancelled / unconfirmed hedge buy left hedged: true, from code
        // before pendingHedge was recorded). State alone cannot tell them from a manual exit, so nothing is cleared (a wrong clear could buy a second
        // hedge): it is only reported. A recorded pendingHedge is the unambiguous case and is settled against the broker (settlePendingHedges).
        for (const leg of this.openLegs()) {
            if (leg.hedged && !leg.noFunds && leg.capBlocked === undefined && !leg.pendingHedge && !leg.restarted && !leg.hadHedge && !Object.values(this.state.legs).some((l) => l.parentId === leg.id) && !this.openLegs().some((l) => l.right === opposite(leg.right))) {
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} is open and marked hedged but has no hedge leg and no ${opposite(leg.right)} leg is open - check whether its hedge was ever filled (a strategy reset does not clear it; set hedged false in the state file to have it hedged on the next adverse move)`);
            }
        }
        // Which legs already have a resting sell (so ticks do not place a second one).
        for (const leg of this.openLegs()) {
            try {
                const pending = await OrderClient.getInstance().getPendingSells(this.userId, this.brokerOrKite(), leg.tsym);
                leg.resting = restingFromPending(leg, pending); // before the price below is assumed: an assumed price never caps the max-profit total
                leg.sellQty = pending.reduce((s, p) => s + Number(p.quantity || 0), 0);
                if (leg.resting.length && !leg.resting.some((r) => r.price === leg.sellPrice)) leg.sellPrice = leg.resting[0].price; // the order side's price wins over a stale record
                if (leg.sellQty > 0 && !leg.sellPrice) leg.sellPrice = this.targetOf(leg);
                // Some of the leg rests but not all of it (2026-11-11: a clamped placement after an old double-up left 325 of 650 resting): the rest is placed from ticks.
                leg.sellShortfall = leg.sellQty > 0 && leg.sellQty < this.remaining(leg) ? this.remaining(leg) - leg.sellQty : 0;
                if (leg.sellShortfall > 0) Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${this.remaining(leg)} but only ${leg.sellQty} rests as a sell - placing the other ${leg.sellShortfall} from ticks`);
            } catch (e) {
                Log.log(`${this.tag} reconcile: could not read pending sells for ${leg.tsym}; assuming none rest:`, e);
                leg.sellQty = 0;
            }
        }
        this.dropStaleFollowUps(); // before the lost follow-up: a stale record must not count as a live one (chainDead)
        this.scheduleLostFollowUp(); // after every close above (platform sells booked, outside closes): state only
        this.save();
    }


    // A closed leg whose follow-up was lost (see chainFollowUp.ts): marked for the persisted hedgeWaiting retry (state only: a reconcile places no order, the
    // Nifty-tick retry does the buying with every guard of hedge()). A first order that made its target is marked restarted exactly as afterLegClosed does.
    // Not while disabled or stopped (max-profit trip / EOD): the leg is then picked up by the first reconcile that finds the strategy enabled and running.
    protected scheduleLostFollowUp(): void {
        if (this.freshStartOnEnable()) return;
        if (!this.enabled || this.isStopped()) return;
        const legs = Object.values(this.state.legs);
        // A leg an exit rule was selling when the process restarted: its follow-up runs if it was never hedged, or if nothing else is live (the chain
        // would die behind the one-root gate).
        const exit = lostExitFollowUp(legs);
        const dead = !!exit && (!exit.leg.hedged || (!this.endedForFunds(exit.leg as SimpleLeg) && this.chainDead()));
        for (const l of legs) if (l.status === 'closed') l.exiting = undefined;
        const lost = lostFollowUp(legs) ?? (dead ? exit : null);
        if (!lost) return;
        const leg = lost.leg as SimpleLeg;
        if (lost.firstOrderProfit || (lost.same && this.cycleIdle(leg))) {
            this.restartCycle(leg);
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed at a profit with no hedge and its follow-up was never run - no same-direction re-buy, the contract selection runs again for a new root`);
        } else if (lost.same && this.openLegs().length > 0) {
            // Closed at target with another leg open (header 3): the open leg is protected from its own ticks, under the price condition.
            this.endFollowUp(leg);
            Log.log(`${this.tag} reconcile: ${leg.tsym} (${leg.id}) closed at target while ${this.openLegs().map((l) => l.tsym).join(', ')} is open: nothing queued, an open leg is hedged from its ticks when its price condition holds`);
        } else {
            leg.hedged = false;
            leg.hedgeWaiting = true;
            leg.hedgeSame = lost.same;
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed by the platform's own sell (${leg.soldQty} @ ${(leg.soldValue / leg.soldQty).toFixed(2)}, entry ${leg.entry.toFixed(2)}) with its follow-up never run - the hedge is queued (hedgeWaiting): the ${lost.same ? 'same' : 'opposite'} right is bought from the next Nifty ticks (a reconcile places no order)`);
        }
        this.save();
    }


    // ---- entry ----


    protected noteSeenSells(ids: string[], booked?: Record<string, number>): void {
        if (ids.length === 0) return;
        const seen = this.state.seenSells ?? (this.state.seenSells = []);
        for (const id of ids) {
            if (!seen.includes(id)) seen.push(id);
            delete this.state.sellQtys?.[id]; // accounted in full unless a quantity is recorded (here or by a fill event right after)
            if (booked?.[id] !== undefined) this.state.sellQtys = { ...(this.state.sellQtys ?? {}), [id]: booked[id] };
        }
    }


    // A live-path close of a leg the order side no longer holds (a refused sell, a max-profit pass whose fill event never came). The platform's OWN sell may
    // be what emptied it, with its fill event not delivered to this strategy (live 2026-11-25 12:10: the ANT stop-loss sell filled and was booked by the order
    // process, the event waited behind the hedge buy in this strategy's fill queue, the 10 s retry was refused as nothing sellable and the leg was closed as an
    // outside close with its -9399 missing from realizedPnl): such a sell is booked as a normal close at its booked price, with the same follow-up as
    // updateTrade. Only what no platform sell explains is closed outside the platform (neutral, ALERT).
    protected async closeGone(leg: SimpleLeg, why: string): Promise<void> {
        if (leg.status !== 'open') return;
        const hedgeWaiting = leg.hedgeWaiting;
        try {
            await bookPlatformSoldLegs({
                tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
                legs: Object.values(this.state.legs), gone: [leg],
                seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
                markSeen: (ids, booked) => this.noteSeenSells(ids, booked),
                book: (l, qty, price) => this.bookPlatformSell(l, qty, price),
            });
        } catch (e) {
            Log.log(`${this.tag} ${why}: could not look up the platform's own sells of ${leg.tsym}:`, e);
        }
        if ((leg.status as string) === 'closed') {
            leg.hedgeWaiting = hedgeWaiting; // bookPlatformSell clears it (a reconcile places nothing); a live close keeps it as updateTrade does
            this.save();
            await this.afterLegClosed(leg);
            return;
        }
        if (leg.status === 'open') this.closeOutside(leg, why); // not covered, or only in part: the rest has no platform sell behind it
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


    // Header 3: whether an open leg needs a hedge now. A leg never hedged always does (runHedge decides side, funds and in-flight buys). A flagged leg
    // needs one when no open leg of the opposite right exists, whatever its flag says: a hedge sell the strategy never saw (filled while it was
    // disabled, or lost in a network outage) leaves the flag set (2026-12-02 tick guard). A hedge that closed does not block a new one.
    protected needsHedge(leg: SimpleLeg): boolean {
        if (leg.status !== 'open') return false;
        if (!leg.hedged) return true;
        if (leg.hedgeWaiting || leg.pendingHedge || leg.noFunds || leg.capBlocked !== undefined) return false;
        if (this.hedging.has(leg.id) || this.busy.has(leg.id) || this.settling.has(leg.id) || this.pendingSides.has(opposite(leg.right))) return false;
        return !this.openLegs().some((l) => l.right === opposite(leg.right));
    }


    // Hedges held back by the side check are retried from Nifty ticks. Closed legs always (they get no option ticks); with onePositionPerSide
    // open legs too, otherwise open legs retry on their own ticks. An open leg is still bought for only while its price condition holds (runHedge).
    protected async retryWaitingHedges(): Promise<void> {
        if (Date.now() - this.lastWaitingHedgeRetry < WAITING_HEDGE_RETRY_MS) return;
        this.lastWaitingHedgeRetry = Date.now();
        this.rearmCapBlocked();
        for (const leg of Object.values(this.state.legs)) {
            if (leg.hedgeWaiting && !leg.hedged && (leg.status === 'closed' || this.onePerSide())) await this.hedge(leg, this.onePerSide() ? 'side free' : 'stacking guard lifted', !!leg.hedgeSame);
        }
    }


    protected async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (leg.hedged || this.busy.has(leg.id) || !this.enabled || this.isStopped()) return;
        if (leg.status === 'open' && !this.hedgePriceMet(leg)) return; // header 3: every path that buys for an open leg passes here
        if (this.buysBlocked()) {
            // A closed leg gets no option ticks: its follow-up waits for the Nifty-tick retry instead of being lost.
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        const right = same ? leg.right : opposite(leg.right);
        // Header 3c: the step is counted on the open leg this hedge protects (the leg itself on an adverse move, else the open leg of the other right).
        const guarded = leg.status === 'open' && right !== leg.right ? leg : this.openLegs().find((l) => l.right === opposite(right));
        const step = guarded ? this.hedgeStepOf(guarded) : 0;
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
        try {
            const ops = brokerLegOps(() => this.cfg()?.broker);
            // The hedge is the opposite option at the strike nearest the money (pickContract walks ATM first, then out of / in the money). The
            // premium floor of 1 only skips a strike with no price. A strike already held on that side is skipped (one position per contract).
            const contract = await ops.pickContract(this.userId, this.lastNiftyLtp, right, 1, this.excludeStrikes(right), expiryDayOverrideOf(this.cfg()));
            // V1 + V2: doubled (stepped down for an open leg, header 3), then cut to the whole lots that fit under maxInvestment at this premium. Nothing fits = nothing until maxInvestment changes.
            // No freeze-quantity cap here: the order process splits a larger buy into freeze-sized chunks (marketBuyBareChunked).
            const cap = this.maxInvestmentCap();
            const lot = INDEX_LOT_SIZE.NIFTY;
            const room = this.investmentRoom(); // read before this hedge is recorded as pending: its own cost is not taken off twice
            const freeLots = cap > 0 && contract.premium > 0 ? Math.max(0, Math.floor(room / (contract.premium * lot))) : 0;
            const unit = this.unitQuantity();
            const maxQty = this.maxHedgeQuantity();
            const sized = guarded
                ? (this.restartBuy(guarded) ?? this.steppedHedgeQty(guarded, this.stepMultiple(step) * (unit || guarded.qty), Math.min(maxQty, freeLots * lot)))
                : (leg.ladderQty ?? leg.qty * HEDGE_MULTIPLIER);
            const peakUnit = unit || guarded?.qty || 0;
            const wanted = peakUnit > 0 ? Math.min(sized, this.stepMultiple(this.maxHedgeStep()) * peakUnit) : sized;
            if (wanted > maxQty) Log.log(`${this.tag} hedge of ${leg.tsym} limited by maxHedgeQuantity: ${wanted} -> ${maxQty}`);
            const hedgeQty = Math.min(wanted, maxQty, freeLots * lot);
            if (!(hedgeQty > 0)) {
                leg.capBlocked = cap; leg.hedgeSame = same; this.save(); // `hedged` stays true: nothing buys for this leg meanwhile
                Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) not placed: maxInvestment ${cap} does not pay for one lot of ${contract.tradingSymbol} @${contract.premium} (invested ${Math.round(this.invested())})`);
                return;
            }
            // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second hedge.
            leg.capBlocked = undefined;
            leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty: hedgeQty, same, at: Date.now(), inFlight: true };
            this.save();
            let trade: Trade;
            try {
                // The cap applies again at the order price (util/buyBudget.ts): the option chain's premium can be lower than the bid the order goes in at.
                trade = await OrderClient.getInstance().buyContractBare(this.userId, contract.tradingSymbol, contract.token, hedgeQty, contract.exchange, contract.premium, this.broker(), { hedgeRebuy: true, hedgeMarket: true, maxCost: room, limitPrice: this.gridLimit(right, contract.premium) });
            } catch (e) {
                if (this.noteBuyError(e, `hedge buy ${contract.tradingSymbol}`, false)) {
                    leg.pendingHedge = undefined;
                    if (isInsufficientFunds(e)) { this.giveUpHedge(leg, contract.tradingSymbol, e); return; }
                    if (isOverBudget(e)) { // not one lot fits at the order price: the same as not fitting at the premium
                        leg.capBlocked = cap; leg.hedgeSame = same; this.save();
                        Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) not placed:`, e);
                        return;
                    }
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
            Log.log(`${this.tag} hedged ${leg.tsym} (${reason}) with ${hedgeLeg.tsym} qty=${hedgeLeg.qty} @${hedgeLeg.entry}${step > 0 ? ` (step ${step})` : ''}`);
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



    // The last hedge step: later hedges against the same open leg stay at this step.
    protected maxHedgeStep(): number {
        return MAX_HEDGE_STEP;
    }


    // Header 3c: the hedge of step `step` is this many times initialQuantity (2, 4, 6).
    protected stepMultiple(step: number): number {
        return HEDGE_MULTIPLIER * step;
    }


    // initialQuantity in whole lots; 0 when not set (the open leg's own quantity is then the unit of a step).
    protected unitQuantity(): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const initial = Number(this.cfg()?.initialQuantity);
        return initial >= lot ? Math.floor(initial / lot) * lot : 0;
    }


    // The initialQuantity buy still owed to `x` after a completeStop restart. A larger ladderQty is from a state file written before header 3c (the old
    // doubling ladder) and only tells which step `x` is at.
    protected restartBuy(x: SimpleLeg): number | undefined {
        const unit = this.unitQuantity();
        return x.ladderQty !== undefined && !(unit > 0 && x.ladderQty > unit) ? x.ladderQty : undefined;
    }


    protected childCount(x: SimpleLeg): number {
        return Object.values(this.state.legs).filter((l) => l.parentId === x.id && l.qty > 0).length;
    }


    // Header 3c: the step of the next hedge bought against the open leg `x`; the initialQuantity buy after a completeStop is at level 1 (step 1).
    protected hedgeStepOf(x: SimpleLeg): number {
        if (this.restartBuy(x) !== undefined) return 1;
        const unit = this.unitQuantity();
        if (x.ladderQty !== undefined && unit > 0) return Math.min(this.maxHedgeStep(), Math.ceil(x.ladderQty / (HEDGE_MULTIPLIER * unit)));
        return Math.min(this.maxHedgeStep(), Math.max(0, this.childCount(x) - (x.stepBase ?? 0)) + 1);
    }


    protected hedgeSizeNote(open: SimpleLeg): string {
        const restart = this.restartBuy(open);
        if (restart !== undefined) return `ladder quantity ${restart}`;
        const step = this.hedgeStepOf(open);
        return `step ${step}, ${this.stepMultiple(step) * (this.unitQuantity() || open.qty)} before any limit`;
    }


    // The ladder is used once, for the initialQuantity buy after a completeStop; the steps count from there.
    protected ladderAfter(_bought: number): number | undefined {
        return undefined;
    }


    protected addLeg(...args: Parameters<ContinuousHedgeBase['addLeg']>): SimpleLeg {
        const parentId = args[5];
        const parent = parentId ? this.state.legs[parentId] : undefined;
        // A hedge that was already in flight at the restart (levelReset) does not use up the ladder.
        const ladder = parent && !parent.levelReset ? parent.ladderQty : undefined;
        const restart = parent ? this.restartBuy(parent) !== undefined : false;
        const step = parent && ladder !== undefined && !restart ? this.hedgeStepOf(parent) : 0;
        const leg = super.addLeg(...args);
        if (parent && ladder !== undefined && leg.qty > 0) {
            parent.stepBase = this.childCount(parent) - step; // the restart buy: the next one is step 1; an old ladder: the next one is step + 1
            parent.noStepDown = true;
            this.save();
        }
        return leg;
    }


    // A reset starts the hedge size over too: the next hedge of a live leg is initialQuantity at step 1 (restartLadderAfterReset), nothing carried from the old chain.
    protected restartLiveLegSteps(leg: SimpleLeg): void {
        super.restartLiveLegSteps(leg);
        this.restartLadderAfterReset(leg);
        leg.stepBase = this.childCount(leg);
        leg.noStepDown = undefined;
    }


    // Header 4: after a completeStop exit the steps of every open leg start over.
    protected restartStepsAfterStop(stopped: SimpleLeg): void {
        const byStop = stopped.stopExit && stopped.soldValue / stopped.soldQty < stopped.entry;
        super.restartStepsAfterStop(stopped);
        if (!byStop) return;
        for (const leg of this.openLegs()) leg.stepBase = this.childCount(leg);
        this.save();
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


    // This leg, or a leg bought after it, had its hedge refused for funds: the chain ended there on purpose, so no earlier leg continues it.
    protected endedForFunds(leg: SimpleLeg): boolean {
        return !!leg.noFunds || leg.capBlocked !== undefined || Object.values(this.state.legs).some((l) => l.parentId === leg.id && this.endedForFunds(l));
    }



    // Header 3, step-down: size of the hedge of the open leg `x`, `full` being its step's size (header 3c). Applies at most one new halving (persisted on x)
    // when its closed hedges have earned enough. A halved size is at least 2 x the open quantity of x, never more than `full`. `limit` is what the buy is
    // trimmed to afterwards (maxHedgeQuantity, maxInvestment): a halving that leaves the trimmed buy the same size is not counted.
    protected steppedHedgeQty(x: SimpleLeg, full: number, limit: number = Infinity): number {
        const minSurplus = Number(this.cfg()?.hedgeReduceMinSurplus);
        if (x.noStepDown || x.ladderQty !== undefined || !(Number.isFinite(minSurplus) && minSurplus > 0)) return full;
        const lot = INDEX_LOT_SIZE.NIFTY;
        const floorQty = Math.max(lot, Math.ceil(HEDGE_MULTIPLIER * this.remaining(x) / lot) * lot);
        const sizeAt = (step: number): number => step > 0 ? Math.min(full, Math.max(floorQty, Math.floor(full / 2 ** step / lot) * lot)) : full;
        const step = x.hedgeStep ?? 0;
        const closed = Object.values(this.state.legs).filter((l) => l.parentId === x.id && l.status === 'closed' && l.soldQty > 0);
        const tick = this.ticks.get(x);
        if (closed.length <= (x.hedgeStepChildren ?? 0) || !tick || Date.now() - tick.at > PRICE_FRESH_MS || !(Math.min(limit, sizeAt(step + 1)) < Math.min(limit, sizeAt(step)))) return sizeAt(step);
        const earned = closed.reduce((sum, l) => sum + l.soldValue - l.entry * l.soldQty, 0);
        const openLoss = Math.max(0, x.entry - tick.ltp) * this.remaining(x);
        const ratioCfg = this.cfg()?.hedgeReduceSurplusRatio;
        const ratio = ratioCfg != null && Number.isFinite(Number(ratioCfg)) && Number(ratioCfg) >= 0 ? Number(ratioCfg) : DEFAULT_REDUCE_SURPLUS_RATIO;
        const needed = Math.max(minSurplus, ratio * openLoss);
        if (!(earned - openLoss >= needed)) return sizeAt(step);
        x.hedgeStep = step + 1;
        x.hedgeStepChildren = closed.length;
        this.save();
        Log.log(`${this.tag} hedge STEP-DOWN ${x.hedgeStep} for ${x.tsym} (${x.id}): closed hedges earned ${Math.round(earned)} - open loss ${Math.round(openLoss)} = ${Math.round(earned - openLoss)} >= ${Math.round(needed)}; hedge size ${sizeAt(step)} -> ${sizeAt(step + 1)}`);
        return sizeAt(step + 1);
    }


    // Header 3: the most one hedge / follow-up buy may be, in whole lots of quantity. Not set = no limit.
    protected maxHedgeQuantity(): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const v = Number(this.cfg()?.maxHedgeQuantity);
        return Number.isFinite(v) && v >= lot ? Math.floor(v / lot) * lot : Infinity;
    }


    // Header 3: a leg closed at a profit has no follow-up once another leg is the one protected, yet a state file may still hold it as waiting (queued by
    // an earlier reconcile, or the flag of its own held-back adverse hedge, left on when it then made its target). Dropped when another leg is open, when
    // the flag asks for the opposite right (never the follow-up of a profit), or when its parent was hedged again after it. State only: no order.
    protected dropStaleFollowUps(): void {
        const legs = Object.values(this.state.legs);
        const seq = (l: SimpleLeg) => Number(l.id.slice(1));
        for (const leg of legs) {
            if (leg.status !== 'closed' || !leg.hedgeWaiting || leg.hedged || !(leg.soldQty > 0) || !(leg.soldValue / leg.soldQty > leg.entry)) continue;
            const superseded = !!leg.parentId && legs.some((l) => l.parentId === leg.parentId && seq(l) > seq(leg));
            if (this.openLegs().length === 0 && leg.hedgeSame && !superseded) continue; // the chain's own same-right follow-up
            this.endFollowUp(leg);
            this.save();
            Log.log(`${this.tag} reconcile: dropped the stale waiting follow-up of ${leg.tsym} (${leg.id}): closed at a profit (${(leg.soldValue / leg.soldQty).toFixed(2)}, entry ${leg.entry.toFixed(2)}), nothing is bought for it`);
        }
    }




    // maxInvestment changed since a hedge was blocked by it. An open leg is un-hedged again, so its own ticks decide whether it needs one; a closed
    // leg's follow-up is queued only when nothing is open (otherwise the chain has moved on).
    protected rearmCapBlocked(): void {
        const cap = this.maxInvestmentCap();
        for (const leg of Object.values(this.state.legs)) {
            if (leg.capBlocked === undefined || leg.capBlocked === cap) continue;
            leg.capBlocked = undefined;
            if (leg.status === 'open') leg.hedged = false;
            else if (this.openLegs().length === 0) { leg.hedged = false; leg.hedgeWaiting = true; }
            this.save();
        }
    }


}
