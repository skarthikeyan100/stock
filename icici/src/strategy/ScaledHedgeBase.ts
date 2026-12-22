import * as fs from 'fs';
import Log from '../util/Log';
import { NiftyQuote,OptionQuote,Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import { brokerLegOps,LegContract } from './LegBrokerOps';
import { holdTickBriefly,buyStillWaiting } from './unconfirmedBuy';
import { bookPlatformSoldLegs } from './platformSells';
import { carryOver,CarriedInput } from './dayRollover';
import { lostFollowUp,lostExitFollowUp } from './chainFollowUp';
import { ExitReason,pointsRule,sellDriftReason,stepStopReason,stepTargetDistance } from './legExit';
import { isInsufficientFunds } from './insufficientFunds';
import { fetchOpenTradesWithRetry } from './openTrades';
import { registerTrade,unregisterTrade } from '../processes/strategies/tokenRouter';
import { localDayKey } from './dayKey';
import { roundToTick } from '../util/tick';
import { isCoveredByOthers } from './maxProfitLock';
import { noteRestingPlaced,noteRestingFilled,restingFromPending } from './restingCover';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { INDEX_LOT_SIZE,NIFTY_FREEZE_QUANTITY } from '../constants';
import { effectiveStartTime,isBeforeEntryStart } from '../util/entryStart';
import ContinuousHedgeBase,{ ROOT_MIN_PREMIUM,PENDING_HEDGE_RETRY_MS,EOD_RETRY_MS,Right,SimpleLeg,State,PendingRootBuy,opposite,PairContract } from './ContinuousHedgeBase';

// Common code of ScaledHedgedStrategy: the latest CE/PE picks stay subscribed (a fresh ATM contract is picked per hedge), maxInvestment cap, scaled hedge size.
export default abstract class ScaledHedgeBase extends ContinuousHedgeBase {


    protected ensureLoaded(): void {
        const today = localDayKey();
        if (this.loaded && this.state.day === today) return;
        this.loaded = true;
        let fresh: State = { day: today, legs: {}, seq: 0, pnlStarted: true, realizedPnl: 0, profitTripped: false, sellIdsTracked: true, seenSells: [] };
        let earlier: State | null = null; // an earlier day's state: its open legs are checked against the platform's own sells (dayRollover.ts)
        try {
            const raw = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) as State;
            if (raw?.day === today) {
                fresh = raw;
                if (fresh.pnlStarted !== true) {
                    // State written before maxProfit existed: start counting now, from zero, valuing the legs open now from their next tick.
                    fresh.pnlStarted = true;
                    fresh.realizedPnl = 0;
                    fresh.profitTripped = false;
                    for (const leg of Object.values(fresh.legs)) if (leg.status === 'open') { leg.pnlRef = undefined; leg.pnlRefPending = true; }
                }
            }
            else if (raw?.legs) earlier = raw;
        } catch { /* no file yet */ }
        this.state = fresh;
        if (earlier) {
            this.carryCounters(earlier);
            const carried = carryOver(earlier, this.carriedFrom(earlier));
            if (carried.length > 0) this.state.carried = carried;
        }
        this.rolloverCheck = this.checkCarried();
        for (const leg of this.openLegs()) this.watch(leg);
        for (const c of [this.state.pair?.CE, this.state.pair?.PE]) if (c) registerTrade(c.token, this, undefined, c.exchange);
    }


    // What the earlier day's state leaves unfinished: its open legs and its unconfirmed buys (pendingHedge, on an open or a closed leg). dayRollover.ts
    // reports each once and keeps its record in the new day's state. Nothing is settled at the broker here (that would cancel orders).
    protected carriedFrom(old: State): CarriedInput[] {
        const configured = this.brokerOrKite();
        const root = old.pendingRoot;
        const rootBuy: CarriedInput[] = root ? [{
            kind: 'pendingBuy' as const, broker: configured, tsym: root.tsym, open: true, remaining: root.qty, accounted: 0, record: { ...root },
            alert: `a root buy of ${root.qty} ${root.tsym} was still in flight when the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
        }] : [];
        return rootBuy.concat(Object.values(old.legs).flatMap((l): CarriedInput[] => {
            const broker = l.broker ?? configured;
            const leg: CarriedInput = {
                broker, tsym: l.tsym, open: l.status === 'open',
                remaining: l.qty - l.soldQty, accounted: l.status === 'closed' ? l.qty : l.soldQty, record: l.status === 'open' ? this.carriedRecord(old, l) : l,
                alert: `${l.tsym} from ${old.day} was still open when the day rolled over - check the broker position by hand`,
            };
            const p = l.pendingHedge;
            if (!p) return [leg];
            return [leg, {
                kind: 'pendingBuy' as const, broker, tsym: p.tsym, open: true, remaining: p.qty, accounted: 0, record: { ...p, legId: l.id },
                alert: `an unconfirmed ${p.addToLegId ? 'add' : 'hedge'} buy of ${p.qty} ${p.tsym} (recorded on leg ${l.id} ${l.tsym}) was never settled before the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
            }];
        }));
    }


    // The two contracts of the cycle stay subscribed while they have no open leg, so the maxInvestment check prices a re-buy from a live tick.
    protected unwatch(leg: SimpleLeg): void {
        if (this.isPairToken(leg.token)) return;
        unregisterTrade(leg.token, this, undefined, leg.exchange);
    }


    canHandleOptionQuote = (quote: OptionQuote): boolean => {
        this.ensureLoaded();
        const t = String(quote.token);
        return this.momentum.isTracking(t) || this.openLegs().some((l) => l.token === t) || t === this.state.pair?.CE?.token || t === this.state.pair?.PE?.token;
    };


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
        // A leg the broker no longer holds that the platform's OWN order sold (a lock-profits sell that filled while this strategy was disabled and so
        // was not told) is booked as a normal close here; only what no platform sell explains is closed outside the platform below.
        await bookPlatformSoldLegs({
            tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
            legs: Object.values(this.state.legs),
            gone: this.openLegs().filter((leg) => { const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym); return !t || !(Number(t.quantity) > 0); }),
            seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
            markSeen: (ids, booked) => this.noteSeenSells(ids, booked),
            book: (leg, qty, price) => this.bookPlatformSell(leg, qty, price),
        });
        this.save();
        // Persisted open legs: the broker's quantity is the truth; a leg the broker no longer holds was sold meanwhile.
        for (const leg of this.openLegs()) {
            const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            if (!t || !(Number(t.quantity) > 0)) {
                // The order side holds nothing for this leg any more (e.g. the books were corrected: the lots were never this user's). Its recorded resting sell
                // may still rest at the broker and would sell ANOTHER user's lots of the same contract on a shared account: flagged here, cancelled from the tick path.
                if (leg.sellQty > 0) leg.cancelSell = true;
                this.closeOutside(leg, 'reconcile');
                continue;
            }
            if (Number(t.quantity) < this.remaining(leg)) {
                // Partly sold outside the platform (a sell in the broker's app, booked by the sync): the leg continues with what is held.
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${Number(t.quantity)} of the ${this.remaining(leg)} recorded - ${this.remaining(leg) - Number(t.quantity)} was sold outside the platform, continuing with the held quantity (its P&L is not in this strategy's realizedPnl)`);
            }
            const pendingAdd = Object.values(this.state.legs).some((l) => l.pendingHedge?.addToLegId === leg.id);
            if (pendingAdd && Number(t.quantity) > this.remaining(leg)) {
                Log.log(`${this.tag} reconcile: ${leg.tsym} holds ${Number(t.quantity)} > ${this.remaining(leg)} recorded and an add buy is pending - the quantity is booked when that buy is settled`);
                this.watch(leg);
                continue;
            }
            leg.qty = Number(t.quantity);
            leg.soldQty = 0;
            leg.soldValue = 0;
            this.watch(leg);
        }
        // Broker positions this strategy has no record of (state file lost): adopt them. hedged is inferred from the book -
        // a CE and a PE both open means the pair is already hedged; doubled is set so an adopted leg is never doubled.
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
                soldQty: 0, soldValue: 0, hedged: false, doubled: true, status: 'open', sellQty: 0, sellPrice: 0,
            };
            this.state.legs[leg.id] = leg;
            adopted.push(leg);
            this.watch(leg);
            Log.log(`${this.tag} reconcile: adopted unknown broker position ${leg.tsym} qty=${leg.qty} entry=${leg.entry}`);
        }
        if (rights.size > 1) for (const l of adopted) l.hedged = true;
        // An open leg marked hedged with no child leg, no pending record and no open leg on the hedge side is either a legitimate no-child case (first
        // order closed at a profit, same-contract no-re-buy, an adopted pair) or the 2026-11-17 defect (a cancelled, never-filled hedge left hedged: true).
        // They cannot be told apart from state alone, so nothing is cleared (a wrong clear could buy a second hedge): it is only reported.
        for (const leg of this.openLegs()) {
            if (leg.hedged && !leg.noFunds && !leg.pendingHedge && !leg.restarted && !leg.hadHedge && !Object.values(this.state.legs).some((l) => l.parentId === leg.id) && !this.openLegs().some((l) => l.right === opposite(leg.right))) {
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} is open and marked hedged but has no hedge leg and no ${opposite(leg.right)} leg is open - check whether its hedge was ever filled (state file: set hedged false to have it hedged on the next adverse move)`);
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
                // Some of the leg rests but not all of it (2026-11-11: a clamped placement after a double-up left 325 of 650 resting): the rest is placed from ticks.
                leg.sellShortfall = leg.sellQty > 0 && leg.sellQty < this.remaining(leg) ? this.remaining(leg) - leg.sellQty : 0;
                if (leg.sellShortfall > 0) Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${this.remaining(leg)} but only ${leg.sellQty} rests as a sell - placing the other ${leg.sellShortfall} from ticks`);
            } catch (e) {
                Log.log(`${this.tag} reconcile: could not read pending sells for ${leg.tsym}; assuming none rest:`, e);
                leg.sellQty = 0;
            }
        }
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
        const dead = !!exit && (!exit.leg.hedged || (!(exit.leg as SimpleLeg).noFunds && this.chainDead(exit.leg as SimpleLeg)));
        for (const l of legs) if (l.status === 'closed') l.exiting = undefined;
        const lost = lostFollowUp(legs) ?? (dead ? exit : null);
        if (!lost) return;
        const leg = lost.leg as SimpleLeg;
        if (lost.firstOrderProfit || (lost.same && this.cycleIdle(leg))) {
            this.restartCycle(leg);
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed at a profit with no hedge and its follow-up was never run - no same-direction re-buy, the contract selection runs again for a new root`);
        } else if (lost.same && this.openLegs().length === 1) {
            // Closed at target with exactly one other leg open: as the live path (afterLegClosed -> protectOpenLeg), this leg's follow-up ends and the open leg is
            // protected from its own ticks under the price condition (not a same-right buy at once, with no price condition).
            this.endFollowUp(leg);
            Log.log(`${this.tag} reconcile: ${leg.tsym} (${leg.id}) closed at target while ${this.openLegs()[0].tsym} is open: nothing queued, the open leg is hedged from its ticks when its price condition holds`);
        } else {
            leg.hedged = false;
            leg.hedgeWaiting = true;
            leg.hedgeSame = lost.same;
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed by the platform's own sell (${leg.soldQty} @ ${(leg.soldValue / leg.soldQty).toFixed(2)}, entry ${leg.entry.toFixed(2)}) with its follow-up never run - the hedge is queued (hedgeWaiting): the ${lost.same ? 'same' : 'opposite'} right is bought from the next Nifty ticks (a reconcile places no order)`);
        }
        this.save();
    }


    // ---- entry ----

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        this.ensureLoaded();
        this.lastNiftyLtp = quote.ltp;
        if (!this.enabled) { this.gateLog.log('disabled'); return; }
        await this.cancelStrandedSells();
        await this.settlePendingHedges(false); // an unconfirmed hedge buy is settled even at EOD / after the max-profit trip (a fill is then closed with the rest)
        await this.settlePendingRoot(); // a root buy a restart left in flight, or one whose outcome was unknown
        if (this.isStopped()) {
            if (Date.now() - this.lastEodAttempt > EOD_RETRY_MS) {
                this.lastEodAttempt = Date.now();
                await this.closeAllLegs(this.isEod() ? 'EOD' : 'MAX PROFIT');
            }
            return;
        }
        if (!this.isTimeInRange()) { this.gateLog.log('outside time window'); return; }
        { const blocked = this.buysBlockedReason(); if (blocked) { this.gateLog.log(`buys blocked: ${blocked}`); return; } }
        if (this.blocked || !this.stateLoaded) { this.gateLog.log('state not loaded / open trades unreadable'); return; }
        await this.retryWaitingHedges();
        if (this.entering) return;
        if (this.state.pendingRoot) { this.gateLog.log('an earlier root buy is not settled yet'); return; }
        const cfg = this.cfg();
        const qty = Number(cfg.initialQuantity);
        const maxInvestment = this.maxInvestmentCap();
        if (!(qty > 0) || !(maxInvestment > 0) || !(this.targetGap() > 0) || !(this.stopGap() > 0) || !(this.maxProfit() > 0)) { this.gateLog.log('initialQuantity / maxInvestment / target / stop / maxProfit not set'); return; }
        // One root per day: after it, every order is a hedge (or a double-up). Adopted legs count (reconcile gives them role 'root').
        // A root whose profit ended the first-order cycle (`restarted`) does not count: the selection starts over.
        if (this.state.rootNoFunds) { this.gateLog.log('root buy refused for insufficient funds - not retried today (reset re-arms)'); return; }
        if (this.rootTaken()) { this.gateLog.log('root already opened today'); return; }
        // Only a NEW root waits (the first one and a re-selection alike): settlement, exits, hedges and EOD close are all handled above or elsewhere.
        if (isBeforeEntryStart('10:00', new Date(), this.cfg()?.startTime)) { this.gateLog.log(`before start time ${effectiveStartTime('10:00', this.cfg()?.startTime)}`); return; }

        this.entering = true; // synchronous, before any await
        // The root buy may wait minutes for its fill: this tick handler returns meanwhile (`entering` holds the slot).
        await holdTickBriefly(this.enterRoot(quote, qty, maxInvestment), this.tag);
    }


    protected async openRoot(right: Right, ltp: number, qty: number, maxInvestment: number, picked?: LegContract): Promise<void> {
        // due() claims the pause probe, so it is asked once per attempt: enterRoot asked already when it passes `picked`.
        if (!picked && !this.brokerRetry.due('root')) return;
        const ops = brokerLegOps(() => this.cfg()?.broker);
        const contract = picked ?? await ops.pickContract(this.userId, ltp, right, ROOT_MIN_PREMIUM, [], expiryDayOverrideOf(this.cfg()));
        // Scaled (A): the root is initialQuantity, whatever onePositionPerSide says. Whole lots, never above one exchange order.
        const lot = INDEX_LOT_SIZE.NIFTY;
        qty = Math.min(Math.floor(qty / lot) * lot, Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot);
        if (!(qty > 0)) {
            this.gateLog.log(`root ${contract.tradingSymbol}: initialQuantity is below one lot (${lot})`);
            return;
        }
        if (this.invested() + contract.premium * qty > maxInvestment) {
            this.gateLog.log(`root ${contract.tradingSymbol} @${contract.premium} x${qty} would exceed maxInvestment`);
            return;
        }
        if (!this.enabled || this.buysBlocked()) return; // changed while the contract was being picked
        // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second root.
        const pending: PendingRootBuy = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty, at: Date.now() };
        this.state.pendingRoot = pending;
        this.rootInFlight = true;
        this.save();
        let leg: SimpleLeg;
        let unsettled = false; // the outcome is unknown: the record stays, so no second root is bought and settlePendingRoot settles this order later
        try {
            let trade: Trade;
            try {
                // The cap applies again at the order price: the premium this was sized from can be lower than the price the order goes in at.
                trade = await ops.buy(this.userId, contract.tradingSymbol, contract.token, qty, contract.exchange, contract.premium, maxInvestment - this.invested());
            } catch (e) {
                Log.log(`${this.tag} root buy failed:`, e);
                this.brokerRetry.fail(this.brokerOrKite(), 'root', e);
                if (this.noteBuyError(e, `root buy ${contract.tradingSymbol}`, false)) { // definitely not placed: the next tick may try again, except for funds
                    if (isInsufficientFunds(e)) this.giveUpRoot(contract.tradingSymbol, e);
                    return;
                }
                // Outcome unknown (IPC timeout / unconfirmed fill): settle it against the order side and the broker instead of parking the strategy.
                const res = await this.resolveUnconfirmedBuy(contract);
                if (res.kind === 'none') {
                    if (isInsufficientFunds(e)) { this.giveUpRoot(contract.tradingSymbol, e); return; }
                    Log.log(`${this.tag} root buy of ${contract.tradingSymbol} was cancelled with 0 filled - no position, a new root may be tried`);
                    return;
                }
                if (res.kind === 'unknown') {
                    unsettled = true;
                    this.manualReview = true;
                    Log.log(`${this.tag} ALERT: root buy ${contract.tradingSymbol} may be live at the broker (${res.why}) - no new buys until it is reviewed and the strategy is reset`);
                    return;
                }
                trade = Object.assign(new Trade(), { quantity: res.qty, price: res.price });
                Log.log(`${this.tag} root buy of ${contract.tradingSymbol} had filled after all: adopting qty=${res.qty} @${res.price}`);
            }
            this.state.pendingRoot = undefined; // saved together with the new leg (addLeg)
            leg = this.addLeg(trade, contract, right, 'root', false);
            this.brokerRetry.forget('root');
        } finally {
            this.rootInFlight = false;
            if (!unsettled && this.state.pendingRoot === pending) { this.state.pendingRoot = undefined; this.save(); }
        }
        this.setPair({ [right]: { tradingSymbol: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, premium: contract.premium } });
        this.save();
        Log.log(`${this.tag} root ${right} ${leg.tsym} qty=${leg.qty} @${leg.entry}`);
        await this.placeSell(leg);
    }


    // A root buy recorded as in flight that no call is waiting on (a restart in the middle of its wait, or an outcome that was unknown): left alone while it still rests inside the
    // wait, then settled from the broker like an unconfirmed hedge buy (nothing bought: a new root may be tried; bought: adopted as the root).
    protected async settlePendingRoot(): Promise<void> {
        const p = this.state.pendingRoot;
        if (!p || this.rootInFlight || this.settlingRoot || Date.now() - this.lastRootSettle < PENDING_HEDGE_RETRY_MS) return;
        this.lastRootSettle = Date.now();
        this.settlingRoot = true;
        try {
            if (!this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at)) return;
            const res = await this.resolveUnconfirmedBuy({ tradingSymbol: p.tsym, premium: p.premium });
            if (this.state.pendingRoot !== p) return;
            if (res.kind === 'unknown') { Log.log(`${this.tag} pending root buy ${p.tsym} still unresolved (${res.why}) - retrying`); return; }
            this.state.pendingRoot = undefined;
            if (res.kind === 'none') { this.save(); Log.log(`${this.tag} pending root buy ${p.tsym} was not filled - no position, a new root may be tried`); return; }
            const leg = this.addLeg(Object.assign(new Trade(), { quantity: res.qty, price: res.price }), { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium }, p.right, 'root', false);
            this.setPair({ [p.right]: { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium } });
            this.save();
            Log.log(`${this.tag} pending root buy of ${p.tsym} had filled: adopted qty=${leg.qty} @${leg.entry}`);
            if (!this.isStopped()) await this.placeSell(leg); // when stopped the close-all path sells it
        } catch (e) {
            Log.log(`${this.tag} settling the pending root buy of ${p.tsym} failed, retrying:`, e);
        } finally {
            this.settlingRoot = false;
        }
    }


    // A sell of `qty` @ price that the platform's own order made while this strategy was not told (reconcile only): the same P&L bookkeeping as updateTrade
    // (realizedPnl / the maxProfit total, the leg's sold quantity), but no hedge / re-entry / max-profit check - a reconcile places nothing.
    protected bookPlatformSell(leg: SimpleLeg, qty: number, price: number): void {
        const ref = leg.pnlRefPending ? price : (leg.pnlRef ?? leg.entry);
        this.state.realizedPnl += qty * (price - ref);
        noteRestingFilled(leg, qty);
        leg.soldQty += qty;
        leg.soldValue += qty * price;
        if (leg.soldQty < leg.qty) return; // the rest is closed neutral by the caller (no platform sell behind it)
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        leg.hedgeWaiting = false;
        leg.doubleDue = false;
        this.unwatch(leg);
        this.restartStepsAfterStop(leg);
        const avgSell = leg.soldValue / leg.soldQty;
        const pnl = (avgSell - leg.entry) * leg.qty;
        this.recordOutcome(pnl >= 0 ? 'win' : 'loss', pnl);
        Log.log(`${this.tag} ${leg.tsym} closed qty=${leg.qty} entry=${leg.entry.toFixed(2)} sell=${avgSell.toFixed(2)} pnl=${Math.round(pnl)}`);
    }


    // ---- resting sell ----

    // A leg the order side no longer holds was sold outside the platform (the broker's app, an expiry, a square-off) and booked by the sync or
    // the order process's own reconcile. Marked closed so no tick, hedge, double-up or sell retry touches a position that is not there.
    // P&L accounting: NEUTRAL. The real exit was not seen here, so nothing is added to realizedPnl / the maxProfit total (the closedTrades rows
    // the sync booked carry the real P&L; booking it again here would double count it) and the leg's open value leaves the total with it.
    protected closeOutside(leg: SimpleLeg, why: string): void {
        Log.log(`${this.tag} ALERT: ${why}: ${leg.tsym} (${this.remaining(leg)} left to sell) is no longer held by the broker - closed outside the platform, marking the leg closed (neutral P&L, not added to realizedPnl)`);
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        leg.doubleDue = false;
        leg.hedgeWaiting = false;
        this.unwatch(leg);
        this.save();
    }


    protected async placeSell(leg: SimpleLeg): Promise<void> {
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = this.remaining(leg);
        if (quantity <= 0) return;
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = this.targetOf(leg);
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            this.bookPlacedSell(leg, quantity, price, res);
            this.brokerRetry.forget(`sell:${leg.id}`);
        } catch (e) {
            this.placing.delete(leg.id); // refused: nothing is known to rest
            if (await this.closeIfNotHeld(leg, e)) return;
            if (isCoveredByOthers(e)) { this.waitCovered(leg, quantity); return; }
            const f = this.brokerRetry.fail(this.brokerOrKite(), `sell:${leg.id}`, e);
            if (f.log) Log.log(`${this.tag} ${f.alert ? 'ALERT: ' : ''}resting sell for ${leg.tsym} failed (failure ${f.n}, retried with back-off):`, e);
        } finally {
            this.placing.delete(leg.id);
            this.busy.delete(leg.id);
        }
    }


    // Places the quantity of a leg that has no resting sell while others rest (sellShortfall). Capped at what the leg still holds.
    protected async placeShortfall(leg: SimpleLeg): Promise<void> {
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = Math.min(leg.sellShortfall ?? 0, this.remaining(leg));
        if (quantity <= 0) { leg.sellShortfall = 0; return; }
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = this.targetOf(leg);
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res: any = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            const placed = Number(res?.placedQuantity);
            const got = Number.isFinite(placed) && placed >= 0 ? Math.min(placed, quantity) : quantity;
            noteRestingPlaced(leg, got, price, true);
            this.brokerRetry.forget(`sell:${leg.id}`);
            leg.sellQty += got;
            leg.sellShortfall = quantity - got;
            this.save();
            Log.log(`${this.tag} resting sell (rest of the leg) ${leg.tsym} qty=${got} @${price}${leg.sellShortfall > 0 ? `, ${leg.sellShortfall} still unplaced` : ''}`);
        } catch (e) {
            this.placing.delete(leg.id);
            if (String((e as any)?.message ?? e).includes('nothing sellable')) {
                // Kite's never-short guard: nothing is left to sell, so the whole position already rests (the platform's pending list had missed an order,
                // live 2026-11-11 14:15: two resting sells of 325 on a 650 leg). Not a gap: stop retrying.
                leg.sellShortfall = 0;
                await this.readResting(leg); // only what the order side tracks counts as resting in the max-profit total
                this.save();
                Log.log(`${this.tag} ${leg.tsym}: the broker has nothing left to sell, so the rest of the leg already rests - no further sell placed`);
            } else if (isCoveredByOthers(e)) {
                this.waitCovered(leg, quantity);
            } else {
                const f = this.brokerRetry.fail(this.brokerOrKite(), `sell:${leg.id}`, e);
                if (f.log) Log.log(`${this.tag} ${f.alert ? 'ALERT: ' : ''}resting sell for the rest of ${leg.tsym} (${quantity}) failed (failure ${f.n}, retried with back-off):`, e);
            }
        } finally {
            this.placing.delete(leg.id);
            this.busy.delete(leg.id);
        }
    }


    // ---- hedge ----


    // Settles the recorded unconfirmed hedge / add buys against the broker (cancel whatever still rests, read the live quantity):
    //   nothing bought  -> the leg's `hedged` is cleared (the hedge is retried; an add leaves the parent to its own sell retry);
    //   bought (part or all) -> the fill is adopted as the hedge child leg (or booked onto the parent), never bought again;
    //   unreadable / cancel failed -> stays pending, retried (throttled).
    // `force` ignores the throttle (a cancel notification); `onlyTsym` limits it to that contract. A legs's busy slot keeps it away from a hedge in flight.
    protected async settlePendingHedges(force: boolean, onlyTsym?: string): Promise<void> {
        for (const leg of Object.values(this.state.legs)) {
            const p = leg.pendingHedge;
            if (!p || (onlyTsym && p.tsym !== onlyTsym) || this.busy.has(leg.id) || this.hedging.has(leg.id) || this.settling.has(leg.id)) continue;
            if (!force && Date.now() - (this.lastPendingSettle.get(leg.id) ?? 0) < PENDING_HEDGE_RETRY_MS) continue;
            this.lastPendingSettle.set(leg.id, Date.now());
            this.settling.add(leg.id);
            try {
                // Left in flight by a restart: not cancelled while it still rests inside its wait.
                if (p.inFlight && !this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at)) continue;
                const parent = p.addToLegId ? this.state.legs[p.addToLegId] : undefined;
                const held = p.addToLegId ? (p.heldBefore ?? (parent ? this.remaining(parent) : 0)) : 0;
                const res = await this.resolveUnconfirmedBuy({ tradingSymbol: p.tsym, premium: p.premium }, held);
                if (leg.pendingHedge !== p) continue; // settled / reset meanwhile
                if (res.kind === 'unknown') { Log.log(`${this.tag} pending ${p.addToLegId ? 'add' : 'hedge'} buy ${p.tsym} of ${leg.tsym} still unresolved (${res.why}) - retrying`); continue; }
                leg.pendingHedge = undefined;
                if (res.kind === 'none') {
                    if (p.noFunds) { this.giveUpHedge(leg, p.tsym, p.noFunds); continue; }
                    leg.hedged = false;
                    // A hedge buy (in flight at a restart, or recorded as unconfirmed): retried like a failed hedge (a closed leg only from Nifty ticks: without
                    // hedgeWaiting its follow-up was never bought again). A legacy add record keeps its old handling (the parent's own ticks).
                    leg.hedgeWaiting = !!p.inFlight || !p.addToLegId;
                    // A record written without `same` (older code): a closed leg's follow-up follows how it closed (profit: same right).
                    if (leg.hedgeWaiting) { leg.hedgeSame = p.same ?? (leg.status === 'closed' && leg.soldQty > 0 && leg.soldValue / leg.soldQty > leg.entry); this.lastWaitingHedgeRetry = 0; }
                    this.save();
                    Log.log(`${this.tag} pending ${p.addToLegId ? 'add' : 'hedge'} buy ${p.tsym} was cancelled with 0 filled - hedge flag of ${leg.tsym} cleared, will retry`);
                    continue;
                }
                if (p.addToLegId) {
                    if (parent && parent.status === 'open') {
                        this.bookAdd(parent, res.qty, res.price, leg, 'unconfirmed add settled');
                        if (!this.isStopped()) { this.busy.add(parent.id); try { await this.placeSellQty(parent, this.remaining(parent)); } finally { this.busy.delete(parent.id); } }
                    } else {
                        Log.log(`${this.tag} ALERT: the add buy of ${p.tsym} (+${res.qty} @${res.price}) filled but its leg is no longer open - check the broker position by hand`);
                        this.save();
                    }
                    continue;
                }
                const adopted = Object.assign(new Trade(), { quantity: res.qty, price: res.price });
                const hedgeLeg = this.addLeg(adopted, { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium }, p.right, 'hedge', false, leg.id);
                Log.log(`${this.tag} pending hedge buy of ${p.tsym} had filled: adopted qty=${hedgeLeg.qty} @${hedgeLeg.entry} as the hedge of ${leg.tsym}`);
                if (!this.isStopped()) await this.placeSell(hedgeLeg); // when stopped the close-all path sells it
            } catch (e) {
                Log.log(`${this.tag} settling the pending buy of ${p.tsym} failed, retrying:`, e);
            } finally {
                this.settling.delete(leg.id);
            }
        }
    }


    // No open leg, no hedge waiting or in flight, no leg bought after this one that still carries the chain, and no hedge buy being placed: nothing could ever
    // place another order. A leg bought after it that handed the chain to an open leg (`yielded`, and whatever led only to such legs) does not carry it.
    protected chainDead(leg?: SimpleLeg): boolean {
        if (this.openLegs().length > 0 || this.pendingSides.size > 0 || this.busy.size > 0 || this.hedging.size > 0 || this.entering || !!this.state.pendingRoot) return false;
        const all = Object.values(this.state.legs);
        const handedOn = (l: SimpleLeg): boolean => {
            if (l.yielded) return true;
            const children = all.filter((c) => c.parentId === l.id);
            return children.length > 0 && children.every(handedOn);
        };
        if (all.some((l) => l.parentId === leg?.id && !handedOn(l))) return false;
        return !all.some((l) => (l.hedgeWaiting && !l.hedged) || !!l.pendingHedge);
    }

    protected capHeld = new Set<string>();
 // legs whose hedge is waiting for maxInvestment room (no log spam on each retry)
    protected pairPx = new Map<string, number>();

    protected lastStrandedCancel = 0;

    protected lastDoubleAttempt = new Map<string, number>();


    protected isPairToken(token: string): boolean {
        return token === this.state.pair?.CE?.token || token === this.state.pair?.PE?.token;
    }


    protected setPair(pair: { CE?: PairContract; PE?: PairContract }): void {
        const old = this.state.pair;
        this.state.pair = pair;
        for (const c of [pair.CE, pair.PE]) if (c) registerTrade(c.token, this, undefined, c.exchange);
        for (const c of [old?.CE, old?.PE]) {
            if (c && !this.isPairToken(c.token) && !this.openLegs().some((l) => l.token === c.token)) unregisterTrade(c.token, this, undefined, c.exchange);
        }
    }


    // Cancels the resting sell of a leg that reconcile closed as "not held": with no open leg of this strategy on the contract, nothing of this user's can
    // be sold by it, so it could only sell other users' lots on the same broker account (live 2026-11-18: 65 @188.25 beside SimpleContinuous's 585 long).
    // The flag is cleared only once the cancel went through; a failure is retried at most once a minute. Never runs while the strategy is disabled.
    protected async cancelStrandedSells(): Promise<void> {
        const stranded = Object.values(this.state.legs).filter((l) => l.status === 'closed' && l.cancelSell && !this.openLegs().some((o) => o.tsym === l.tsym));
        if (stranded.length === 0 || Date.now() - this.lastStrandedCancel < 60_000) return;
        this.lastStrandedCancel = Date.now();
        for (const leg of stranded) {
            try {
                const res = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: this.brokerOrKite() });
                if (res.cancelFailed) { Log.log(`${this.tag} ALERT: could not cancel the stranded resting sell of the closed leg ${leg.id} ${leg.tsym} - retried in a minute`); continue; }
                leg.cancelSell = false;
                this.save();
                Log.log(`${this.tag} cancelled the stranded resting sell of the closed leg ${leg.id} ${leg.tsym} (this strategy holds none of it)${res.filledQty > 0 ? ` - ALERT: ${res.filledQty} had filled meanwhile` : ''}`);
            } catch (e) {
                Log.log(`${this.tag} ALERT: stranded resting sell of ${leg.tsym} not cancelled (retried in a minute):`, e);
            }
        }
    }




    // Scaled (F): the quantity of a buy of `contract` that fits under maxInvestment (whole lots), at most `qty`; 0 = not even one lot.
    protected capQuantity(qty: number, contract: { token: string; premium: number }): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const price = this.pairPx.get(String(contract.token)) ?? contract.premium;
        const room = this.investmentRoom();
        if (!(price > 0)) return qty;
        const lots = Math.floor(room / (price * lot));
        return Math.max(0, Math.min(qty, lots * lot));
    }


    // Scaled (B), stepped (2026-12-09): hedge quantity = initialQuantity x (hedge level + 1): level 1 = 2x, level 2 = 3x, ... (level = floor(fall / stop),
    // at least 1, see hedgeLevelFor), in whole lots, at least initialQuantity, at most one exchange order. `level` is the level of the leg being protected.
    protected hedgeQuantity(leg: SimpleLeg, level: number = this.hedgeLevelFor(leg)): number {
        const base = Number(this.cfg()?.initialQuantity);
        const lot = INDEX_LOT_SIZE.NIFTY;
        const q = Math.floor((base * (level + 1)) / lot + 1e-9) * lot;
        return Math.min(Math.max(q, base), Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot);
    }


    // ---- settling an add buy recorded before 2026-11-17 ----
    // The strategy no longer ADDS to an open leg (one leg per contract per cycle); bookAdd only books an add buy that an older process left pending/live at the broker.

    // Books `got` more of the parent's contract at `price`: blended entry, re-armed hedge trigger (the leg that caused the add stays hedged).
    protected bookAdd(parent: SimpleLeg, got: number, price: number, trigger: SimpleLeg, reason: string): void {
        if (got > 0) {
            if (parent.pnlRefPending) { parent.pnlRef = price; parent.pnlRefPending = false; }
            else if (parent.pnlRef != null) parent.pnlRef = (parent.pnlRef * parent.qty + price * got) / (parent.qty + got);
        }
        parent.entry = (parent.entry * parent.qty + price * got) / (parent.qty + got);
        parent.qty += got;
        parent.added = true;
        parent.hedged = false; // re-armed from the new average
        parent.hedgeWaiting = false;
        this.save();
        Log.log(`${this.tag} added to ${parent.tsym}: +${got} @${price} (${trigger.tsym} fell ${this.stopGap()}: ${reason}), now qty=${parent.qty} avg=${parent.entry.toFixed(2)}`);
    }


    // placeSell for a given quantity while the caller already holds the leg's busy slot.
    protected async placeSellQty(leg: SimpleLeg, quantity: number): Promise<void> {
        if (quantity <= 0 || leg.status !== 'open') return;
        const price = this.targetOf(leg);
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            this.bookPlacedSell(leg, quantity, price, res);
        } catch (e) {
            Log.log(`${this.tag} ALERT: resting sell for ${leg.tsym} failed (tick retry follows):`, e);
        } finally {
            this.placing.delete(leg.id);
        }
    }
}
