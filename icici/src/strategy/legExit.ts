// The market exit of ONE open leg by a price rule, shared by SimpleContinuousStrategy (completeStop, sellDrift), ScaledHedgedStrategy and
// ScaledHedgedStrategy (sellDrift): cancel the leg's resting sell(s), then sell what is left through the platform's central square-off (its own
// LTP-intent pricing). The leg stays open until the sell's fill event closes it, and the strategy's normal follow-up runs from there. One instance per
// strategy; both rules come through here, so a leg never has two exits out at once.
import { BrokerRetry } from '../util/brokerRetry';
import Log from '../util/Log';
import OrderClient from '../processes/strategies/OrderClient';
import { BrokerName } from '../util/brokerName';
import { chunkedLegSell, PartialSellError } from './LegBrokerOps';
import { TRIP_FILL_WAIT_MS, COVERED_RETRY_MS, isCoveredByOthers } from './maxProfitLock';

export interface ExitLeg {
    id: string; tsym: string; token: string; status: 'open' | 'closed';
    qty: number; soldQty: number; sellQty: number; sellShortfall?: number; sellPrice: number;
    exiting?: boolean; // persisted: an exit sell of this leg went out and its follow-up has not run yet (a restart in between: chainFollowUp.lostExitFollowUp)
    stopExit?: boolean; // persisted: that exit sell was the stop loss one
}

export interface ExitReason { label: 'STOP LOSS' | 'SELL DRIFT' | 'TRAIL' | 'CYCLE TARGET'; detail: string }

export interface ExitHost<L extends ExitLeg> {
    userId: string;
    tag: string;
    broker: BrokerName | undefined; // the sell's broker (undefined = the user's configured one)
    cancelBroker: BrokerName;
    busy: Set<string>;
    retryMs: number;
    openLegs(): L[];
    mayContinue(): boolean; // enabled and neither the max-profit trip nor EOD
    save(): void;
    closeIfNotHeld(leg: L, e: unknown): Promise<boolean>;
    waitCovered(leg: L, quantity: number): void;
}

// A config value in points: absent / 0 / not a positive number = the rule is off.
export function pointsRule(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// Step-based stop (ScaledHedgedStrategy; 2026-12-02): the stop distance is `completeStop` for a leg holding one
// `base` (initialQuantity) and falls by `step` (the strategy's `stop`) for each further full `base` the leg holds, never below `step`.
// base 130, completeStop 50, step 10: 130 -> 50, 260 -> 40, 390 -> 30, 520 -> 20, 650 -> 10 (and 10 from there on).
export function stepStopDistance(qty: number, base: number, completeStop: number, step: number): number {
    if (!(completeStop > 0) || !(base > 0) || !(step > 0) || !(qty > 0)) return 0;
    const extra = Math.max(0, Math.floor((qty - base) / base + 1e-9));
    return Math.max(step, completeStop - step * extra);
}

// Step-based target (same strategies; 2026-12-02): the target distance is `step` (the config `target`) for a leg holding one `base`
// (initialQuantity) and grows by STEP_TARGET_INCREMENT (+5) for each further full `base` the leg holds. Like the stop it is a function of the leg's
// quantity only (nothing extra is persisted): base 130, target 10: 130 -> 10, 260 -> 15, 390 -> 20, 520 -> 25.
export const STEP_TARGET_INCREMENT = 5;
export function stepTargetDistance(qty: number, base: number, step: number): number {
    if (!(step > 0)) return step;
    if (!(base > 0) || !(qty > 0)) return step;
    const extra = Math.max(0, Math.floor((qty - base) / base + 1e-9));
    return step + STEP_TARGET_INCREMENT * extra;
}

// The stop of a leg: its price has fallen to entry - stepStopDistance(its quantity). Same reason label as the fixed completeStop.
export function stepStopReason(leg: ExitLeg & { entry: number }, ltp: number, base: number, completeStop: number, step: number): ExitReason | undefined {
    const sl = stepStopDistance(leg.qty, base, completeStop, step);
    if (!(sl > 0) || !(ltp > 0) || !(ltp <= leg.entry - sl)) return undefined;
    return { label: 'STOP LOSS', detail: `${leg.tsym} ${ltp} <= entry ${leg.entry.toFixed(2)} - completeStop ${sl} (configured ${completeStop} at qty ${leg.qty}, base ${base}, step ${step})` };
}

// sellDrift: the leg's recorded resting sell is at least `sellDrift` points above the option's price. A leg with no resting sell price recorded never
// matches (its sell is placed from the same ticks first).
export function sellDriftReason(leg: ExitLeg, ltp: number, sellDrift: number): ExitReason | undefined {
    if (!(sellDrift > 0) || !(leg.sellPrice > 0) || !(ltp > 0) || !(leg.sellPrice - ltp >= sellDrift - 1e-9)) return undefined;
    return { label: 'SELL DRIFT', detail: `${leg.tsym} ${ltp} is ${(leg.sellPrice - ltp).toFixed(2)} below its resting sell ${leg.sellPrice} (sellDrift ${sellDrift})` };
}

interface Attempt {
    until: number;       // no new attempt before this
    out: boolean;        // a sell is out (or being sent / being booked): nothing else may sell the leg until its fills are booked or `until` passes
    target?: boolean;    // a sell of this leg was sent: a fill on its contract belongs to it first
    expectSold?: number; // the wait ends as soon as the leg's soldQty reaches this (the fills seen while cancelling)
}

export class LegExits {
    // In memory throttle only (a restart re-derives from the legs and the broker).
    private attempts = new Map<string, Attempt>();
    private retry = new BrokerRetry(); // back-off and broker pause of failed exits (util/brokerRetry.ts)

    private live(leg: ExitLeg): Attempt | undefined {
        const a = this.attempts.get(leg.id);
        if (!a || Date.now() >= a.until || (a.expectSold !== undefined && leg.soldQty >= a.expectSold)) return undefined;
        return a;
    }

    // A sell of the leg is out and its fill is not booked yet: no resting sell is placed and no other path sells it.
    awaiting(leg: ExitLeg): boolean {
        return !!this.live(leg)?.out;
    }

    // Another open leg on the same contract is being sold: a cancel / sell now would hit that leg's order.
    contractBusy(leg: ExitLeg, open: ExitLeg[]): boolean {
        return open.some((o) => o.id !== leg.id && o.tsym === leg.tsym && this.awaiting(o));
    }

    // The open leg an incoming sell fill belongs to when several legs share the contract: the one this strategy is selling.
    soldLeg<L extends ExitLeg>(open: L[], token: string, tsym?: string): L | undefined {
        return open.find((l) => (l.token === token || (!!tsym && l.tsym === tsym)) && !!this.live(l)?.target);
    }

    async run<L extends ExitLeg>(host: ExitHost<L>, leg: L, why: ExitReason): Promise<void> {
        if (!host.mayContinue() || leg.status !== 'open' || host.busy.has(leg.id) || this.live(leg) || this.contractBusy(leg, host.openLegs())) return;
        if (!this.retry.due(leg.id)) return;
        const hold = (ms: number, extra: Partial<Attempt> = {}) => this.attempts.set(leg.id, { until: Date.now() + ms, out: false, ...extra });
        const tag = `${host.tag} ${why.label}:`;
        host.busy.add(leg.id);
        let sending = false;
        try {
            if (leg.sellQty > 0 || (leg.sellShortfall ?? 0) > 0) {
                const soldBefore = leg.soldQty;
                const res = await OrderClient.getInstance().cancelRestingLimitSells(host.userId, { tradingSymbol: leg.tsym, broker: host.cancelBroker });
                if (res.cancelFailed) {
                    hold(host.retryMs);
                    const f = this.retry.fail(host.cancelBroker, leg.id, res.error ?? 'cancel failed');
                    if (f.log) Log.log(`${tag} could not cancel the resting sell of ${leg.tsym} (failure ${f.n}), retrying with back-off`);
                    return;
                }
                // The cancel takes every resting sell of this user on the contract: other legs on it re-place theirs from their ticks.
                for (const l of host.openLegs()) if (l.tsym === leg.tsym) { l.sellQty = 0; l.sellShortfall = 0; }
                host.save();
                if (res.filledQty > 0 && leg.soldQty - soldBefore < res.filledQty) {
                    hold(TRIP_FILL_WAIT_MS, { out: true, target: true, expectSold: soldBefore + res.filledQty });
                    Log.log(`${tag} ${res.filledQty} of ${leg.tsym} sold while cancelling the resting sell - the rest is handled after its fill events`);
                    return;
                }
            }
            // Re-read after the await: a fill may have closed the leg, or the strategy may have been stopped (that path then owns the exit).
            if (leg.status !== 'open' || !host.mayContinue()) return;
            const quantity = leg.qty - leg.soldQty;
            if (quantity <= 0) return;
            Log.log(`${tag} ${why.detail}: selling ${quantity} at market`);
            leg.exiting = true;
            leg.stopExit = why.label === 'STOP LOSS';
            host.save();
            sending = true;
            this.attempts.set(leg.id, { until: Number.MAX_SAFE_INTEGER, out: true, target: true });
            await chunkedLegSell(host.userId, leg.tsym, quantity, host.broker);
            hold(TRIP_FILL_WAIT_MS, { out: true, target: true });
            this.retry.forget(leg.id);
        } catch (e) {
            this.attempts.delete(leg.id);
            if (await host.closeIfNotHeld(leg, e)) return;
            if (isCoveredByOthers(e)) { hold(COVERED_RETRY_MS); host.waitCovered(leg, leg.qty - leg.soldQty); return; }
            // 'unconfirmed': the order side still has a sell of the rest working, so nothing else is placed until its fills (or the wait) come.
            if (e instanceof PartialSellError && /unconfirmed/.test(e.message)) hold(TRIP_FILL_WAIT_MS, { out: true, target: true });
            else hold(host.retryMs, { target: sending }); // a failed attempt is repeated after a back-off, not on every tick
            const f = this.retry.fail(host.cancelBroker, leg.id, e);
            if (f.log) Log.log(`${host.tag} ${f.alert ? 'ALERT: ' : ''}${why.label} sell of ${leg.tsym} failed (failure ${f.n}, retried with back-off):`, e);
        } finally {
            host.busy.delete(leg.id);
        }
    }
}
